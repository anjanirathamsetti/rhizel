import { describe, expect, it } from 'vitest';
import {
  bareToolName,
  buildRunTimeline,
  describeResult,
  describeToolCall,
  formatRunOffset,
  parseFindingSummary,
} from '../src/agent-run-steps';
import type { AgentRunModelCall, AgentRunStep } from '../src/api-types';

const T0 = 1_000_000;
let seq = 0;
const node = (name: string, at: number, output: string, durationMs = 100): AgentRunStep => ({
  seq: ++seq,
  tool: name,
  input: { node: name },
  output,
  durationMs,
  at: T0 + at,
});
const tool = (name: string, at: number, input: unknown, output: string, durationMs = 50): AgentRunStep => ({
  seq: ++seq,
  tool: name,
  input,
  output,
  durationMs,
  at: T0 + at,
});
const call = (nodeName: string, at: number, latencyMs = 400): AgentRunModelCall => ({
  node: nodeName,
  model: 'claude-sonnet-5-5',
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  latencyMs,
  at: T0 + at,
});

describe('describing tool calls', () => {
  it('drops a server prefix from gateway tool names', () => {
    expect(bareToolName('github-get_file_contents')).toBe('get_file_contents');
    expect(bareToolName('github__search_code')).toBe('search_code');
    expect(bareToolName('search_traces')).toBe('search_traces');
  });

  it('says what each tool did in plain words', () => {
    expect(describeToolCall('github-get_file_contents', { owner: 'acme', repo: 'orders', path: 'src/pricing/price-mapper.ts' })).toBe(
      'Read price-mapper.ts in acme/orders',
    );
    expect(describeToolCall('github-search_code', { query: 'discount.cents repo:acme/orders' })).toBe('Searched code for “discount.cents”');
    expect(describeToolCall('search_traces', { route: '/api/orders/:id/quote', method: 'POST', status: 'error' })).toBe(
      'Searched recent failed requests to POST /api/orders/:id/quote',
    );
    expect(describeToolCall('get_trace', { trace_id: '3a32f1c09b7e4d2a8c51e0f7a6b49577' })).toBe('Opened trace 3a32…9577');
    expect(describeToolCall('github-create_pull_request', { title: 'Treat a missing discount as zero' })).toBe(
      'Opened a pull request: Treat a missing discount as zero',
    );
    expect(describeToolCall('github-get_me', {})).toBe('Get me');
  });

  it('summarises results, refusals and errors', () => {
    expect(describeResult('Refused: acme/billing is not a repository of orders-api')).toBe(
      'Blocked: acme/billing is not a repository of orders-api',
    );
    expect(describeResult('Error: ValidationError: owner is required')).toBe('Failed: ValidationError: owner is required');
    expect(describeResult('a\nb\nc', 'get_file_contents')).toBe('3 lines');
    expect(describeResult('[{"sha":"a"},{"sha":"b"}]')).toBe('2 results');
    expect(describeResult('{"total_count":1,"items":[]}')).toBe('1 result');
    expect(describeResult('\n14 traces, all POST\nmore')).toBe('14 traces, all POST');
    expect(describeResult(undefined)).toBe('No result recorded');
    expect(describeResult('{"occurrences":184,"affectedUsers":67,"route":"POST /orders/quote","nested":{"a":1}}')).toBe(
      'occurrences: 184 · affected users: 67 · route: POST /orders/quote',
    );
    expect(describeResult('{"number":418,"url":"https://github.com/acme/orders/pull/418"}')).toBe(
      'https://github.com/acme/orders/pull/418',
    );
  });
});

