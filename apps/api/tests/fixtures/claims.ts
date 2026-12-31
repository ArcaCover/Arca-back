import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { FnolSubmission, OpsRole, Role } from '@arca/contracts';
import { InMemoryAssessmentRepository, type AssessmentRepository, type PolicyRecord } from '../../src/assessment/repository.js';
import { InMemoryClaimsRepository } from '../../src/claims/in-memory.js';
import { MemoryDocumentStore } from '../../src/claims/document-store.js';
import type { ClaimsRepository, DocumentStore } from '../../src/claims/types.js';
import { InMemoryRepository } from '../../src/repositories/in-memory.js';
import { MockAppAuth, type AppUser } from '../../src/webapp/auth.js';
import { MockBillingProvider } from '../../src/webapp/billing.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { MemoryMailer } from '../../src/webapp/mailer.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';
import { webappRoutes } from '../../src/webapp/routes.js';
import { composeWebapp } from '../../src/webapp/services.js';
import type { WebappRepository } from '../../src/webapp/types.js';

export const APP_ORIGIN = 'https://app.arca.example';
const SECRET = 'claims-tests-secret-0123456789abcdef';
/** Friday, 15 January 2027, 10:00 in New York. */
export const NOW = Date.parse('2027-01-15T15:00:00.000Z');

export type Person = { user: AppUser; token: string };
export type Firm = { orgId: string } & Record<Role, Person>;

/** An issued policy, in force through 2026-12-03 to 2027-12-03 unless told otherwise. */
export function issuedPolicy(orgId: string, change: Partial<PolicyRecord> = {}): PolicyRecord {
  return { id: randomUUID(), policy_number: 'ARCA-FL-2026-000001', assessment_id: randomUUID(), scan_id: 'sc_policy', org_id: orgId,
    limit_amount: 250_000, annual_premium: 2_400, payment_option: 'annual', total_amount: 2_400, installment_count: 1, installment_amount: 2_400,
    first_installment_amount: 2_400, status: 'issued', config_version: '1.3.0', bank_version: '4.0', number_state: 'FL', policy_term_days: 365,
    checkout_session_id: null, checkout_url: null, checkout_expires_at: null, paid_session_id: null, subscription_id: null,
    issued_at: '2026-12-03T15:00:00.000Z', effective_from: '2026-12-03', effective_to: '2027-12-03', created_at: '2026-12-03T15:00:00.000Z',
    updated_at: '2026-12-03T15:00:00.000Z', ...change };
}
/** A complete report, of a client's written demand; `change` replaces whole fields. A demand still needs its document uploaded. */
export function fullReport(change: Partial<FnolSubmission> = {}): FnolSubmission {
  return { awarenessDate: '2027-01-10', demand: { exists: true, kind: 'demand_letter', receivedDate: '2027-01-10' }, incidentCategory: 'work_product_harm',
    shortDescription: 'The research assistant cited two cases that do not exist.', aiSystems: [{ vendor: 'Acme', tool: 'Research Assistant', version: null }],
    contact: { name: 'Dana Reyes', email: 'dana@firm.example', phone: '+1 305 555 0100' }, deadlines: [], ...change };
}

type Options = { retentionDays?: number | null };
/** Where a harness keeps what it writes. `insure` gives an organization a policy in force; `files` stands in for the memory of the process. */
export type HarnessStores<W extends WebappRepository, C extends ClaimsRepository> = { webapp: W; repository: C; assessments: AssessmentRepository;
  insure: (orgId: string) => Promise<void>; files?: DocumentStore };

