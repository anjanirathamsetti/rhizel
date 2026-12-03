'use client';
import { useState } from 'react';
import { Check, GitPullRequest, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useCan } from '@/lib/current-user';
import { sendJson } from '@/lib/use-resource';
import type { AgentRunDetail } from '@rhizel/shared/api-types';

/**
 * Approval bar shown under the proposed change when a run is `awaiting_approval`.
 * Members and admins can approve (queuing `open_pr`) or decline with an optional reason;
 * viewers see a read-only notice with no buttons.
 */
export function RunApproval({ runId, onChange }: { runId: string; onChange: (run: AgentRunDetail) => void }) {
  const canDecide = useCan('member');
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  const decide = async (approve: boolean, declineReason?: string) => {
    setSaving(true);
    try {
      const trimmed = declineReason?.trim();
      const res = await sendJson<{ run: AgentRunDetail }>(`/api/ai/runs/${encodeURIComponent(runId)}/decision`, 'POST', {
        approve,
        ...(trimmed ? { reason: trimmed } : {}),
      });
      onChange(res.run);
      setDeclining(false);
      toast(approve ? 'Approved — queued to open pull request' : 'Pull request proposal declined');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!canDecide) {
    return (
      <div className="border-t bg-amber-500/[0.04] px-5 py-3.5 text-xs text-muted-foreground sm:pl-[60px]">
        Waiting for a member or admin to approve or decline this pull request proposal.
      </div>
    );
  }

  return (
    <div className="space-y-3 border-t bg-amber-500/[0.04] px-5 py-3.5 sm:pl-[60px]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs text-foreground/90">
          <GitPullRequest className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>Approve to create the branch, commit this diff, and open the pull request.</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={saving} onClick={() => void decide(true)}>
            <Check /> Approve & open PR
          </Button>
          <Button variant="outline" size="sm" disabled={saving} aria-expanded={declining} onClick={() => setDeclining((prev) => !prev)}>
            <X /> Decline
          </Button>
        </div>
      </div>

      {declining && (
        <div className="space-y-2 pt-1">
          <label htmlFor={`decline-reason-${runId}`} className="text-xs font-medium">
            Reason for declining <span className="font-normal text-muted-foreground">(optional, up to 2,000 characters)</span>
          </label>
          <Textarea
            id={`decline-reason-${runId}`}
            value={reason}
            maxLength={2000}
            rows={2}
            placeholder="e.g. Hold off until after the release freeze"
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={saving} onClick={() => void decide(false, reason)}>
              Confirm decline
            </Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDeclining(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