describe('the run timeline', () => {
  const steps = [
    node('load_evidence', 200, 'Evidence: trace abc, 5 sources, ~3000 tokens', 200),
    node('dedupe', 250, 'No earlier finding for 3a32', 50),
    node('triage', 1500, 'Triage: code-defect. A null discount reaches the mapper', 1250),
    tool('search_traces', 3000, { route: '/q', status: 'error' }, '14 traces'),
    tool('github-get_file_contents', 5000, { owner: 'acme', repo: 'orders', path: 'src/a.ts' }, 'line1\nline2'),
    tool(
      'github-get_file_contents',
      6000,
      { owner: 'acme', repo: 'billing', path: 'b.ts' },
      'Refused: acme/billing is not a repository of orders-api',
      0,
    ),
    node('investigate', 8000, 'Investigated with 3 tool calls', 6500),
    node('synthesize', 9500, 'fix-suggested (82%): A null discount reaches the mapper', 1500),
    node('save', 9600, 'Saved for reuse for 24h', 100),
    node('finalize', 9700, 'Finished', 100),
  ];
  const modelCalls = [
    call('triage', 1400, 1000),
    call('investigate', 2500, 900),
    call('investigate', 7500, 800),
    call('synthesize', 9400, 1400),
  ];
  const phases = buildRunTimeline({ steps, modelCalls, startedAt: T0, createdAt: T0 - 5000 });

  it('groups rows by phase in time order', () => {
    expect(phases.map((p) => p.label)).toEqual(['Evidence and triage', 'Investigate', 'Synthesize']);
    expect(phases[1]!.rows.map((r) => r.kind)).toEqual(['model', 'tool', 'tool', 'tool', 'model']);
  });

  it('shows model calls instead of their node, and hides finalize', () => {
    const all = phases.flatMap((p) => p.rows);
    expect(all.filter((r) => r.kind === 'step').map((r) => r.node)).toEqual(['load_evidence', 'dedupe', 'save']);
    expect(all.some((r) => r.node === 'finalize')).toBe(false);
  });

  it('describes model calls by what they led to', () => {
    const [plan, , , , last] = phases[1]!.rows;
    expect(plan).toMatchObject({ did: 'Planned the investigation', found: 'Asked for 3 tool calls' });
    expect(last).toMatchObject({ did: 'Decided what to look at next', found: 'Finished investigating' });
    expect(phases[0]!.rows.find((r) => r.kind === 'model')).toMatchObject({
      did: 'Checked whether this error needs investigating',
      found: 'code-defect. A null discount reaches the mapper',
    });
    expect(phases[2]!.rows[0]).toMatchObject({ did: 'Wrote the finding', found: 'Fix suggested, 82% confident' });
  });

  it('marks refused calls and times rows from the run start', () => {
    const refused = phases[1]!.rows.find((r) => r.status === 'refused');
    expect(refused?.found).toMatch(/^Blocked: acme\/billing/);
    expect(phases[1]!.rows[0]!.startMs).toBe(1600); // 2500 - 900 latency
    expect(formatRunOffset(phases[1]!.rows[2]!.startMs)).toBe('5.0s'); // starts 4.95s in
    expect(formatRunOffset(125_400)).toBe('2:05');
  });

  it('puts tool calls of an unfinished node in a phase by kind', () => {
    const live = buildRunTimeline({
      steps: [tool('github-create_branch', 100, { branch: 'rhizel/fix-1' }, 'ok'), tool('search_traces', 200, {}, '1 trace')],
      startedAt: T0,
      createdAt: T0,
    });
    expect(live.map((p) => [p.id, p.rows.map((r) => r.kind)])).toEqual([
      ['investigate', ['tool']],
      ['pr', ['write']],
    ]);
  });

  it('falls back to node rows for runs without recorded model calls', () => {
    const old = buildRunTimeline({ steps: [node('triage', 100, 'Triage: config. Bad env var')], startedAt: T0, createdAt: T0 });
    expect(old[0]!.rows[0]).toMatchObject({ kind: 'step', did: 'Checked whether this error needs investigating' });
  });
});

describe('parsing the finding summary', () => {
  it('pulls the root cause, fix, diff and its size from a finding', () => {
    const summary = [
      '### Root cause',
      'A null `discount` reaches PriceMapper.toDto.',
      '',
      '### How it got there',
      '1. No promo code',
      '',
      '### Suggested fix',
      'Treat a missing discount as zero.',
      '```diff',
      '--- a/src/pricing/price-mapper.ts',
      '+++ b/src/pricing/price-mapper.ts',
      '@@ -1,1 +1,1 @@',
      '-    discount: q.discount.cents,',
      '+    discount: q.discount?.cents ?? 0,',
      '```',
    ].join('\n');
    expect(parseFindingSummary(summary)).toEqual({
      rootCause: 'A null `discount` reaches PriceMapper.toDto.',
      fix: 'Treat a missing discount as zero.',
      diff: [
        '--- a/src/pricing/price-mapper.ts',
        '+++ b/src/pricing/price-mapper.ts',
        '@@ -1,1 +1,1 @@',
        '-    discount: q.discount.cents,',
        '+    discount: q.discount?.cents ?? 0,',
      ].join('\n'),
      files: ['src/pricing/price-mapper.ts'],
      added: 1,
      removed: 1,
      repo: undefined,
    });
  });

  it('reads the proposal summary of a paused run', () => {
    const summary = [
      '### Root cause',
      'Null discount.',
      '',
      '### Proposed pull request',
      '- **Repository:** `acme/orders` (`rhizel/fix-1` → `main`)',
      '- **Title:** Fix (Draft pull request)',
      '',
      'Use a zero discount.',
      '```diff',
      '+++ b/a.ts',
      '+x',
      '```',
    ].join('\n');
    expect(parseFindingSummary(summary)).toMatchObject({
      rootCause: 'Null discount.',
      fix: 'Use a zero discount.',
      repo: 'acme/orders',
      added: 1,
    });
  });

  it('copes with a plain summary and none at all', () => {
    expect(parseFindingSummary('The cache was cold.').rootCause).toBe('The cache was cold.');
    expect(parseFindingSummary(undefined)).toEqual({ files: [], added: 0, removed: 0 });
  });
});
