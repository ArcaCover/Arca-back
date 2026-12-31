import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ClaimSettings, EMPTY_FNOL, InsuredClaimList, InsuredClaimView } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch } from '../../src/claims/lifecycle.js';
import type { ClaimChange } from '../../src/claims/types.js';
import { claimsHarness, fullReport, issuedPolicy, type ClaimsHarness, type Firm, type Person } from '../fixtures/claims.js';

const noDemand = { exists: false, kind: null, receivedDate: null } as const;
const report = fullReport({ incidentCategory: 'fix_needed', demand: noDemand });
type Role = 'owner' | 'admin' | 'member' | 'viewer';
const ROLES: Role[] = ['owner', 'admin', 'member', 'viewer'];

/** Every route of the firm's service with a body its schema takes, so who asks is all that decides. The documents' are tested with them. */
const routes = (orgId: string, claimId: string): Array<[string, string, unknown?]> => [
  ['GET', `/orgs/${orgId}/claims`], ['POST', `/orgs/${orgId}/claims`], ['GET', `/orgs/${orgId}/claims/${claimId}`],
  ['PATCH', `/orgs/${orgId}/claims/${claimId}`, { revision: 1, report }], ['POST', `/orgs/${orgId}/claims/${claimId}/submit`, { revision: 1 }],
  ['POST', `/orgs/${orgId}/claims/${claimId}/withdraw`, { revision: 1 }],
  ['POST', `/orgs/${orgId}/claims/${claimId}/convert`, { revision: 1, demand: { kind: 'lawsuit', receivedDate: '2027-01-10' }, deadlines: [] }],
  ['POST', `/orgs/${orgId}/claims/${claimId}/info`, { revision: 1, requestId: randomUUID(), answers: [] }],
  ['POST', `/orgs/${orgId}/claims/${claimId}/review-request`, { revision: 1, reason: 'New evidence' }],
  ['GET', `/orgs/${orgId}/claim-settings`], ['PATCH', `/orgs/${orgId}/claim-settings`, { notifyAdmins: true }],
];
const claimsOf = (firm: Firm) => `/orgs/${firm.orgId}/claims`;
async function draft(h: ClaimsHarness, firm: Firm, content = report) {
  const { body } = await h.call('POST', claimsOf(firm), firm.owner.token);
  return (await h.call('PATCH', `${claimsOf(firm)}/${body.id}`, firm.owner.token, { revision: 1, report: content })).body;
}
async function sent(h: ClaimsHarness, firm: Firm, content = report) {
  const { id, revision } = await draft(h, firm, content);
  return (await h.call('POST', `${claimsOf(firm)}/${id}/submit`, firm.owner.token, { revision })).body;
}
async function ops(h: ClaimsHarness, claimId: string, by: Person, change: Partial<ClaimChange>) {
  const claim = (await h.repository.get(claimId))!;
  return h.repository.apply({ claimId, revision: claim.revision, at: h.at(), actor: { type: 'operations', userId: by.user.userId }, ...change,
    ...(change.moves ? { patch: movePatch(claim, change.moves.map(move => move.to), h.clock(), change.patch) } : {}) });
}
const moves = (to: NonNullable<ClaimChange['moves']>[number]['to'], note: string | null = null) => [{ to, by: 'actor' as const, note }];

