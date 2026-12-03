import 'server-only';
import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { env } from '../env';
import type { AwsCredentials } from './aws-sigv4';
import { errorText, outbound } from './outbound';

/**
 * Minimal credential chains for AWS and Google Cloud, so connection tests can authenticate the way
 * the official SDKs would – without adding them as dependencies. Each resolver says where the
 * credentials came from (never what they are) or throws a message saying what to set.
 */

export class CredentialError extends Error {}

export interface Resolved<T> {
  value: T;
  /** e.g. "environment variables", "profile default", "EC2 instance role" */
  source: string;
}

/* ----------------------------------- AWS ---------------------------------- */

/** Static keys for one profile in an AWS shared credentials (INI) file. */
export function parseAwsProfile(ini: string, profile: string): AwsCredentials | undefined {
  let section = '';
  const values: Record<string, string> = {};
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const head = /^\[\s*(?:profile\s+)?([^\]]+?)\s*\]$/.exec(line);
    if (head) {
      section = head[1];
      continue;
    }
    if (section !== profile) continue;
    const i = line.indexOf('=');
    if (i > 0) values[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  if (!values.aws_access_key_id || !values.aws_secret_access_key) return undefined;
  return {
    accessKeyId: values.aws_access_key_id,
    secretAccessKey: values.aws_secret_access_key,
    sessionToken: values.aws_session_token || undefined,
  };
}

function fromAwsJson(j: unknown): AwsCredentials | undefined {
  const o = j as Record<string, string> | undefined;
  if (!o?.AccessKeyId || !o.SecretAccessKey) return undefined;
  return { accessKeyId: o.AccessKeyId, secretAccessKey: o.SecretAccessKey, sessionToken: o.Token || o.SessionToken || undefined };
}

const xmlTag = (xml: string, tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];

/** Same order as the AWS SDK's default chain: env → web identity → profile → container → instance role. */
export async function resolveAwsCredentials(region: string): Promise<Resolved<AwsCredentials>> {
  const a = env.ai.aws;

  if (a.accessKeyId && a.secretAccessKey)
    return {
      value: { accessKeyId: a.accessKeyId, secretAccessKey: a.secretAccessKey, sessionToken: a.sessionToken },
      source: 'environment variables',
    };

  if (a.webIdentityTokenFile && a.roleArn) {
    const token = (await readFile(a.webIdentityTokenFile, 'utf8').catch(() => '')).trim();
    if (!token) throw new CredentialError('AWS_WEB_IDENTITY_TOKEN_FILE could not be read');
    const qs = new URLSearchParams({
      Action: 'AssumeRoleWithWebIdentity',
      Version: '2011-06-15',
      RoleArn: a.roleArn,
      RoleSessionName: a.roleSessionName,
      WebIdentityToken: token,
    });
    const r = await outbound(`https://sts.${region}.amazonaws.com/?${qs}`, { headers: { accept: 'application/xml' } });
    if (!r.ok) throw new CredentialError(`Assuming ${a.roleArn} failed: ${errorText(r)}`);
    const accessKeyId = xmlTag(r.text, 'AccessKeyId');
    const secretAccessKey = xmlTag(r.text, 'SecretAccessKey');
    if (!accessKeyId || !secretAccessKey) throw new CredentialError('STS returned no credentials');
    return { value: { accessKeyId, secretAccessKey, sessionToken: xmlTag(r.text, 'SessionToken') }, source: 'web identity role' };
  }

  const profile = a.profile ?? 'default';
  const ini = await readFile(a.sharedCredentialsFile, 'utf8').catch(() => undefined);
  if (ini) {
    const keys = parseAwsProfile(ini, profile);
    if (keys) return { value: keys, source: `profile ${profile}` };
  }
  if (a.profile)
    throw new CredentialError(
      `Profile ${a.profile} has no access keys in ${a.sharedCredentialsFile}. SSO and role profiles aren't supported by the test; ` +
        'export short-lived keys (e.g. `aws configure export-credentials`) or run on an IAM role.',
    );

  if (a.containerCredentialsRelativeUri || a.containerCredentialsFullUri) {
    const url = a.containerCredentialsFullUri ?? `http://169.254.170.2${a.containerCredentialsRelativeUri}`;
    const r = await outbound(url, { headers: a.containerAuthorizationToken ? { authorization: a.containerAuthorizationToken } : {} }, 2000);
    const keys = r.ok ? fromAwsJson(r.json) : undefined;
    if (!keys) throw new CredentialError(`Container credentials endpoint failed: ${errorText(r)}`);
    return { value: keys, source: 'container role' };
  }

  // EC2 instance metadata (IMDSv2); a short timeout so non-EC2 hosts fail fast
  try {
    const base = 'http://169.254.169.254/latest';
    const t = await outbound(`${base}/api/token`, { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '300' } }, 1000);
    if (t.ok) {
      const h = { 'x-aws-ec2-metadata-token': t.text };
      const role = await outbound(`${base}/meta-data/iam/security-credentials/`, { headers: h }, 1000);
      const name = role.ok ? role.text.split('\n')[0]?.trim() : '';
      if (name) {
        const c = await outbound(`${base}/meta-data/iam/security-credentials/${encodeURIComponent(name)}`, { headers: h }, 1000);
        const keys = c.ok ? fromAwsJson(c.json) : undefined;
        if (keys) return { value: keys, source: `EC2 instance role ${name}` };
      }
    }
  } catch {
    // not on EC2
  }

  throw new CredentialError(
    'No AWS credentials found. Attach an IAM role to the server, or set AWS_PROFILE or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.',
  );
}

