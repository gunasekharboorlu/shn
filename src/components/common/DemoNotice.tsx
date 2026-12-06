import React from 'react';
import { Info } from 'lucide-react';

interface DemoNoticeProps {
  title?: string;
  message: string;
  milestoneHint?: string;
}

export const DemoNotice: React.FC<DemoNoticeProps> = ({
  title = 'Milestone 1 Local Demo State',
  message,
  milestoneHint,
}) => {
  return (
    <div
      role="note"
      className="flex items-start gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600"
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" aria-hidden />
      <div className="min-w-0 flex-1 leading-relaxed">
        <span className="font-semibold text-slate-900">{title}: </span>
        <span>{message}</span>
        {milestoneHint && (
          <span className="ml-1.5 font-mono text-xs text-slate-500">({milestoneHint})</span>
        )}
      </div>
    </div>
  );
};
