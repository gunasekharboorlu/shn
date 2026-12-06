import type { ConflictFieldDiff, SyncConflict } from '../types/continuum';
import {
  isConflictReadyToFinalize,
  resolveConflictField,
} from '../utils/workspaceLogic';

/**
 * Conflict Resolution Service Facade
 * Milestone 1 operates on demo conflicts in local state to demonstrate
 * field-level explanations and non-destructive manual resolution.
 * Milestone 6 connects this layer to real version-vector conflict detection.
 */
export const conflictService = {
  selectFieldResolution(
    conflict: SyncConflict,
    fieldPath: string,
    choice: ConflictFieldDiff['resolution'],
    mergedValue?: string
  ): SyncConflict {
    return resolveConflictField(conflict, fieldPath, choice, mergedValue);
  },

  canFinalize(conflict: SyncConflict): boolean {
    return isConflictReadyToFinalize(conflict);
  },

  describeFieldResolution(field: ConflictFieldDiff): string {
    switch (field.resolution) {
      case 'keep_local':
        return `Keep ${field.localDeviceName}`;
      case 'keep_remote':
        return `Keep ${field.remoteDeviceName}`;
      case 'merged':
        return 'Custom merged value';
      default:
        return 'Needs your decision';
    }
  },
};