/** The whole webapp in memory with insurance claims on, a clock the test moves, and the same routes production serves. */
export function claimsHarness(options: Options = {}) {
  const webapp = new InMemoryWebappRepository(DEFAULT_PLANS);
  const policies: PolicyRecord[] = [];
  const assessments = new InMemoryAssessmentRepository();
  assessments.issuedPolicies = async orgId => structuredClone(policies.filter(policy => policy.org_id === orgId && policy.status === 'issued'));
  return { ...claimsHarnessOver({ webapp, repository: new InMemoryClaimsRepository(webapp), assessments,
    insure: async orgId => { policies.push(issuedPolicy(orgId)); } }, options), policies };
}
/** The same over other stores, which are all that changes. */
export function claimsHarnessOver<W extends WebappRepository, C extends ClaimsRepository>({ webapp, repository, assessments, insure, files }: HarnessStores<W, C>,
  options: Options = {}) {
  let now = NOW;
  const clock = () => now;
  const documents = new MemoryDocumentStore({ linkBaseUrl: `${APP_ORIGIN}/files`, clock });
  const mailer = new MemoryMailer();
  const services = composeWebapp({ repository: webapp, scans: new InMemoryRepository(), assessments, billing: new MockBillingProvider(APP_ORIGIN),
    sessionSecret: SECRET, appBaseUrl: APP_ORIGIN, now: clock,
    claims: { repository, documents: files ?? documents, mailer, emailFrom: 'ARCA <no-reply@arca.example>', retentionDays: options.retentionDays ?? null } });
  const auth = new MockAppAuth(SECRET);
  const app: Hono = webappRoutes({ auth, services });

  async function person(email: string): Promise<Person> {
    const { token, user } = await auth.issue(email);
    await webapp.upsertProfile({ user_id: user.userId, email: user.email, full_name: null, last_org_id: null, created_at: new Date(now).toISOString() });
    return { user, token };
  }
  /** An organization with one person of each role (`owner@<name>.example`…) and, unless told otherwise, a policy in force. */
  async function firm(name = 'firm', withPolicy = true): Promise<Firm> {
    const orgId = randomUUID(), at = new Date(now).toISOString();
    const [owner, admin, member, viewer] = await Promise.all((['owner', 'admin', 'member', 'viewer'] as const).map(role => person(`${role}@${name}.example`)));
    await webapp.createOrganization({ id: orgId, name: 'Smith & Co', domain: `${name}.example`, billing_status: 'pending_payment', deleted_at: null,
      created_by: owner!.user.userId, created_at: at },
    { org_id: orgId, user_id: owner!.user.userId, role: 'owner', invited_by: null, created_at: at }, null);
    for (const [role, who] of [['admin', admin!], ['member', member!], ['viewer', viewer!]] as const) {
      await webapp.addMember({ org_id: orgId, user_id: who.user.userId, role, invited_by: owner!.user.userId, created_at: at });
    }
    if (withPolicy) await insure(orgId);
    return { orgId, owner: owner!, admin: admin!, member: member!, viewer: viewer! };
  }
  /** Someone at ARCA with these roles. */
  async function staff(email: string, ...roles: OpsRole[]): Promise<Person> {
    const who = await person(email);
    for (const role of roles) {
      await repository.grantOpsRole(who.user.userId, role, null, { actor: { actor_kind: 'system', actor_user_id: null }, at: new Date(now).toISOString() });
    }
    return who;
  }
  async function call(method: string, path: string, token?: string, body?: unknown) {
    const response = await app.request(path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined || body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  /** Puts the row of a document straight into the store, for tests that are not about files. */
  async function attach(claimId: string, by: Person, change: { purpose?: 'demand' | 'info'; itemId?: string | null; name?: string } = {}) {
    const id = randomUUID(), object_path = `${claimId}/${id}`;
    await documents.put(object_path, new TextEncoder().encode('%PDF-1.7 test'), 'application/pdf');
    return repository.addDocument({ id, claim_id: claimId, purpose: change.purpose ?? 'demand', item_id: change.itemId ?? null, name: change.name ?? 'demand.pdf',
      content_type: 'application/pdf', size_bytes: 13, object_path, uploaded_at: new Date(now).toISOString(), uploaded_by: by.user.userId,
      uploaded_by_type: 'insured', purged_at: null }, 10);
  }
  return { app, services, claims: services.claims!, webapp, repository, documents, mailer, person, firm, staff, call, attach,
    clock, at: () => new Date(now).toISOString(), setNow: (instant: number | string) => { now = typeof instant === 'number' ? instant : Date.parse(instant); },
    advance: (ms: number) => { now += ms; } };
}
export type ClaimsHarness = ReturnType<typeof claimsHarness>;
