import 'server-only';
import type { AiConfig, ConnectionCheck, ModelTestResult } from '@rhizel/shared/api-types';
import { env } from '../env';
import { signRequest } from './aws-sigv4';
import { CredentialError, resolveAwsCredentials, resolveGoogleToken } from './cloud-credentials';
import { errorText, outbound, OutboundError, type OutboundResponse } from './outbound';

/**
 * Connection test for the configured model: resolve credentials the way the provider expects, then
 * ask the model for a single token. A 2xx answer proves the credentials, region/project/gateway,
 * model ID and invoke permission all line up. Costs at most a few input tokens.
 */

export type ModelTarget = Pick<AiConfig, 'provider' | 'model' | 'baseUrl' | 'region' | 'projectId'>;

const PROMPT = 'Reply with OK.';
const TIMEOUT_MS = 20_000;

/** Missing fields for this provider, as a message for a 400. */
export function validateModelTarget(t: ModelTarget): string | undefined {
  if (!['bedrock', 'vertex', 'bifrost'].includes(t.provider)) return 'Unknown AI provider';
  if (!t.model?.trim()) return 'Enter a model ID first';
  if (t.model.length > 200 || /\s/.test(t.model)) return 'Model ID must be a single word';
  if (t.provider === 'bifrost') {
    if (!t.baseUrl?.trim()) return 'Enter the gateway URL first';
    if (!/^https?:\/\/\S+$/.test(t.baseUrl)) return 'Gateway URL must start with http:// or https://';
    try {
      new URL(t.baseUrl);
    } catch {
      return 'Gateway URL is not a valid URL';
    }
  }
  if (t.provider === 'bedrock' && t.region && !/^[a-z]{2}(-gov)?-[a-z]+-\d$/.test(t.region)) return 'Unknown AWS region';
  if (t.provider === 'vertex') {
    if (t.region && !/^(global|[a-z]+-[a-z]+\d)$/.test(t.region)) return 'Unknown Vertex AI location';
    if (t.projectId && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(t.projectId)) return 'That doesn’t look like a Google Cloud project ID';
  }
  return undefined;
}

class ModelError extends Error {}

interface Attempt {
  checks: ConnectionCheck[];
  /** what to call the target in the summary, e.g. "us-east-1" or the gateway host */
  where: string;
}

/** Times `fn`, recording a check that fails with the thrown message. */
async function step<T>(checks: ConnectionCheck[], label: string, fn: () => Promise<{ value: T; detail?: string }>): Promise<T | undefined> {
  const t0 = Date.now();
  try {
    const { value, detail } = await fn();
    checks.push({ label, ok: true, detail, durationMs: Date.now() - t0 });
    return value;
  } catch (err) {
    const known = err instanceof CredentialError || err instanceof OutboundError || err instanceof ModelError;
    checks.push({ label, ok: false, detail: known ? (err as Error).message : 'Unexpected error', durationMs: Date.now() - t0 });
    if (!known) console.error('[rhizel] model connection test', err);
    return undefined;
  }
}

function modelReply(r: OutboundResponse, hint: (status: number) => string | undefined): { value: true; detail?: string } {
  if (r.ok) return { value: true, detail: `HTTP ${r.status}` };
  const extra = hint(r.status);
  throw new ModelError(`${errorText(r)} (HTTP ${r.status})${extra ? `. ${extra}` : ''}`);
}

