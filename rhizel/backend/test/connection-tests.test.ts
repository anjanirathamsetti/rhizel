import { generateKeyPairSync, createVerify } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmbedded, setDbForTesting, type Db } from '../src/db/client';
import { migrate } from '../src/db/migrations';
import { env } from '../src/env';
import { clearRateLimit } from '../src/auth/guard';
import { SESSION_COOKIE } from '../src/auth/session';
import { createSession, createUser } from '../src/repositories/account-repository';
import { saveConfig } from '../src/repositories/config-repository';
import { saveApplicationSources } from '../src/repositories/source-repository';
import { signRequest } from '../src/services/aws-sigv4';
import { parseAwsProfile, signJwt } from '../src/services/cloud-credentials';
import { testModelConnection, validateModelTarget } from '../src/services/model-connection';
import { repoTargets, testGithubConnection } from '../src/services/github-connection';
import { POST as postModelTest } from '../src/http/ai/models/test';
import { POST as postGithubTest } from '../src/http/ai/github/test';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
const mutableEnv = env as unknown as Mutable<typeof env>;

const snapshot = () => ({
  ai: structuredClone(env.ai),
  github: structuredClone(env.github),
});

let savedEnv = snapshot();
let db: Db;

beforeAll(async () => {
  db = await createEmbedded();
  await migrate(db);
  setDbForTesting(db);
});

afterAll(async () => {
  setDbForTesting(undefined);
  await db.close();
});

beforeEach(async () => {
  savedEnv = snapshot();
  setDbForTesting(db);
  await db.exec('truncate users, sessions, app_config, source_projects cascade');
  Object.assign(mutableEnv.ai, {
    apiKey: undefined,
    aws: {
      ...mutableEnv.ai.aws,
      accessKeyId: undefined,
      secretAccessKey: undefined,
      sessionToken: undefined,
      profile: undefined,
      sharedCredentialsFile: '/nonexistent/aws-credentials',
      containerCredentialsRelativeUri: undefined,
      containerCredentialsFullUri: undefined,
      webIdentityTokenFile: undefined,
      roleArn: undefined,
    },
    gcp: {
      ...mutableEnv.ai.gcp,
      credentialsFile: undefined,
      defaultCredentialsFile: '/nonexistent/adc.json',
      project: undefined,
    },
  });
  Object.assign(mutableEnv.github, { token: undefined, appId: undefined, appPrivateKey: undefined });
});

afterEach(() => {
  Object.assign(mutableEnv.ai, savedEnv.ai);
  Object.assign(mutableEnv.github, savedEnv.github);
  vi.restoreAllMocks();
});

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('AWS SigV4 and credential helpers', () => {
  it('signs requests with double-encoded path segments and session tokens', () => {
    const headers = signRequest({
      method: 'POST',
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-opus-5-5%3A0/converse',
      region: 'us-east-1',
      service: 'bedrock',
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
      credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'sess-123' },
      now: new Date('2026-05-01T12:00:00Z'),
    });
    expect(headers['x-amz-date']).toBe('20260501T120000Z');
    expect(headers['x-amz-security-token']).toBe('sess-123');
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20260501\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
  });

  it('parses static keys from AWS shared credentials profiles', () => {
    const ini = `
      # comment
      [default]
      aws_access_key_id = AKIA_DEFAULT
      aws_secret_access_key = SECRET_DEFAULT

      [profile staging]
      aws_access_key_id = AKIA_STAGE
      aws_secret_access_key = SECRET_STAGE
      aws_session_token = TOK_STAGE
    `;
    expect(parseAwsProfile(ini, 'default')).toEqual({
      accessKeyId: 'AKIA_DEFAULT',
      secretAccessKey: 'SECRET_DEFAULT',
      sessionToken: undefined,
    });
    expect(parseAwsProfile(ini, 'staging')).toEqual({
      accessKeyId: 'AKIA_STAGE',
      secretAccessKey: 'SECRET_STAGE',
      sessionToken: 'TOK_STAGE',
    });
    expect(parseAwsProfile(ini, 'missing')).toBeUndefined();
  });

  it('signs verifiable RS256 JWTs', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const token = signJwt({ iss: '12345', iat: 1000, exp: 1600 }, pem);
    const [h, p, sig] = token.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iss: '12345', iat: 1000, exp: 1600 });
    const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'));
    expect(ok).toBe(true);
  });
});

