'use client';
import { useCallback, useState } from 'react';
import { GitPullRequest } from 'lucide-react';
import { toast } from '@/components/ui/toast';
import { sendJson } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { ConnectionTestPanel } from '@/features/ai/components/connection-test';
import type { GithubTestResult } from '@rhizel/shared/api-types';

/** Runs POST /api/ai/github/test and keeps the latest result. */
export function useGithubTest() {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<GithubTestResult | null>(null);
  const run = useCallback(() => {
    setTesting(true);
    sendJson<GithubTestResult>('/api/ai/github/test', 'POST')
      .then((r) => {
        setResult(r);
        toast(r.ok ? 'GitHub connection works' : 'GitHub connection has problems', r.ok ? undefined : 'error');
      })
      .catch((e: Error) => toast(e.message, 'error'))
      .finally(() => setTesting(false));
  }, []);
  return { testing, result, run, clear: () => setResult(null) };
}

/** The GitHub test outcome, with one row per repository in Sources. */
export function GithubTestPanel({ result, onDismiss }: { result: GithubTestResult; onDismiss: () => void }) {
  return (
    <ConnectionTestPanel result={result} onDismiss={onDismiss}>
      {result.repositories.length > 0 && (
        <div className="border-t">
          <div className="px-3 pb-1 pt-2 text-[10.5px] font-medium uppercase tracking-wider text-muted-foreground">Repositories</div>
          <ul className="divide-y">
            {result.repositories.map((r) => (
              <li key={`${r.repo}@${r.branch}`} className="flex items-start gap-2 px-3 py-2">
                <span className={cn('mt-1 size-1.5 shrink-0 rounded-full', r.ok ? 'bg-success' : 'bg-destructive')} />
                <span className="w-56 min-w-0 shrink-0 truncate font-mono" title={`${r.repo} @ ${r.branch}`}>
                  {r.repo}
                  <span className="text-muted-foreground"> @ {r.branch}</span>
                </span>
                <span className={cn('min-w-0 flex-1 break-words', r.ok ? 'text-muted-foreground' : 'text-destructive')}>{r.detail}</span>
                {r.pullRequestsAllowed && (
                  <span title="Agents may open pull requests here" className="shrink-0 text-muted-foreground">
                    <GitPullRequest className="size-3.5" />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </ConnectionTestPanel>
  );
}