async function testBedrock(t: ModelTarget): Promise<Attempt> {
  const checks: ConnectionCheck[] = [];
  const region = t.region || 'us-east-1';
  const creds = await step(checks, 'AWS credentials', async () => {
    const c = await resolveAwsCredentials(region);
    return { value: c.value, detail: `From ${c.source}` };
  });
  if (creds) {
    await step(checks, 'Model responds', async () => {
      const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(t.model)}/converse`;
      const body = JSON.stringify({ messages: [{ role: 'user', content: [{ text: PROMPT }] }], inferenceConfig: { maxTokens: 1 } });
      const headers = signRequest({
        method: 'POST',
        url,
        region,
        service: 'bedrock',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        credentials: creds,
      });
      const r = await outbound(url, { method: 'POST', headers, body }, TIMEOUT_MS);
      return modelReply(r, (s) =>
        s === 403
          ? 'Check the IAM policy allows bedrock:InvokeModel and that model access is granted in this region'
          : s === 404 || s === 400
            ? 'Check the model ID (some models need an inference profile ID such as us.anthropic.…)'
            : undefined,
      );
    });
  }
  return { checks, where: region };
}

async function testVertex(t: ModelTarget): Promise<Attempt> {
  const checks: ConnectionCheck[] = [];
  const location = t.region || 'global';
  const token = await step(checks, 'Google credentials', async () => {
    const c = await resolveGoogleToken();
    return { value: c.value, detail: `From ${c.source}` };
  });
  if (token) {
    const project = t.projectId || env.ai.gcp.project || token.project;
    if (!project) {
      checks.push({ label: 'Google Cloud project', ok: false, detail: 'Enter the project ID (or set GOOGLE_CLOUD_PROJECT on the server)' });
    } else {
      await step(checks, 'Model responds', async () => {
        const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
        const anthropic = /^claude/i.test(t.model);
        const base = `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/${
          anthropic ? 'anthropic' : 'google'
        }/models/${encodeURIComponent(t.model)}`;
        const [url, body] = anthropic
          ? [`${base}:rawPredict`, { anthropic_version: 'vertex-2023-10-16', max_tokens: 1, messages: [{ role: 'user', content: PROMPT }] }]
          : [
              `${base}:generateContent`,
              { contents: [{ role: 'user', parts: [{ text: PROMPT }] }], generationConfig: { maxOutputTokens: 1 } },
            ];
        const r = await outbound(
          url,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${token.accessToken}`, 'content-type': 'application/json', 'x-goog-user-project': project },
            body: JSON.stringify(body),
          },
          TIMEOUT_MS,
        );
        return modelReply(r, (s) =>
          s === 403
            ? 'Check the Vertex AI API is enabled and the account has roles/aiplatform.user'
            : s === 404
              ? `Check the model ID and that it is enabled in Model Garden for ${location}`
              : undefined,
        );
      });
    }
  }
  return { checks, where: location };
}

async function testBifrost(t: ModelTarget): Promise<Attempt> {
  const checks: ConnectionCheck[] = [];
  const base = t.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const host = new URL(base).host;
  checks.push({
    label: 'Gateway key',
    ok: true,
    detail: env.ai.apiKey ? 'RHIZEL_AI_API_KEY is set' : 'No RHIZEL_AI_API_KEY; calling the gateway without a key',
  });
  await step(checks, 'Model responds', async () => {
    const r = await outbound(
      `${base}/v1/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(env.ai.apiKey ? { authorization: `Bearer ${env.ai.apiKey}` } : {}) },
        body: JSON.stringify({ model: t.model, max_tokens: 1, messages: [{ role: 'user', content: PROMPT }] }),
      },
      TIMEOUT_MS,
    );
    if (r.status >= 300 && r.status < 400) throw new ModelError(`The gateway redirected (HTTP ${r.status}); use its final URL`);
    return modelReply(r, (s) =>
      s === 401 || s === 403
        ? 'The gateway wants a virtual key: set RHIZEL_AI_API_KEY on the Rhizel server'
        : s === 404
          ? 'Check the gateway URL and that the model is configured as provider/model in Bifrost'
          : undefined,
    );
  });
  return { checks, where: host };
}

export async function testModelConnection(t: ModelTarget): Promise<ModelTestResult> {
  const run = t.provider === 'bedrock' ? testBedrock : t.provider === 'vertex' ? testVertex : testBifrost;
  const { checks, where } = await run(t);
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  const failed = checks.find((c) => !c.ok);
  return {
    ok,
    provider: t.provider,
    model: t.model,
    message: ok ? `Connected to ${t.model} via ${where}` : `${failed?.label ?? 'Connection'} failed: ${failed?.detail ?? 'unknown error'}`,
    checks,
    testedAt: Date.now(),
  };
}