describe('model connection tests', () => {
  it('validates provider fields before making outbound calls', () => {
    expect(validateModelTarget({ provider: 'bedrock', model: '', baseUrl: '', region: 'us-east-1', projectId: '' })).toMatch(/model ID/i);
    expect(validateModelTarget({ provider: 'bifrost', model: 'anthropic/claude', baseUrl: '', region: '', projectId: '' })).toMatch(
      /gateway URL/i,
    );
    expect(
      validateModelTarget({ provider: 'bifrost', model: 'anthropic/claude', baseUrl: 'ftp://bad', region: '', projectId: '' }),
    ).toMatch(/http/);
    expect(
      validateModelTarget({ provider: 'bedrock', model: 'anthropic.claude-opus-5-5', baseUrl: '', region: 'us-east-1', projectId: '' }),
    ).toBeUndefined();
  });

  it('tests Bedrock with signed Converse call and reports credential source', async () => {
    mutableEnv.ai.aws.accessKeyId = 'AKIATEST';
    mutableEnv.ai.aws.secretAccessKey = 'SECRETTEST';

    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/model/anthropic.claude-opus-5-5/converse');
      expect((init?.headers as Record<string, string>).authorization).toContain('us-west-2/bedrock/aws4_request');
      return jsonResponse({ output: { message: { content: [{ text: 'OK' }] } } });
    });

    const res = await testModelConnection({
      provider: 'bedrock',
      model: 'anthropic.claude-opus-5-5',
      region: 'us-west-2',
      baseUrl: '',
      projectId: '',
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(res.ok).toBe(true);
    expect(res.checks.map((c) => [c.label, c.ok])).toEqual([
      ['AWS credentials', true],
      ['Model responds', true],
    ]);
    expect(res.checks[0]?.detail).toContain('environment variables');
  });

  it('tests Bifrost gateway with bearer key and surfaces 401 hints', async () => {
    mutableEnv.ai.apiKey = 'bf-secret-key';
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'OK' } }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'invalid virtual key' } }, 401));

    const ok = await testModelConnection({
      provider: 'bifrost',
      model: 'anthropic/claude-opus-5-5',
      baseUrl: 'https://bifrost.internal:8080/v1/',
      region: '',
      projectId: '',
    });
    expect(ok.ok).toBe(true);
    expect(String(spy.mock.calls[0]?.[0])).toBe('https://bifrost.internal:8080/v1/chat/completions');
    expect((spy.mock.calls[0]?.[1]?.headers as Record<string, string>).authorization).toBe('Bearer bf-secret-key');

    const bad = await testModelConnection({
      provider: 'bifrost',
      model: 'anthropic/claude-opus-5-5',
      baseUrl: 'https://bifrost.internal:8080',
      region: '',
      projectId: '',
    });
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain('RHIZEL_AI_API_KEY');
    // secret value is never echoed back
    expect(JSON.stringify(bad)).not.toContain('bf-secret-key');
  });
});

describe('GitHub connection tests', () => {
  it('deduplicates repositories from Sources and ORs pullRequestsAllowed', () => {
    const targets = repoTargets([
      {
        application: 'orders',
        projects: [
          {
            id: 'p1',
            name: 'api',
            type: 'backend',
            sources: [
              { id: 's1', kind: 'repository', repo: 'Acme/Monorepo', branch: 'main', paths: ['apps/api'], allowPullRequests: false },
            ],
          },
          {
            id: 'p2',
            name: 'worker',
            type: 'worker',
            sources: [
              { id: 's2', kind: 'repository', repo: 'acme/monorepo', branch: 'main', paths: ['apps/worker'], allowPullRequests: true },
            ],
          },
        ],
      },
    ]);
    expect(targets).toEqual([{ repo: 'Acme/Monorepo', branch: 'main', pullRequestsAllowed: true }]);
  });

  it('verifies token auth, branch existence, and write permission when PRs are allowed', async () => {
    mutableEnv.github.token = 'ghp_supersecret';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/user')) return jsonResponse({ login: 'rhizel-bot' }, 200, { 'x-oauth-scopes': 'repo' });
      if (url.endsWith('/repos/acme/read-only')) return jsonResponse({ private: true, permissions: { push: false } });
      if (url.endsWith('/repos/acme/read-only/branches/main')) return jsonResponse({ name: 'main' });
      if (url.endsWith('/repos/acme/writable')) return jsonResponse({ private: true, permissions: { push: true } });
      if (url.endsWith('/repos/acme/writable/branches/main')) return jsonResponse({ name: 'main' });
      return jsonResponse({ message: 'Not Found' }, 404);
    });

    const res = await testGithubConnection([
      { repo: 'acme/writable', branch: 'main', pullRequestsAllowed: true },
      { repo: 'acme/read-only', branch: 'main', pullRequestsAllowed: true },
    ]);
    expect(res.ok).toBe(false);
    expect(res.identity).toBe('rhizel-bot');
    expect(res.repositories).toHaveLength(2);
    expect(res.repositories[0]?.ok).toBe(true);
    expect(res.repositories[1]?.ok).toBe(false);
    expect(res.repositories[1]?.detail).toMatch(/can’t push/);
    expect(JSON.stringify(res)).not.toContain('ghp_supersecret');
  });

  it('verifies GitHub App credentials and installation tokens', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    mutableEnv.github.appId = '9988';
    mutableEnv.github.appPrivateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replace(/\n/g, '\\n');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/app')) return jsonResponse({ name: 'Rhizel RCA' });
      if (url.includes('/app/installations?')) return jsonResponse([{ account: { login: 'acme' } }]);
      if (url.endsWith('/repos/acme/api/installation')) return jsonResponse({ id: 42 });
      if (url.endsWith('/app/installations/42/access_tokens') && init?.method === 'POST')
        return jsonResponse({ token: 'ghs_inst', permissions: { contents: 'write', pull_requests: 'write' } }, 201);
      if (url.endsWith('/repos/acme/api')) return jsonResponse({ private: true });
      if (url.endsWith('/repos/acme/api/branches/main')) return jsonResponse({ name: 'main' });
      return jsonResponse({ message: 'Not Found' }, 404);
    });

    const res = await testGithubConnection([{ repo: 'acme/api', branch: 'main', pullRequestsAllowed: true }]);
    expect(res.ok).toBe(true);
    expect(res.auth).toBe('app');
    expect(res.identity).toBe('Rhizel RCA');
    expect(res.repositories[0]?.ok).toBe(true);
  });
});