/* ------------------------------- Google Cloud ------------------------------ */

const CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** A signed RS256 JWT (used for Google service accounts and GitHub Apps). */
export function signJwt(payload: Record<string, unknown>, privateKeyPem: string): string {
  const body = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}`;
  const sig = createSign('RSA-SHA256').update(body).sign(privateKeyPem);
  return `${body}.${b64url(sig)}`;
}

export interface GoogleToken {
  accessToken: string;
  /** from the key file or the metadata server, when known */
  project?: string;
}

/** Application Default Credentials: key file → gcloud user login → metadata server. */
export async function resolveGoogleToken(): Promise<Resolved<GoogleToken>> {
  const g = env.ai.gcp;
  const file = g.credentialsFile ?? g.defaultCredentialsFile;
  const raw = await readFile(file, 'utf8').catch(() => undefined);
  if (g.credentialsFile && raw === undefined)
    throw new CredentialError('GOOGLE_APPLICATION_CREDENTIALS points at a file that could not be read');

  if (raw !== undefined) {
    let cred: Record<string, string>;
    try {
      cred = JSON.parse(raw);
    } catch {
      throw new CredentialError(
        `${g.credentialsFile ? 'GOOGLE_APPLICATION_CREDENTIALS' : 'The gcloud credentials file'} is not valid JSON`,
      );
    }
    if (cred.type === 'service_account') {
      const tokenUri = cred.token_uri || 'https://oauth2.googleapis.com/token';
      const now = Math.floor(Date.now() / 1000);
      let assertion: string;
      try {
        assertion = signJwt({ iss: cred.client_email, scope: CLOUD_SCOPE, aud: tokenUri, iat: now, exp: now + 600 }, cred.private_key);
      } catch {
        throw new CredentialError('The service account key could not be used to sign (is private_key intact?)');
      }
      const r = await outbound(tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      });
      const token = (r.json as { access_token?: string } | undefined)?.access_token;
      if (!r.ok || !token) throw new CredentialError(`Google rejected the service account: ${errorText(r)}`);
      return { value: { accessToken: token, project: cred.project_id }, source: `service account ${cred.client_email}` };
    }
    if (cred.type === 'authorized_user') {
      const r = await outbound('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: cred.client_id,
          client_secret: cred.client_secret,
          refresh_token: cred.refresh_token,
        }).toString(),
      });
      const token = (r.json as { access_token?: string } | undefined)?.access_token;
      if (!r.ok || !token) throw new CredentialError(`Google rejected the gcloud login: ${errorText(r)}`);
      return { value: { accessToken: token, project: cred.quota_project_id }, source: 'gcloud application-default login' };
    }
    throw new CredentialError(
      `Credentials of type "${cred.type}" aren't supported by the test; use a service account key or the server's attached service account.`,
    );
  }

  // attached service account (GCE, GKE, Cloud Run)
  try {
    const base = 'http://metadata.google.internal/computeMetadata/v1';
    const h = { 'metadata-flavor': 'Google' };
    const t = await outbound(`${base}/instance/service-accounts/default/token`, { headers: h }, 1500);
    const token = (t.json as { access_token?: string } | undefined)?.access_token;
    if (t.ok && token) {
      const p = await outbound(`${base}/project/project-id`, { headers: h }, 1500).catch(() => undefined);
      return { value: { accessToken: token, project: p?.ok ? p.text.trim() : undefined }, source: 'attached service account' };
    }
  } catch {
    // not on Google Cloud
  }

  throw new CredentialError(
    'No Google credentials found. Attach a service account to the server, or set GOOGLE_APPLICATION_CREDENTIALS to a key file.',
  );
}
