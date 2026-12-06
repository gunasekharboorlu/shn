import React from 'react';
import { AlertTriangle, CheckCircle2, Clock3, WifiOff } from 'lucide-react';
import type { SyncStatus } from '../../types/continuum';

interface StatusIndicatorProps {
  status: SyncStatus;
  pendingCount?: number;
  compact?: boolean;
}

const STATUS_META: Record<
  SyncStatus,
  {
    label: string;
    textClass: string;
    Icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  }
> = {
  synced: {
    label: 'Synced',
    textClass: 'text-emerald-700',
    Icon: CheckCircle2,
  },
  pending: {
    label: 'Pending sync',
    textClass: 'text-amber-700',
    Icon: Clock3,
  },
  conflict: {
    label: 'Conflict needs review',
    textClass: 'text-orange-700',
    Icon: AlertTriangle,
  },
  'offline-local': {
    label: 'Saved locally',
    textClass: 'text-slate-600',
    Icon: WifiOff,
  },
};

export const StatusIndicator: React.FC<StatusIndicatorProps> = ({
  status,
  pendingCount,
  compact = false,
}) => {
  const { label, textClass, Icon } = STATUS_META[status];
  const displayLabel =
    status === 'pending' && pendingCount && pendingCount > 0
      ? compact
        ? `${pendingCount} pending`
        : `${pendingCount} pending ${pendingCount === 1 ? 'op' : 'ops'}`
      : compact && status === 'conflict'
        ? 'Conflict'
        : label;

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${textClass}`}>
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{displayLabel}</span>
    </span>
  );
};
