'use client';
import { CheckCircle2, CircleAlert, X } from 'lucide-react';
import { cn, formatMs, timeAgo } from '@/lib/utils';
import type { ConnectionTestResult } from '@rhizel/shared/api-types';

/** Outcome of a connection test: a headline, then each check with what was found or why it failed. */
export function ConnectionTestPanel({
  result,
  onDismiss,
  children,
  className,
}: {
  result: ConnectionTestResult;
  onDismiss?: () => void;
  /** extra rows under the checks (e.g. per-repository results) */
  children?: React.ReactNode;
  className?: string;
}) {
  const Icon = result.ok ? CheckCircle2 : CircleAlert;
  return (
    <div
      role="status"
      className={cn(
        'rounded-lg border text-xs',
        result.ok ? 'border-success/30 bg-success/[0.04]' : 'border-destructive/30 bg-destructive/[0.04]',
        className,
      )}
    >
      <div className="flex items-start gap-2 px-3 py-2.5">
        <Icon className={cn('mt-px size-4 shrink-0', result.ok ? 'text-success' : 'text-destructive')} />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-foreground">{result.message}</div>
          <div className="text-[11px] text-muted-foreground">Tested {timeAgo(result.testedAt)}</div>
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="grid size-5 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
      {result.checks.length > 0 && (
        <ul className="divide-y border-t">
          {result.checks.map((c, i) => (
            <li key={i} className="flex items-start gap-2 px-3 py-2">
              <span className={cn('mt-1 size-1.5 shrink-0 rounded-full', c.ok ? 'bg-success' : 'bg-destructive')} />
              <span className="w-36 shrink-0 font-medium">{c.label}</span>
              <span className={cn('min-w-0 flex-1 break-words', c.ok ? 'text-muted-foreground' : 'text-destructive')}>{c.detail}</span>
              {c.durationMs !== undefined && (
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{formatMs(c.durationMs)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {children}
    </div>
  );
}
