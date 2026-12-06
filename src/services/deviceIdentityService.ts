import type { DeviceType } from '../types/continuum';

const STORAGE_KEY = 'continuum_device_uuid_v1';
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface LocalDeviceProfile {
  id: string;
  name: string;
  type: DeviceType;
  os: string;
  browser: string;
}

let inMemoryFallbackId: string | null = null;

export function isValidUuid(value: string | null | undefined): boolean {
  return typeof value === 'string' && UUID_V4_PATTERN.test(value.trim());
}

export function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without crypto.randomUUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Returns a stable, randomly generated UUID for this browser installation.
 * Deliberately avoids unreliable browser fingerprinting; persisted cleanly in localStorage.
 */
export function getOrCreateStableDeviceId(storage?: Pick<Storage, 'getItem' | 'setItem'>): string {
  const store =
    storage ?? (typeof window !== 'undefined' && window.localStorage ? window.localStorage : null);

  if (store) {
    try {
      const existing = store.getItem(STORAGE_KEY);
      if (isValidUuid(existing)) {
        return existing!;
      }
      const created = generateUuid();
      store.setItem(STORAGE_KEY, created);
      return created;
    } catch {
      // Fall through to in-memory UUID if storage is blocked
    }
  }

  if (!inMemoryFallbackId) {
    inMemoryFallbackId = generateUuid();
  }
  return inMemoryFallbackId;
}

export function detectDeviceMetadata(userAgent?: string): Omit<LocalDeviceProfile, 'id'> {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');

  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua));
  const isTablet = isIPad || (/Android/i.test(ua) && !/Mobile/i.test(ua));
  const isMobile = !isTablet && /iPhone|iPod|Android.*Mobile|Mobile Safari|Windows Phone/i.test(ua);

  let os = 'Web OS';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Web Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  const type: DeviceType = isMobile
    ? 'mobile'
    : isTablet
      ? 'tablet'
      : os === 'macOS' || os === 'Windows' || os === 'Linux'
        ? 'laptop'
        : 'desktop';

  const typeLabel =
    type === 'mobile'
      ? 'Phone'
      : type === 'tablet'
        ? 'Tablet'
        : type === 'laptop'
          ? 'Laptop'
          : 'Desktop';

  const name = `${os} ${typeLabel} (${browser})`;

  return { name, type, os, browser };
}

export function getCurrentLocalDeviceProfile(
  options?: { userAgent?: string; storage?: Pick<Storage, 'getItem' | 'setItem'> }
): LocalDeviceProfile {
  const id = getOrCreateStableDeviceId(options?.storage);
  const meta = detectDeviceMetadata(options?.userAgent);
  return { id, ...meta };
}

export function resetDeviceIdentityForTest(): void {
  inMemoryFallbackId = null;
}
