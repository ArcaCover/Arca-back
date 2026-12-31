import type { PGlite } from '@electric-sql/pglite';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaimNoticeList, InsuredClaimList, OpsClaimExposure } from '@arca/contracts';
import { SupabaseAssessmentRepository } from '../../src/assessment/repository.js';
import { SupabaseClaimsRepository } from '../../src/claims/supabase.js';
import { SupabaseWebappRepository } from '../../src/webapp/supabase.js';
import { claimsHarnessOver, type Firm } from '../fixtures/claims.js';
import { clientOf, issuePolicy, migratedDatabase } from '../fixtures/claims-database.js';
import { claimsJourney, decide, reportOf } from '../fixtures/claims-mock.js';
import { pglitePostgrest } from '../fixtures/pglite-postgrest.js';

// One claim through everything that can happen to it, over HTTP and the real migrations: what the services send is what the functions of
// the database take. The files and the emails stay in memory.
const DAY = 86_400_000;

describe('a whole claim over the database', () => {
  let db: PGlite;
  beforeAll(async () => { db = await migratedDatabase(); }, 120_000);
  afterAll(async () => { await db?.close(); });

  it('is reported, answered, denied, reviewed, accepted, settled, resolved, closed by the clock and purged', async () => {
    const client = clientOf(pglitePostgrest(db));
    const h = claimsHarnessOver({ webapp: new SupabaseWebappRepository(client), repository: new SupabaseClaimsRepository(client),
      assessments: new SupabaseAssessmentRepository(client as unknown as SupabaseClient), insure: async orgId => { await issuePolicy(client, orgId); } },
    { retentionDays: 90 });
    const firm: Firm = await h.firm();
    const handler = await h.staff('handler@arca.example', 'claims_handler'), lead = await h.staff('lead@arca.example', 'claims_lead');
    const sweep = async () => {
      const report = await h.claims.sweep.run();
      expect(report).toMatchObject({ failed: 0, retried: 0, abandoned: 0 });
      return report;
    };
    const j = await claimsJourney({ call: h.call, orgId: firm.orgId, owner: firm.owner.token, member: firm.member.token, handler: handler.token,
      lead: lead.token, now: h.clock, advance: async days => { h.advance(days * DAY); await sweep(); } });

    const sent = await j.report(reportOf(j, true));
    expect(sent).toMatchObject({ label: 'Under review', caseNumber: 'ARCA-CLM-2027-000001' });
    expect(await j.notices(j.owner)).toEqual(['claim_received']);
    expect(await j.notices(j.handler)).toEqual(['claim_queued']);
    expect((await j.take()).state).toBe('triage');

    const asked = await j.command(j.handler, { type: 'request_info', dueDate: null,
      items: [{ kind: 'answer', prompt: 'Who reviewed the brief?' }, { kind: 'document', prompt: 'The order of the court' }] });
    expect(asked.state).toBe('info_requested');
    const { infoRequests: [request] } = await j.read();
    const [question, order] = request!.items;
    await j.firmUpload(j.member, { purpose: 'info', itemId: order!.id });
    const answered = await j.write('info', { requestId: request!.id, answers: [{ itemId: question!.id, answer: 'An associate did.' }] });
    expect(answered.label).toBe('Under review');
    expect(await j.notices(j.handler)).toContain('info_provided');

    expect((await decide(j, 'denied')).state).toBe('denied');
    expect(await j.read()).toMatchObject({ label: 'Not covered', decisions: [{ result: 'denied', message: 'Your claim is denied.', reviewUntil: j.today(30) }] });
    await j.days(5);
    expect((await j.write('review-request', { reason: 'The brief was filed after the policy began.' })).label).toBe('Under review');
    expect((await j.detail()).reviewRequest).toMatchObject({ reason: 'The brief was filed after the policy began.' });

    expect((await decide(j, 'accepted')).state).toBe('accepted');
    const told = await j.read();
    expect(told.label).toBe('Covered — in progress');
    expect(told.decisions.map(decision => decision.result).sort()).toEqual(['accepted', 'denied']);
    expect(JSON.stringify(told)).not.toMatch(/reserve|40,000|4000000|A first look|causation|handler@|lead@/i);

    await j.command(j.handler, { type: 'start_response', note: null });
    await j.command(j.handler, { type: 'save_response', arcaControlsDefense: true, counselAssigned: 'Lee & Partners', approvedCosts: [{ description: 'Expert', amountCents: 200_000 }] });
    const settled = await j.command(j.handler, { type: 'agree_settlement', breakdown: { indemnityCents: 3_000_000, defenseCents: 500_000, firstPartyCents: 0 } });
    expect(settled.settlement).toMatchObject({ amountCents: 3_500_000 });
    const payable = await j.command(j.handler, { type: 'compute_payable', payee: 'The former client', retentionCents: 250_000, retentionNote: 'As the policy says', overLimitNote: null });
    expect(payable.payment).toMatchObject({ payableCents: 3_250_000, disbursementEnabled: false, paymentExecuted: false });
    expect((await j.command(j.handler, { type: 'resolve', outcome: 'Settled with the client', lossLessons: null })).state).toBe('resolved');
    expect((await j.read()).label).toBe('Resolved');
    expect(OpsClaimExposure.parse(await j.ok('GET', '/admin/claims/exposure', j.lead)).claims).toMatchObject([{ caseNumber: 'ARCA-CLM-2027-000001' }]);

    await j.days(31);
    expect((await j.read()).label).toBe('Closed');
    expect(InsuredClaimList.parse(await j.ok('GET', `/orgs/${firm.orgId}/claims`, j.owner)).claims).toMatchObject([{ label: 'Closed' }]);
    expect(await j.states()).toEqual([['draft', 'insured'], ['submitted', 'insured'], ['acknowledged', 'system'], ['triage', 'system'],
      ['info_requested', 'operations'], ['triage', 'insured'], ['coverage_review', 'operations'], ['investigation', 'operations'],
      ['decision_pending', 'operations'], ['denied', 'operations'], ['triage', 'insured'], ['coverage_review', 'operations'],
      ['investigation', 'operations'], ['decision_pending', 'operations'], ['accepted', 'operations'], ['response_active', 'operations'],
      ['settlement_agreed', 'operations'], ['payment_pending', 'operations'], ['resolved', 'operations'], ['closed', 'system']]);

    // Received, asked, two decisions, resolved and closed, each to the owner and to the contact.
    for (const to of ['owner@firm.example', 'dana@firm.example']) expect(h.mailer.sent.filter(email => email.to === to), to).toHaveLength(6);
    const bell = async (token: string) => ClaimNoticeList.parse(await j.ok('GET', '/notifications', token));
    const { unread, notices: [newest] } = await bell(j.owner);
    expect(unread).toBeGreaterThan(0);
    await j.ok('POST', '/notifications/read', j.owner, { upTo: newest!.at }, 204);
    expect((await bell(j.owner)).unread).toBe(0);

    // Closed long ago, the files wait for ninety days from the end of the policy, on 3 December 2027.
    h.setNow('2028-03-02T15:00:00.000Z');
    expect((await sweep()).purged).toBe(0);
    h.setNow('2028-03-03T15:00:00.000Z');
    expect((await sweep()).purged).toBe(2);
    expect(h.documents.size).toBe(0);
  }, 60_000);
});
