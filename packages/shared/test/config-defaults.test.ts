import { describe, expect, it } from 'vitest';
import { mergeConfig } from '../src/config-defaults';

describe('mergeConfig sources', () => {
  it('moves sources stored directly on an application into one backend project', () => {
    const repo = { id: 'r1', kind: 'repository', repo: 'acme/storefront', branch: 'main', paths: [], allowPullRequests: false };
    const cfg = mergeConfig('sources', { applications: [{ application: 'orders-api', sources: [repo] }] });
    expect(cfg.applications).toEqual([
      { application: 'orders-api', projects: [{ id: 'orders-api-main', name: 'orders-api', type: 'backend', sources: [repo] }] },
    ]);
  });

  it('keeps entries already in the project shape and drops malformed ones', () => {
    const project = { id: 'p1', name: 'web', type: 'frontend', sources: [] };
    const cfg = mergeConfig('sources', { applications: [{ application: 'shop', projects: [project] }, null, { nope: 1 }] });
    expect(cfg.applications).toEqual([{ application: 'shop', projects: [project] }]);
  });

  it('treats an old entry without sources as not set up', () => {
    expect(mergeConfig('sources', { applications: [{ application: 'x', sources: [] }] }).applications).toEqual([
      { application: 'x', projects: [] },
    ]);
  });
});
