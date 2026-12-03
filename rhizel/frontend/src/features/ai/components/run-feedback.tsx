'use client';
import { useState } from 'react';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useCan } from '@/lib/current-user';
import { sendJson } from '@/lib/use-resource';
import { cn, timeAgo } from '@/lib/utils';
import type { AgentRunFeedback } from '@rhizel/shared/api-types';

/**
 * "Was this helpful?" under a finished run's findings. One vote per person (voting again replaces it);
 * a "no" can carry the actual cause, which feeds the eval set. Viewers see the tally only.
 */
export function RunFeedback({
  runId,
  feedback,
  onChange,
}: {
  runId: string;
  feedback: AgentRunFeedback;
  onChange: (f: AgentRunFeedback) => void;
}) {
  const canVote = useCan('member');
  const mine = feedback.mine;
  const [correcting, setCorrecting] = useState(false);
  const [cause, setCause] = useState(mine?.correctedCause ?? '');
  const [saving, setSaving] = useState(false);

  const vote = async (helpful: boolean, correctedCause?: string) => {
    setSaving(true);
    try {
      const res = await sendJson<{ feedback: AgentRunFeedback }>(`/api/ai/runs/${encodeURIComponent(runId)}/feedback`, 'POST', {
        helpful,
        ...(correctedCause !== undefined ? { correctedCause } : {}),
      });
      onChange(res.feedback);
      if (helpful) setCorrecting(false);
      else if (correctedCause !== undefined) {
        setCorrecting(false);
        toast('Thanks, your correction was saved');
      }
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const tally = [
    feedback.helpful ? `${feedback.helpful} found this helpful` : '',
    feedback.notHelpful ? `${feedback.notHelpful} didn't` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="space-y-3 border-t px-5 py-3.5 sm:pl-[60px]">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {canVote && (
          <>
            <span>Was this helpful?</span>
            <Button
              variant="outline"
              size="sm"
              disabled={saving}
              aria-pressed={mine?.helpful === true}
              className={cn(mine?.helpful === true && 'border-success/40 bg-success/10 text-success')}
              onClick={() => void vote(true)}
            >
              <ThumbsUp /> Yes
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={saving}
              aria-pressed={mine?.helpful === false}
              className={cn(mine?.helpful === false && 'border-destructive/40 bg-destructive/10 text-destructive')}
              onClick={() => {
                setCorrecting(true);
                void vote(false);
              }}
            >
              <ThumbsDown /> No
            </Button>
          </>
        )}
        {tally && <span className={cn(canVote && 'ml-auto')}>{tally}</span>}
        {!canVote && !tally && <span>No feedback yet.</span>}
      </div>

      {canVote && (correcting || (mine?.helpful === false && !mine.correctedCause)) && (
        <div className="space-y-2">
          <label htmlFor={`cause-${runId}`} className="text-xs font-medium">
            What was the actual cause? <span className="font-normal text-muted-foreground">(optional, helps improve the agent)</span>
          </label>
          <Textarea
            id={`cause-${runId}`}
            value={cause}
            maxLength={4000}
            rows={3}
            placeholder="e.g. The pricing service returned 404 for archived products"
            onChange={(e) => setCause(e.target.value)}
          />
          <div className="flex gap-2">
            <Button size="sm" disabled={saving || !cause.trim()} onClick={() => void vote(false, cause)}>
              Save correction
            </Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setCorrecting(false)}>
              Not now
            </Button>
          </div>
        </div>
      )}

      {feedback.corrections.length > 0 && (
        <ul className="space-y-1.5">
          {feedback.corrections.map((c, i) => (
            <li key={i} className="rounded-md bg-muted/60 px-3 py-2 text-xs">
              <span className="font-medium">{c.by}</span>
              <span className="text-muted-foreground"> · corrected {timeAgo(c.at)}</span>
              <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground/90">{c.cause}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