describe('connection-test HTTP endpoints', () => {
  async function sessionCookieFor(role: 'viewer' | 'member' | 'admin') {
    const user = await createUser({ email: `${role}@example.test`, name: role, role, passwordHash: 'not-a-hash' });
    const { token } = await createSession(user.id, 14, {});
    clearRateLimit(`model-test:${user.id}`);
    clearRateLimit(`github-test:${user.id}`);
    return `${SESSION_COOKIE}=${token}`;
  }

  it('enforces admin auth on both endpoints (401 signed out, 403 non-admin)', async () => {
    const viewerCookie = await sessionCookieFor('viewer');
    const memberCookie = await sessionCookieFor('member');

    expect((await postModelTest(new Request('http://x/api/ai/models/test', { method: 'POST' }), {})).status).toBe(401);
    expect((await postGithubTest(new Request('http://x/api/ai/github/test', { method: 'POST' }), {})).status).toBe(401);

    expect(
      (await postModelTest(new Request('http://x/api/ai/models/test', { method: 'POST', headers: { cookie: viewerCookie } }), {})).status,
    ).toBe(403);
    expect(
      (await postGithubTest(new Request('http://x/api/ai/github/test', { method: 'POST', headers: { cookie: memberCookie } }), {})).status,
    ).toBe(403);
  });

  it('merges unsaved draft fields in POST /api/ai/models/test and reads saved Sources in POST /api/ai/github/test', async () => {
    const adminCookie = await sessionCookieFor('admin');
    await saveConfig('ai', { provider: 'bedrock', model: 'anthropic.claude-opus-5-5', region: 'us-east-1' });
    await saveApplicationSources({
      application: 'checkout',
      projects: [
        {
          id: 'p1',
          name: 'checkout-api',
          type: 'backend',
          sources: [{ id: 's1', kind: 'repository', repo: 'acme/checkout', branch: 'main', paths: [], allowPullRequests: false }],
        },
      ],
    });

    // invalid draft -> 400
    const badRes = await postModelTest(
      new Request('http://x/api/ai/models/test', {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ config: { provider: 'bifrost', model: 'anthropic/claude', baseUrl: '' } }),
      }),
      {},
    );
    expect(badRes.status).toBe(400);

    // unsaved Bifrost draft -> 200 with test result
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://gw.example.test/v1/chat/completions') return jsonResponse({ choices: [{ message: { content: 'OK' } }] });
      if (url.endsWith('/user')) return jsonResponse({ login: 'ops-bot' });
      if (url.endsWith('/repos/acme/checkout')) return jsonResponse({ private: true, permissions: { push: false } });
      if (url.endsWith('/repos/acme/checkout/branches/main')) return jsonResponse({ name: 'main' });
      return jsonResponse({}, 404);
    });

    const modelRes = await postModelTest(
      new Request('http://x/api/ai/models/test', {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ config: { provider: 'bifrost', model: 'anthropic/claude', baseUrl: 'https://gw.example.test' } }),
      }),
      {},
    );
    expect(modelRes.status).toBe(200);
    expect(await modelRes.json()).toMatchObject({ ok: true, provider: 'bifrost', model: 'anthropic/claude' });

    mutableEnv.github.token = 'ghp_test';
    const ghRes = await postGithubTest(
      new Request('http://x/api/ai/github/test', { method: 'POST', headers: { cookie: adminCookie } }),
      {},
    );
    expect(ghRes.status).toBe(200);
    expect(await ghRes.json()).toMatchObject({
      ok: true,
      auth: 'token',
      identity: 'ops-bot',
      repositories: [{ repo: 'acme/checkout', branch: 'main', ok: true }],
    });
  });
});
