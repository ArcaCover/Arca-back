import { describe, expect, it } from 'vitest';
import { InsuredClaimList, InsuredClaimView, MeResponse, PolicyView } from '@arca/contracts';
import { InMemoryAssessmentRepository } from '../../src/assessment/repository.js';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { SimulatedClaims } from '../../src/claims/debug.js';
import { seedClaimsFirm } from '../../src/debug/claims-firm.js';
import { MockAppAuth } from '../../src/webapp/auth.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';
import { mockApi } from '../fixtures/claims-mock.js';

describe('the demo of insurance claims (DN-15 §10)', () => {
  it('gives mock\'s firm a policy it can report against, and ARCA a person for each role', async () => {
    const { call, login, seed } = await mockApi();
    const demo = await seed();
    const orgId = demo.organization.id;
    const owner = await login('owner');
    expect(PolicyView.array().parse((await call('GET', `/orgs/${orgId}/policies`, owner)).body)).toHaveLength(1);
    expect(InsuredClaimList.parse((await call('GET', `/orgs/${orgId}/claims`, owner)).body)).toEqual({ claims: [], canOpen: true });
    expect(InsuredClaimView.parse((await call('POST', `/orgs/${orgId}/claims`, owner)).body)).toMatchObject({ access: 'full', label: 'Draft', caseNumber: null });
    for (const { email, role } of demo.users.filter(user => user.email.startsWith('handler@') || user.role === 'underwriter')) {
      expect(MeResponse.parse((await call('GET', '/me', await login(email.split('@')[0]!))).body)).toMatchObject({ claimsEnabled: true, opsRoles: [role] });
    }
  });

  it('seeds as before with claims off: no policy, and nobody of the claims team', async () => {
    const { call, login, seed } = await mockApi({ CLAIMS_ENABLED: 'false' });
    const demo = await seed();
    expect(demo.users).toHaveLength(5);
    expect((await call('GET', `/orgs/${demo.organization.id}/policies`, await login('owner'))).body).toEqual([]);
  });

  it('forgets the drafts of the day on a reset', async () => {
    const { call, login, seed } = await mockApi();
    const open = async () => {
      const { organization } = await seed(), owner = await login('owner');
      const answers = [];
      for (let n = 0; n <= CLAIMS_CONFIG.draftsPerDay; n++) answers.push((await call('POST', `/orgs/${organization.id}/claims`, owner)).status);
      return answers;
    };
    const day = [...Array<number>(CLAIMS_CONFIG.draftsPerDay).fill(201), 429];
    expect(await open()).toEqual(day);
    expect((await call('POST', '/__debug/reset')).status).toBe(200);
    expect(await open()).toEqual(day);
  });

  it('builds live-debug a firm in memory, the same one again after a reset', async () => {
    const auth = new MockAppAuth('s'.repeat(40)), repository = new InMemoryWebappRepository(DEFAULT_PLANS);
    const claims = new SimulatedClaims({ audit: repository, apiOrigin: 'http://localhost:8080' }), policies = new InMemoryAssessmentRepository();
    const build = () => seedClaimsFirm({ auth, repository, claims, policies });
    await build();
    const [first] = await repository.listOrganizations();
    repository.clear();
    claims.clear();
    await build();
    const [org, ...rest] = await repository.listOrganizations();
    expect(rest).toEqual([]);
    expect(org!.id).toBe(first!.id);
    expect(await policies.issuedPolicies(org!.id)).toHaveLength(1);
    const lead = (await auth.issue('lead@demo.arca.example')).user;
    expect(await claims.repository.opsRoles(lead.userId)).toEqual(['claims_lead']);
  });
});