describe('who may do what on the firm\'s routes', () => {
  it('an outsider, a member of another firm included, gets 404 on every one', async () => {
    const h = claimsHarness();
    const [firm, other] = [await h.firm('firm'), await h.firm('other')];
    const { id } = await draft(h, firm);
    for (const [method, path, body] of routes(firm.orgId, id)) {
      expect(await h.call(method, path, other.owner.token, body), `${method} ${path}`).toMatchObject({ status: 404, body: { error: 'not_found' } });
    }
    // Through their own organization, the id of a claim that is not theirs names nothing.
    for (const [method, path, body] of routes(other.orgId, id).filter(([, path]) => path.includes(id))) {
      expect(await h.call(method, path, other.owner.token, body), `${method} ${path}`).toMatchObject({ status: 404, body: { error: 'not_found' } });
    }
    expect(await h.repository.get(id)).toMatchObject({ state: 'draft', revision: 2 });
  });
  it('an id that is no uuid is a 404, and one in capitals is the same claim', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const { id } = await draft(h, firm);
    expect((await h.call('GET', `${claimsOf(firm)}/not-an-id`, firm.owner.token)).status).toBe(404);
    expect((await h.call('GET', `${claimsOf(firm)}/${id.toUpperCase()}`, firm.owner.token)).body).toMatchObject({ id });
  });
  it('a member only answers what is asked, and a viewer only reads: 403 on the rest, whatever the claim', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const { id } = await draft(h, firm);
    const refused = async (role: Role, claimId: string) => {
      const out: string[] = [];
      for (const [method, path, body] of routes(firm.orgId, claimId)) {
        if ((await h.call(method, path, firm[role].token, body)).status === 403) out.push(`${method} ${path.split('/').slice(3).join('/').replace(claimId, ':id')}`);
      }
      return out;
    };
    const member = ['POST claims', 'PATCH claims/:id', 'POST claims/:id/submit', 'POST claims/:id/withdraw', 'POST claims/:id/convert',
      'POST claims/:id/review-request', 'GET claim-settings', 'PATCH claim-settings'];
    for (const claimId of [id, randomUUID()]) {
      expect(await refused('member', claimId)).toEqual(member);
      expect((await refused('viewer', claimId)).sort()).toEqual([...member, 'POST claims/:id/info'].sort());
    }
    expect(await h.repository.get(id)).toMatchObject({ state: 'draft', revision: 2 });
    expect(await refused('admin', id)).toEqual([]);
  });
  it('a report never sent exists only for owner and admin, and stays so once withdrawn', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const { id, revision } = await draft(h, firm);
    const seenBy = async () => Object.fromEntries(await Promise.all(ROLES.map(async role => [role,
      [(await h.call('GET', `${claimsOf(firm)}/${id}`, firm[role].token)).status, (await h.call('GET', claimsOf(firm), firm[role].token)).body.claims.length]])));
    const expected = { owner: [200, 1], admin: [200, 1], member: [404, 0], viewer: [404, 0] };
    expect(await seenBy()).toEqual(expected);
    expect((await h.call('POST', `${claimsOf(firm)}/${id}/info`, firm.member.token, { revision, requestId: randomUUID(), answers: [] })).status).toBe(404);
    expect((await h.call('POST', `${claimsOf(firm)}/${id}/withdraw`, firm.admin.token, { revision })).body).toMatchObject({ label: 'Withdrawn', caseNumber: null });
    expect(await seenBy()).toEqual(expected);
  });
  it('a firm that pays for nothing any more still reports, once it ever had a policy', async () => {
    const h = claimsHarness();
    const firm = await h.firm('firm', false);
    expect(await h.call('POST', claimsOf(firm), firm.owner.token)).toMatchObject({ status: 409, body: { error: 'claim_no_policy' } });
    expect(await h.repository.listByOrg(firm.orgId)).toEqual([]);
    h.policies.push(issuedPolicy(firm.orgId, { effective_from: '2025-01-10', effective_to: '2026-01-10' }));
    expect(await sent(h, firm)).toMatchObject({ label: 'Under review' });
  });
  it('policies that cannot be read answer 503 and are never "no policy"', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const { id, revision } = await draft(h, firm);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.claims.deps.policies.issuedPolicies = async () => { throw new Error('the database is away'); };
    try {
      for (const [method, path, body] of [['GET', claimsOf(firm)], ['POST', claimsOf(firm)], ['POST', `${claimsOf(firm)}/${id}/submit`, { revision }]] as const) {
        const answer = await h.call(method, path, firm.owner.token, body);
        expect(answer.status, `${method} ${path}`).toBe(503);
        expect(JSON.stringify(answer.body)).not.toMatch(/claim_no_policy|database/);
      }
      // Who could not open a claim anyway is not held up by it.
      expect((await h.call('GET', claimsOf(firm), firm.viewer.token)).status).toBe(200);
    } finally { log.mockRestore(); }
    expect(await h.repository.listByOrg(firm.orgId)).toMatchObject([{ claim: { id, state: 'draft' } }]);
  });
  it('settings: off until someone with org.update turns them on, and then the admins are told', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const path = `/orgs/${firm.orgId}/claim-settings`;
    expect(ClaimSettings.parse((await h.call('GET', path, firm.owner.token)).body)).toEqual({ notifyAdmins: false });
    await sent(h, firm);
    expect((await h.repository.notices(firm.admin.user.userId, 10)).unread).toBe(0);
    expect((await h.call('PATCH', path, firm.admin.token, { notifyAdmins: true })).body).toEqual({ notifyAdmins: true });
    expect((await h.call('GET', path, firm.owner.token)).body).toEqual({ notifyAdmins: true });
    await sent(h, firm);
    expect((await h.repository.notices(firm.admin.user.userId, 10)).unread).toBe(1);
  });
});

