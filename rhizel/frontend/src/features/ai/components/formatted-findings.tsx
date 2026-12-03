'use client';
import { ExternalLink } from 'lucide-react';
import { CopyButton } from '@/components/data-display/json-view';
import { cn } from '@/lib/utils';

/**
 * Safe, structured formatter for RCA agent `summary` text (no `dangerouslySetInnerHTML`).
 * Turns headings (`### Root cause` or `Root cause: …`), inline `` `code` ``, `**bold**`, numbered
 * steps, bullet lists, and fenced code / diff blocks into scannable typography matching Rhizel's
 * trace explanation panels.
 */

type Block =
  | { kind: 'heading'; title: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'ol'; items: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'code'; lang: string; code: string };

const INLINE_HEADING = /^(Root cause|Suggested fix|How it got there|Evidence|Verification|Summary|Impact|Resolution):\s+(.+)$/i;

function parseBlocks(raw: string): Block[] {
  const out: Block[] = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let cursor = 0;

  const pushProse = (chunk: string) => {
    const lines = chunk.split(/\r?\n/);
    let para: string[] = [];
    let list: { kind: 'ol' | 'ul'; items: string[] } | null = null;

    const flushPara = () => {
      const joined = para.join(' ').trim();
      para = [];
      if (!joined) return;
      const m = INLINE_HEADING.exec(joined);
      if (m) {
        out.push({ kind: 'heading', title: m[1]! });
        out.push({ kind: 'paragraph', text: m[2]! });
      } else {
        out.push({ kind: 'paragraph', text: joined });
      }
    };
    const flushList = () => {
      if (list && list.items.length) out.push(list);
      list = null;
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushPara();
        flushList();
        continue;
      }
      const h = /^#{1,4}\s+(.+)$/.exec(line);
      if (h) {
        flushPara();
        flushList();
        out.push({ kind: 'heading', title: h[1]!.replace(/:$/, '').trim() });
        continue;
      }
      const ol = /^\d+[.)]\s+(.+)$/.exec(line);
      if (ol) {
        flushPara();
        if (list?.kind !== 'ol') {
          flushList();
          list = { kind: 'ol', items: [] };
        }
        list.items.push(ol[1]!);
        continue;
      }
      const ul = /^[-*•]\s+(.+)$/.exec(line);
      if (ul) {
        flushPara();
        if (list?.kind !== 'ul') {
          flushList();
          list = { kind: 'ul', items: [] };
        }
        list.items.push(ul[1]!);
        continue;
      }
      flushList();
      para.push(line);
    }
    flushPara();
    flushList();
  };

  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(raw)) !== null) {
    if (match.index > cursor) pushProse(raw.slice(cursor, match.index));
    out.push({ kind: 'code', lang: (match[1] ?? '').toLowerCase(), code: (match[2] ?? '').replace(/\n$/, '') });
    cursor = match.index + match[0].length;
  }
  if (cursor < raw.length) pushProse(raw.slice(cursor));
  return out;
}

/** Formats `` `inline code` ``, `**bold**`, and `PR #123` references into React elements. */
function renderInline(text: string, prUrl?: string): React.ReactNode[] {
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\bPR\s*#\d+\b)/g;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(
        <code
          key={k++}
          className="rounded border border-border/60 bg-muted/70 px-1.5 py-0.5 font-mono text-[12px] font-medium text-foreground"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parts.push(
        <strong key={k++} className="font-semibold text-foreground">
          {tok.slice(2, -2)}
        </strong>,
      );
    } else if (prUrl) {
      parts.push(
        <a
          key={k++}
          href={prUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 font-medium text-brand hover:underline"
        >
          {tok}
          <ExternalLink className="size-3" />
        </a>,
      );
    } else {
      parts.push(tok);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function CodeFence({ lang, code }: { lang: string; code: string }) {
  const lines = code.split(/\r?\n/);
  const isDiff = lang === 'diff' || lines.some((l) => l.startsWith('+') || l.startsWith('-'));
  const firstComment = lines[0]?.match(/^(?:\/\/|#)\s*(\S+\.\w+)/)?.[1];
  const label = firstComment ?? (isDiff ? 'Suggested diff' : lang || 'code');

  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1.5">
        <span className="font-mono text-[11px] text-muted-foreground">{label}</span>
        <CopyButton text={code} className="size-5" />
      </div>
      <pre className="overflow-x-auto py-2 font-mono text-[12px] leading-[1.6]">
        {lines.map((line, i) => {
          const added = isDiff && line.startsWith('+') && !line.startsWith('+++');
          const removed = isDiff && line.startsWith('-') && !line.startsWith('---');
          const comment = /^\s*(\/\/|#)/.test(line);
          return (
            <div
              key={i}
              className={cn(
                'px-3',
                added && 'bg-success/[0.08] text-success',
                removed && 'bg-destructive/[0.08] text-destructive',
                !added && !removed && comment && 'text-muted-foreground',
              )}
            >
              {line || ' '}
            </div>
          );
        })}
      </pre>
    </div>
  );
}

export function FormattedFindings({ summary, prUrl }: { summary: string; prUrl?: string }) {
  const blocks = parseBlocks(summary);
  return (
    <div className="space-y-3.5 text-[13.5px] leading-[1.65] text-foreground/90">
      {blocks.map((b, i) => {
        if (b.kind === 'heading') {
          return (
            <h3
              key={i}
              className={cn('text-[11px] font-semibold uppercase tracking-wider text-muted-foreground', i > 0 && 'border-t pt-3.5')}
            >
              {b.title}
            </h3>
          );
        }
        if (b.kind === 'paragraph') {
          return (
            <p key={i} className="break-words">
              {renderInline(b.text, prUrl)}
            </p>
          );
        }
        if (b.kind === 'ol') {
          return (
            <ol key={i} className="space-y-2">
              {b.items.map((item, j) => (
                <li key={j} className="flex items-start gap-2.5">
                  <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-muted font-mono text-[10.5px] font-semibold text-muted-foreground">
                    {j + 1}
                  </span>
                  <span className="min-w-0 flex-1 break-words">{renderInline(item, prUrl)}</span>
                </li>
              ))}
            </ol>
          );
        }
        if (b.kind === 'ul') {
          return (
            <ul key={i} className="space-y-1.5">
              {b.items.map((item, j) => (
                <li key={j} className="flex items-start gap-2.5">
                  <span className="mt-2 size-1.5 shrink-0 rounded-full bg-muted-foreground/50" />
                  <span className="min-w-0 flex-1 break-words">{renderInline(item, prUrl)}</span>
                </li>
              ))}
            </ul>
          );
        }
        return <CodeFence key={i} lang={b.lang} code={b.code} />;
      })}
    </div>
  );
}
