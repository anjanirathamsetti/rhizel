'use client';
import { useState } from 'react';
import { toast } from '@/components/ui/toast';
import { useCan } from '@/lib/current-user';
import { sendJson } from '@/lib/use-resource';
import type { AgentRunDetail } from '@rhizel/shared/api-types';

/**
 * Approve or decline a run paused at `awaiting_approval`. Members and admins may decide; approving
 * queues the run to open its pull request, declining ends it without any write.
 */
export function useRunDecision(runId: string, onChange: (run: AgentRunDetail) => void) {
  const canDecide = useCan('member');
  const [saving, setSaving] = useState(false);

  const decide = async (approve: boolean, reason?: string): Promise<boolean> => {
    setSaving(true);
    try {
      const trimmed = reason?.trim();
      const res = await sendJson<{ run: AgentRunDetail }>(`/api/ai/runs/${encodeURIComponent(runId)}/decision`, 'POST', {
        approve,
        ...(trimmed ? { reason: trimmed } : {}),
      });
      onChange(res.run);
      toast(approve ? 'Approved — queued to open pull request' : 'Pull request proposal declined');
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    } finally {
      setSaving(false);
    }
  };

  return { canDecide, saving, decide };
}
