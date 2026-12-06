import type { WorkspaceRepository } from '../database/repository';
import { defaultWorkspaceRepository } from '../database/dexieRepository';
import type { PersistenceStatus } from '../types/continuum';

export interface PersistenceLifecycleEvent {
  status: PersistenceStatus;
  lastSavedAt?: string;
  pendingWrites: number;
  errorMessage: string | null;
}

interface PendingTask {
  key: string;
  run: () => Promise<void>;
  timerId: ReturnType<typeof setTimeout> | null;
}

/**
 * StateCaptureManager
 *
 * Coordinates debounced high-frequency writes (note typing, scroll offset, search query)
 * and immediate discrete writes (workspace CRUD, tasks, workflow steps, UI tabs/filters),
 * emitting real persistence status updates backed by actual Dexie repository transactions.
 */
export class StateCaptureManager {
  private repository: WorkspaceRepository;
  private pendingTasks = new Map<string, PendingTask>();
  private failedTasks = new Map<string, () => Promise<void>>();
  private keyChains = new Map<string, Promise<void>>();
  private activeWrites = 0;
  private listener: ((event: PersistenceLifecycleEvent) => void) | null = null;

  constructor(repository: WorkspaceRepository = defaultWorkspaceRepository) {
    this.repository = repository;
  }

  getRepository(): WorkspaceRepository {
    return this.repository;
  }

  setRepository(repository: WorkspaceRepository): void {
    this.cancelAllTimers();
    this.pendingTasks.clear();
    this.failedTasks.clear();
    this.keyChains.clear();
    this.activeWrites = 0;
    this.repository = repository;
  }

  subscribe(listener: (event: PersistenceLifecycleEvent) => void): void {
    this.listener = listener;
  }

  private emit(status: PersistenceStatus, errorMessage: string | null = null, lastSavedAt?: string): void {
    if (!this.listener) return;
    this.listener({
      status,
      lastSavedAt,
      pendingWrites: this.pendingTasks.size + this.activeWrites,
      errorMessage,
    });
  }

  getPendingCount(): number {
    return this.pendingTasks.size + this.activeWrites;
  }

  /**
   * Serializes writes targeting the same key in strict FIFO order so an earlier multi-table
   * transaction can never finish after a later write and clobber newer workspace state.
   */
  private enqueueForKey(key: string, work: () => Promise<void>): Promise<void> {
    const previous = this.keyChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    const settled = next.catch(() => undefined);
    this.keyChains.set(key, settled);
    void settled.finally(() => {
      if (this.keyChains.get(key) === settled) {
        this.keyChains.delete(key);
      }
    });
    return next;
  }

  /**
   * Schedules a debounced write. Rapid calls with the same key coalesce into one IndexedDB write.
   */
  scheduleDebouncedWrite(key: string, delayMs: number, run: () => Promise<void>): void {
    const existing = this.pendingTasks.get(key);
    if (existing?.timerId) {
      clearTimeout(existing.timerId);
    }

    const safeDelay = Math.max(50, Math.min(delayMs, 5000));
    const task: PendingTask = {
      key,
      run,
      timerId: setTimeout(() => {
        void this.executeTask(key);
      }, safeDelay),
    };

    this.pendingTasks.set(key, task);
    this.emit('pending', null);
  }

  /**
   * Executes an immediate write right away (canceling any stale debounced task for the same key),
   * serialized FIFO per key so writes never race out of order.
   * Throws on failure after surfacing 'error' status so callers can roll back optimistic state.
   */
  async executeImmediateWrite(key: string, run: () => Promise<void>): Promise<void> {
    const existing = this.pendingTasks.get(key);
    if (existing?.timerId) {
      clearTimeout(existing.timerId);
    }
    this.pendingTasks.delete(key);

    return this.enqueueForKey(key, async () => {
      this.activeWrites += 1;
      this.emit('saving', null);

      try {
        await run();
        this.failedTasks.delete(key);
        const savedAt = new Date().toISOString();
        this.activeWrites = Math.max(0, this.activeWrites - 1);
        if (this.pendingTasks.size > 0) {
          this.emit('pending', null, savedAt);
        } else if (this.activeWrites > 0) {
          this.emit('saving', null, savedAt);
        } else {
          this.emit('saved', null, savedAt);
        }
      } catch (err) {
        this.activeWrites = Math.max(0, this.activeWrites - 1);
        const message =
          err instanceof Error ? err.message : 'Failed to save changes to local IndexedDB.';
        this.failedTasks.set(key, run);
        this.emit('error', message);
        throw err;
      }
    });
  }

  private async executeTask(key: string): Promise<void> {
    const task = this.pendingTasks.get(key);
    if (!task) return;
    if (task.timerId) {
      clearTimeout(task.timerId);
    }
    this.pendingTasks.delete(key);

    await this.enqueueForKey(key, async () => {
      this.activeWrites += 1;
      this.emit('saving', null);

      try {
        await task.run();
        this.failedTasks.delete(key);
        const savedAt = new Date().toISOString();
        this.activeWrites = Math.max(0, this.activeWrites - 1);
        if (this.pendingTasks.size > 0) {
          this.emit('pending', null, savedAt);
        } else if (this.activeWrites > 0) {
          this.emit('saving', null, savedAt);
        } else if (this.failedTasks.size > 0) {
          this.emit('error', 'One or more local saves failed. Retry to persist.');
        } else {
          this.emit('saved', null, savedAt);
        }
      } catch (err) {
        this.activeWrites = Math.max(0, this.activeWrites - 1);
        const message =
          err instanceof Error ? err.message : 'Failed to save changes to local IndexedDB.';
        this.failedTasks.set(key, task.run);
        this.emit('error', message);
      }
    });
  }

  /**
   * Immediately flushes all pending debounced writes and drains in-flight key queues
   * (used on pagehide, visibilitychange, logout, or route switch).
   */
  async flushAll(): Promise<void> {
    const keys = Array.from(this.pendingTasks.keys());
    if (keys.length > 0) {
      await Promise.all(keys.map((key) => this.executeTask(key)));
    }
    const inflight = Array.from(this.keyChains.values());
    if (inflight.length > 0) {
      await Promise.all(inflight);
    }
  }

  /**
   * Retries any writes that previously failed due to a transient IndexedDB error.
   */
  async retryFailedWrites(): Promise<boolean> {
    const entries = Array.from(this.failedTasks.entries());
    if (entries.length === 0) return true;

    let allSucceeded = true;
    for (const [key, run] of entries) {
      try {
        await this.executeImmediateWrite(key, run);
      } catch {
        allSucceeded = false;
      }
    }
    return allSucceeded;
  }

  cancelAllTimers(): void {
    for (const task of this.pendingTasks.values()) {
      if (task.timerId) {
        clearTimeout(task.timerId);
      }
    }
    this.pendingTasks.clear();
  }
}

export const stateCaptureManager = new StateCaptureManager(defaultWorkspaceRepository);