describe('text the database cannot keep', () => {
  it('loses its NUL and any half of an emoji before it is read, and nothing else', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const dirty = { ...report, shortDescription: '\u0000It cited\ud83d two\u0001 cases \ud83d\ude00\udc00.',
      aiSystems: [{ vendor: 'Ac\u0000me', tool: 'Research Assistant', version: null }] };
    expect(await draft(h, firm, dirty)).toMatchObject({ report: { shortDescription: 'It cited two\u0001 cases \ud83d\ude00.', aiSystems: [{ vendor: 'Acme' }] } });
  });
  it('is no text at all when nothing else is left: a 400, never an empty one stored', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    expect(await h.call('PATCH', `/orgs/${firm.orgId}`, firm.owner.token, { name: '\u0000\ud83d' })).toMatchObject({ status: 400 });
    expect(await h.call('PATCH', `/orgs/${firm.orgId}`, firm.owner.token, { name: 'Smith\u0000 & Co' })).toMatchObject({ status: 200, body: { name: 'Smith & Co' } });
  });
});

describe('how much one firm opens and sends in a day', () => {
  const DAY = 24 * 3_600_000;
  const post = async (h: ClaimsHarness, path: string, by: Person, body?: unknown) => {
    const response = await h.app.request(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${by.token}`, 'Content-Type': 'application/json' } });
    return { status: response.status, error: (await response.json() as { error?: string }).error, retryAfter: response.headers.get('Retry-After') };
  };
  const limited = (seconds: number) => ({ status: 429, error: 'rate_limited', retryAfter: String(seconds) });

  it('drafts stop at the limit, whoever of the firm opens them, until a day has gone by', async () => {
    const h = claimsHarness();
    const [firm, other] = [await h.firm(), await h.firm('other')];
    for (let n = 0; n < CLAIMS_CONFIG.draftsPerDay; n++) {
      expect((await post(h, claimsOf(firm), n % 2 ? firm.owner : firm.admin)).status).toBe(201);
    }
    h.advance(3_600_000);
    expect(await post(h, claimsOf(firm), firm.owner)).toEqual(limited(23 * 3600));
    expect(await h.repository.listByOrg(firm.orgId)).toHaveLength(CLAIMS_CONFIG.draftsPerDay);
    // Who may not open one learns nothing of it, and another firm keeps its own count.
    expect((await post(h, claimsOf(firm), firm.member)).status).toBe(403);
    expect((await post(h, claimsOf(other), other.owner)).status).toBe(201);
    h.advance(DAY);
    expect((await post(h, claimsOf(firm), firm.owner)).status).toBe(201);
  });
  it('reports stop at the limit, with nothing sent to the address they name; one with something missing does not count', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const late = await draft(h, firm);
    const submit = (claim: { id: string; revision: number }) => post(h, `${claimsOf(firm)}/${claim.id}/submit`, firm.owner, { revision: claim.revision });
    const incomplete = await draft(h, firm, { ...report, shortDescription: '' });
    for (let n = 0; n < 3; n++) expect((await submit(incomplete)).status).toBe(422);
    // Two days of drafts, sent within one.
    const drafts = [];
    for (let n = 0; n < CLAIMS_CONFIG.reportsPerDay; n++) {
      if (n === 20) h.advance(DAY);
      drafts.push(await draft(h, firm));
    }
    for (const claim of drafts) expect((await submit(claim)).status).toBe(200);
    await vi.waitFor(async () => expect(h.mailer.sent.length).toBeGreaterThanOrEqual(CLAIMS_CONFIG.reportsPerDay));
    const told = (await h.repository.notices(firm.owner.user.userId, 100)).unread;
    expect(await submit(late)).toEqual(limited(24 * 3600));
    expect(await h.repository.get(late.id)).toMatchObject({ state: 'draft', case_number: null });
    expect((await h.repository.notices(firm.owner.user.userId, 100)).unread).toBe(told);
    h.claims.firm.clearLimits();
    expect((await submit(late)).status).toBe(200);
  });
});

describe('what each role reads', () => {
  it('owner and admin all of it, a member what is asked and only their own files, a viewer the status', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const lead = await h.staff('lead@arca.example', 'claims_lead');
    const { id } = await sent(h, firm);
    const [question, file] = [randomUUID(), randomUUID()];
    await ops(h, id, lead, { moves: moves('info_requested'), openRequest: { id: randomUUID(), due_date: '2027-01-29', items: [
      { id: question, kind: 'answer', prompt: 'When was it filed?' }, { id: file, kind: 'document', prompt: 'The vendor invoice' }] } });
    await h.attach(id, firm.owner, { purpose: 'info', itemId: file, name: 'smith-v-jones.pdf' });
    await h.attach(id, firm.member, { purpose: 'info', itemId: file, name: 'invoice.pdf' });

    const views = Object.fromEntries(await Promise.all(ROLES.map(async role =>
      [role, InsuredClaimView.parse((await h.call('GET', `${claimsOf(firm)}/${id}`, firm[role].token)).body)])));
    expect(views.owner).toMatchObject({ access: 'full', label: 'Action needed', actions: ['answer_info', 'withdraw'], report: { contact: report.contact } });
    expect(views.admin).toEqual(views.owner);
    expect(views.member).toMatchObject({ access: 'contributor', actions: ['answer_info'], infoRequest: { dueDate: '2027-01-29', items: [
      { prompt: 'When was it filed?', hasDocument: false, ownDocuments: [] }, { hasDocument: true, ownDocuments: [{ name: 'invoice.pdf' }] }] } });
    expect(JSON.stringify(views.member)).not.toMatch(/smith-v-jones|cited two cases|Dana|Acme|ARCA-FL/);
    expect(Object.keys(views.viewer!).sort()).toEqual(['access', 'caseNumber', 'createdAt', 'id', 'label', 'reportedAt']);

    const due = async (role: Role) => InsuredClaimList.parse((await h.call('GET', claimsOf(firm), firm[role].token)).body);
    expect(await due('member')).toMatchObject({ canOpen: false, claims: [{ infoDueDate: '2027-01-29' }] });
    expect(await due('viewer')).toMatchObject({ canOpen: false, claims: [{ infoDueDate: null }] });
    expect(await due('admin')).toMatchObject({ canOpen: true, claims: [{ infoDueDate: '2027-01-29' }] });
  });
  it('a new draft is empty and valid, and the list comes newest first', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const created = await h.call('POST', claimsOf(firm), firm.admin.token);
    expect(created.status).toBe(201);
    expect(InsuredClaimView.parse(created.body)).toMatchObject({ access: 'full', label: 'Draft', caseNumber: null, reportedAt: null, policyNumber: null,
      revision: 1, report: EMPTY_FNOL, actions: ['edit', 'submit', 'withdraw'] });
    h.advance(1000);
    const later = (await h.call('POST', claimsOf(firm), firm.owner.token)).body;
    expect((await h.call('GET', claimsOf(firm), firm.owner.token)).body.claims.map((claim: { id: string }) => claim.id)).toEqual([later.id, created.body.id]);
  });
});

describe('nothing internal reaches the firm', () => {
  it('in any answer, notice or email of a whole claim, for any role', async () => {
    const h = claimsHarness();
    const firm = await h.firm();
    const { orgId } = firm;
    const handler = await h.staff('secret-handler@arca.example', 'claims_handler');
    const lead = await h.staff('secret-lead@arca.example', 'claims_lead');
    await h.call('PATCH', `/orgs/${orgId}/claim-settings`, firm.owner.token, { notifyAdmins: true });
    const answers: string[] = [];
    const id = (await sent(h, firm)).id as string, base = `${claimsOf(firm)}/${id}`;
    /** Everything any of them can read now, and the error of a write that is refused. */
    const collect = async () => {
      for (const role of ROLES) {
        const { token } = firm[role];
        for (const path of [claimsOf(firm), base, `/orgs/${orgId}/activity`, `/orgs/${orgId}/claim-settings`, `/orgs/${orgId}`, '/notifications', '/me']) {
          answers.push(JSON.stringify((await h.call('GET', path, token)).body));
        }
        const { firm_revision: revision } = (await h.repository.get(id))!;
        answers.push(JSON.stringify((await h.call('POST', `${base}/submit`, token, { revision })).body));
        const view = InsuredClaimView.parse((await h.call('GET', base, token)).body);
        if (view.access === 'full' && !view.actions.includes('withdraw')) {
          answers.push(JSON.stringify((await h.call('POST', `${base}/withdraw`, token, { revision })).body));
        }
      }
    };
    /** `tell`: what the firm is told of it, by the messenger the console uses. */
    const act = async (by: Person, change: Partial<ClaimChange>, tell?: 'info_requested' | 'decision_available' | 'claim_resolved') => {
      h.advance(60_000);
      const claim = (await h.repository.get(id))!;
      await ops(h, id, by, { ...change, ...(tell ? { messages: await h.claims.deps.messenger.toFirm(claim, tell, String(claim.revision)) } : {}) });
      await h.claims.outbox.flush();
      await collect();
    };
    const event = (kind: 'note' | 'reserve_set' | 'assigned' | 'communication', data = {}) => [{ id: randomUUID(), kind, text: `SECRET-${kind}`, data }];

    await act(handler, { patch: { assigned_to: handler.user.userId }, events: event('assigned', { to: handler.user.email }) });
    await act(handler, { patch: { narrative: { incidentDescription: 'SECRET-narrative', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' } },
      events: event('communication', { with: 'SECRET-with' }) });
    const itemId = randomUUID(), requestId = randomUUID();
    await act(handler, { moves: moves('info_requested', 'SECRET-move-note'), openRequest: { id: requestId, due_date: '2027-01-29',
      items: [{ id: itemId, kind: 'document', prompt: 'The vendor invoice' }] } }, 'info_requested');
    await h.attach(id, firm.member, { purpose: 'info', itemId });
    // A document ARCA adds itself: the firm sees it, and not who sent it.
    const byArca = randomUUID();
    await h.repository.addDocument({ id: byArca, claim_id: id, purpose: 'info', item_id: itemId, name: 'from-arca.pdf', content_type: 'application/pdf', size_bytes: 9,
      object_path: 'SECRET-path', uploaded_at: h.at(), uploaded_by: handler.user.userId, uploaded_by_type: 'operations', purged_at: null }, 10);
    const { firm_revision } = (await h.repository.get(id))!;
    answers.push(JSON.stringify((await h.call('POST', `${base}/info`, firm.member.token, { revision: firm_revision, requestId, answers: [] })).body));
    await act(handler, { moves: moves('coverage_review', 'SECRET-move-note') });
    await act(handler, { patch: { reserve_cents: 987_654_321, coverage: { inForce: true, withinPeriod: true, withinRetro: 'not_met',
      triggered: ['crisis_management'], reservationOfRights: true } }, events: event('reserve_set', { amountCents: 987_654_321 }) });
    await act(handler, { moves: moves('decision_pending') });
    const [returned, approved] = [randomUUID(), randomUUID()];
    await act(handler, { propose: { id: returned, result: 'partial', reason: 'SECRET-reason-1', message: 'SECRET-message-returned' } });
    await act(lead, { moves: moves('coverage_review', 'SECRET-return'), review: { proposalId: returned, status: 'returned', note: 'SECRET-review-note' } });
    await act(handler, { moves: moves('decision_pending') });
    await act(handler, { propose: { id: approved, result: 'accepted', reason: 'SECRET-reason-2', message: 'We cover this claim.' } });
    await act(lead, { moves: moves('accepted'), review: { proposalId: approved, status: 'approved', note: 'SECRET-review-note' } }, 'decision_available');
    await act(handler, { moves: moves('response_active'), patch: { response: { arcaControlsDefense: true, counselAssigned: 'SECRET-counsel', approvedCosts: [] } } });
    await act(handler, { moves: moves('settlement_agreed'), patch: { settlement: { indemnityCents: 876_543_219, defenseCents: 0, firstPartyCents: 0 } } });
    await act(handler, { moves: moves('payment_pending'), patch: { payable: { payableCents: 765_432_198, payee: 'SECRET-payee', retentionCents: 0,
      retentionNote: 'SECRET-retention', overLimitNote: null } } });
    await act(handler, { moves: moves('resolved'), patch: { outcome: 'SECRET-outcome', loss_lessons: 'SECRET-lessons' }, events: event('note') }, 'claim_resolved');
    await act(lead, { moves: [...moves('reopened', 'SECRET-reopen'), { to: 'triage', by: 'system', note: null }] });

    // The secrets were there to leak, and the firm did read its decision and its documents.
    const stored = JSON.stringify(await h.repository.bundle(id));
    for (const planted of ['SECRET-reason-2', 'SECRET-note', 'SECRET-review-note', 'SECRET-reopen', 'SECRET-narrative', 'SECRET-path']) expect(stored).toContain(planted);
    const read = answers.join('\n');
    for (const shown of ['We cover this claim.', 'from-arca.pdf', '"reopened"', 'The vendor invoice', 'claim_move_refused']) expect(read).toContain(shown);

    // The firm's activity keeps what the organization does, and never says a claim exists.
    await h.call('PATCH', `/orgs/${orgId}`, firm.owner.token, { name: 'Smith & Partners' });
    const { events } = (await h.call('GET', `/orgs/${orgId}/activity`, firm.owner.token)).body;
    expect(events.map((row: { action: string }) => row.action)).toEqual(['org.renamed']);
    // Four things told, each to the owner, the admin and the contact.
    expect(h.mailer.sent).toHaveLength(12);
    expect(new Set(h.mailer.sent.map(email => email.to))).toEqual(new Set(['owner@firm.example', 'admin@firm.example', 'dana@firm.example']));
    const everything = `${read}\n${JSON.stringify(h.mailer.sent.map(({ to, subject, text, html }) => ({ to, subject, text, html })))}`;
    const internal = [/SECRET-[\w-]+/i, /987,?654,?321|876,?543,?219|765,?432,?198|9,?876,?543/, /@arca\.example/,
      new RegExp(`${handler.user.userId}|${lead.user.userId}`), /not_met|crisis_management|reserv/i,
      /triage|coverage_review|investigation|decision_pending|settlement_agreed|payment_pending|response_active/];
    for (const secret of internal) expect(everything.match(secret)?.[0], String(secret)).toBeUndefined();
  });
});
