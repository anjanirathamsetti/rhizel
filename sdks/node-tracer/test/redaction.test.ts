import { describe, expect, it } from 'vitest';
import { rhizel, type TraceRecord } from '../src';
import { scrubSecrets } from '../src/serialization/secrets';

const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1XzEwMDEiLCJyb2xlIjoiYWRtaW4ifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ';

describe('scrubSecrets', () => {
  it('masks credentials, JWTs, known key formats and key=value pairs', () => {
    expect(scrubSecrets(`Bearer ${JWT}`)).toBe('Bearer [REDACTED]');
    expect(scrubSecrets('Basic dXNlcjpwYXNzd29yZA==')).toBe('Basic [REDACTED]');
    expect(scrubSecrets(`token ${JWT} expired`)).toBe('token [REDACTED] expired');
    expect(scrubSecrets(`jwt=${JWT}`)).not.toContain('eyJ');
    expect(scrubSecrets('key sk-ant-api03-abcdefghijklmnop1234 used')).toBe('key [REDACTED] used');
    expect(scrubSecrets('ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('[REDACTED]');
    expect(scrubSecrets('/cb?code=1&access_token=abc123def&x=1')).toBe('/cb?code=1&access_token=[REDACTED]&x=1');
    expect(scrubSecrets('postgres://app:hunter22@db password: hunter22')).toContain('password: [REDACTED]');
    expect(scrubSecrets('{"apiKey":"abcd1234efgh"}')).toBe('{"apiKey":"[REDACTED]"}');
  });

  it('leaves ordinary text alone', () => {
    for (const s of ['hello world', 'GET /api/users/42', 'Order ord_123 placed', 'the key point is speed', 'basically fine']) {
      expect(scrubSecrets(s)).toBe(s);
    }
  });
});

describe('sensitive values never reach a trace', () => {
  it('redacts tokens passed positionally, returned, logged or thrown within one request', async () => {
    const exported: TraceRecord[] = [];
    rhizel.init({ application: 'redaction-test', exporter: (t) => exported.push(t), settleMs: 0, captureConsole: false });

    class AuthService {
      verify(token: string) {
        return { userId: 'u_1001', token };
      }
      forward(header: string) {
        rhizel.log(`forwarding ${header}`);
        return header;
      }
      reject(raw: string) {
        throw new Error(`invalid credentials: ${raw}`);
      }
    }
    rhizel.instrumentClass(AuthService);
    const auth = new AuthService();

    await rhizel
      .trace('POST /login', async () => {
        auth.verify(JWT);
        auth.forward(`Bearer ${JWT}`);
        auth.reject(`Bearer ${JWT}`);
      })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 20));

    const text = JSON.stringify(exported);
    expect(text).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    const spans = exported[0].spans;
    const verify = spans.find((s) => s.name === 'AuthService.verify')!;
    expect(verify.args).toEqual(['[REDACTED]']); // parameter named `token`
    expect(verify.result).toEqual({ userId: 'u_1001', token: '[REDACTED]' }); // key-based
    const forward = spans.find((s) => s.name === 'AuthService.forward')!;
    expect(forward.args).toEqual(['Bearer [REDACTED]']); // value-based, parameter isn't secret-named
    expect(forward.logs?.[0].message).toBe('forwarding Bearer [REDACTED]');
    const reject = spans.find((s) => s.name === 'AuthService.reject')!;
    expect(reject.error?.message).toBe('invalid credentials: Bearer [REDACTED]');
  });

  it('can be turned off for value-based scrubbing only', async () => {
    const exported: TraceRecord[] = [];
    rhizel.init({ application: 'redaction-off', exporter: (t) => exported.push(t), settleMs: 0, redactValues: false });
    const echo = rhizel.wrap((header: string) => header, 'Echo.run');
    await rhizel.trace('job', async () => echo(`Bearer ${JWT}`));
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.stringify(exported)).toContain('Bearer eyJ');
    rhizel.init({ redactValues: true });
  });
});
