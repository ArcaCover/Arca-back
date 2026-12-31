import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MeResponse } from '@arca/contracts';
import { loadEnv } from '../../src/config/env.js';
import { compose } from '../../src/compose.js';
import { claimsHarness } from '../fixtures/claims.js';

const id = randomUUID();
/** Every route of insurance claims, each with a valid body, so only who asks decides the answer. */
const firmRoutes = (orgId: string): Array<[string, string, unknown?]> => [
  ['GET', `/orgs/${orgId}/claims`], ['POST', `/orgs/${orgId}/claims`], ['GET', `/orgs/${orgId}/claims/${id}`],
  ['PATCH', `/orgs/${orgId}/claims/${id}`, {}], ['POST', `/orgs/${orgId}/claims/${id}/submit`, { revision: 0 }],
  ['POST', `/orgs/${orgId}/claims/${id}/withdraw`, { revision: 0 }], ['POST', `/orgs/${orgId}/claims/${id}/convert`, {}],
  ['POST', `/orgs/${orgId}/claims/${id}/info`, {}], ['POST', `/orgs/${orgId}/claims/${id}/review-request`, {}],
  ['POST', `/orgs/${orgId}/claims/${id}/documents`, new FormData()], ['DELETE', `/orgs/${orgId}/claims/${id}/documents/${id}`],
  ['POST', `/orgs/${orgId}/claims/${id}/documents/${id}/link`], ['GET', `/orgs/${orgId}/claim-settings`],
  ['PATCH', `/orgs/${orgId}/claim-settings`, { notifyAdmins: true }],
];
const opsRoutes: Array<[string, string, unknown?]> = [
  ['GET', '/admin/claims'], ['GET', '/admin/claims/exposure'], ['GET', '/admin/claims/handlers'], ['GET', `/admin/claims/${id}`],
  ['GET', `/admin/claims/${id}/log`], ['POST', `/admin/claims/${id}/commands`, {}], ['POST', `/admin/claims/${id}/documents`, new FormData()],
  ['POST', `/admin/claims/${id}/documents/${id}/link`],
];
const noticeRoutes: Array<[string, string, unknown?]> = [['GET', '/notifications'], ['POST', '/notifications/read', { ids: [id] }]];

describe('the routes of insurance claims', () => {
  it('are all in these lists', () => {
    const walked = [...firmRoutes(':id'), ...opsRoutes, ...noticeRoutes].map(([method, path]) => `${method} ${path}`);
    const registered = claimsHarness().app.routes.filter(route => route.method !== 'ALL' && /claim|notifications/.test(route.path) && route.path !== '/claims')
      .map(route => `${route.method} ${route.path.replace(/:claimId|:documentId/g, id)}`);
    expect(registered.length).toBeGreaterThan(20);
    expect(walked.sort()).toEqual([...new Set(registered)].sort());
  });
  it('answer 401 without a session', async () => {
    const h = claimsHarness();
    for (const [method, path, body] of [...firmRoutes(id), ...opsRoutes, ...noticeRoutes]) {
      expect((await h.call(method, path, undefined, body)).status, `${method} ${path}`).toBe(401);
    }
  });
  it('close the console to everyone without a role, an owner included', async () => {
    const h = claimsHarness();
    const { owner } = await h.firm();
    for (const [method, path, body] of opsRoutes) {
      expect(await h.call(method, path, owner.token, body), `${method} ${path}`).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    }
  });
  it('/me says claims are on, and the roles only of who has any', async () => {
    const h = claimsHarness();
    const { owner } = await h.firm();
    const lead = await h.staff('lead@arca.example', 'claims_lead', 'claims_handler');
    expect(MeResponse.parse((await h.call('GET', '/me', owner.token)).body)).toMatchObject({ claimsEnabled: true });
    expect((await h.call('GET', '/me', owner.token)).body).not.toHaveProperty('opsRoles');
    expect(MeResponse.parse((await h.call('GET', '/me', lead.token)).body).opsRoles).toEqual(['claims_handler', 'claims_lead']);
  });
});

describe('CLAIMS_ENABLED=false', () => {
  it('answers 501 on every route, says nothing in /me and runs no timer', async () => {
    const composed = await compose(loadEnv({ ARCA_MODE: 'mock', SESSION_TOKEN_SECRET: 's'.repeat(40), CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      CLAIMS_ENABLED: 'false' }));
    expect(composed.sweepClaims).toBeNull();
    const login = await composed.app.request('/__debug/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Arca-Debug': '1' },
      body: JSON.stringify({ email: 'owner@firm.example' }) });
    const { token } = await login.json() as { token: string };
    const headers = { Authorization: `Bearer ${token}` };
    const me = MeResponse.parse(await (await composed.app.request('/me', { headers })).json());
    expect(me).not.toHaveProperty('claimsEnabled');
    expect(me).not.toHaveProperty('opsRoles');
    for (const [method, path] of [...firmRoutes(id), ...opsRoutes, ...noticeRoutes]) {
      const response = await composed.app.request(path, { method, headers });
      expect(response.status, `${method} ${path}`).toBe(501);
      expect(await response.json()).toMatchObject({ error: 'not_configured' });
    }
  });
});
