import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OPS_CLAIM_COMMANDS, OpsClaimDetail, type FnolSubmission, type OpsClaimCommand, type OpsClaimCommandType } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { movePatch, submission } from '../../src/claims/lifecycle.js';
import type { ClaimRecord } from '../../src/claims/types.js';
import { claimsHarness, fullReport, issuedPolicy, type Firm, type Person } from '../fixtures/claims.js';

const text = 'Because of this';
const CAUSATION = { system: 'Assistant', input: 'A question', output: 'Two cases', howUsed: 'In a brief', reviewProcess: 'None', linkToHarm: 'Sanctions' };
const COVERAGE = { inForce: true, withinPeriod: true, withinRetro: 'met' as const, triggered: ['ai_work_product_errors' as const], reservationOfRights: false };
const BREAKDOWN = { indemnityCents: 10_000, defenseCents: 2_500, firstPartyCents: 500 };
const NO_DEMAND = { exists: false, kind: null, receivedDate: null } as const;
const PAYABLE = { type: 'compute_payable', payee: 'Doe LLC', retentionCents: 3_000, retentionNote: 'Per claim', overLimitNote: null } as const;

async function setup() {
  const h = claimsHarness();
  const firm = await h.firm();
  const handler = await h.staff('handler@arca.example', 'claims_handler'), lead = await h.staff('lead@arca.example', 'claims_lead');
  const bundle = async (id: string) => (await h.repository.bundle(id))!;
  const claimOf = async (id: string) => (await bundle(id)).claim;
  const run = async (id: string, who: Person, command: OpsClaimCommand) =>
    (await h.claims.ops.command(who.user, id, { revision: (await claimOf(id)).revision, command })).claim;

  /** A report sent by the firm, straight into the store. */
  async function report(change: Partial<FnolSubmission> = {}, by: Firm = firm): Promise<string> {
    const at = h.at(), blank = { incidentDescription: '', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' };
    const sent = fullReport(change);
    const draft: ClaimRecord = { id: randomUUID(), org_id: by.orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1, firm_revision: 1,
      created_by: by.owner.user.userId, created_at: at, updated_at: at, report: sent, case_seq: null, case_number: null, reported_at: null,
      policy_id: null, policy_number: null, policy_effective_from: null, policy_effective_to: null, policy_limit_cents: null, insured_name: null,
      days_since_awareness: null, late_notice: false, out_of_period: false, reporting_ends_on: null, converted_at: null, urgent: false,
      on_hold_since: null, assigned_to: null, confirmed_category: null, narrative: blank,
      coverage: { inForce: null, withinPeriod: null, withinRetro: null, triggered: [], reservationOfRights: false }, reserve_cents: null,
      investigation: { causation: { system: '', input: '', output: '', howUsed: '', reviewProcess: '', linkToHarm: '' }, forensicVendor: null },
      response: { arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] }, settlement: null, payable: null, outcome: null,
      loss_lessons: null, resolved_at: null, closed_at: null, closes_on: null, review_reason: null, review_requested_at: null,
      human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null, last_update_at: at };
    await h.repository.create(draft);
    if (sent.demand.exists) await h.attach(draft.id, by.owner);
    await h.repository.apply({ claimId: draft.id, revision: 1, at, actor: { type: 'insured', userId: by.owner.user.userId },
      ...submission(draft, sent, h.policies.find(policy => policy.org_id === by.orgId)!, 'Smith & Co', h.clock()) });
    return draft.id;
  }
  const propose = (id: string, result: 'accepted' | 'partial' | 'denied') => run(id, handler, { type: 'propose_decision', result, reason: text, message: 'Our answer' });
  const approve = async (id: string, who = lead) => {
    const open = (await bundle(id)).proposals.find(proposal => proposal.status === 'open')!;
    return run(id, who, { type: 'approve_decision', proposalId: open.id });
  };
  const ask = (id: string, dueDate: string | null = null) => run(id, handler, { type: 'request_info', dueDate,
    items: [{ kind: 'answer', prompt: 'When was it filed?' }, { kind: 'document', prompt: 'The order' }] });
  /** Each stage from the one before it, with everything that stage asks for already in. */
  const STAGES: Record<string, () => Promise<string>> = {
    circumstance: async () => { const id = await report({ demand: NO_DEMAND }); await run(id, handler, { type: 'take' }); return id; },
    triage: async () => {
      const id = await report();
      await run(id, handler, { type: 'take' });
      await run(id, handler, { type: 'confirm_category', category: 'work_product_harm' });
      return id;
    },
    // Reported as a cost of its own, and classified as what somebody could still claim for.
    'triage, no demand': async () => {
      const id = await report({ demand: NO_DEMAND, incidentCategory: 'other' });
      await run(id, handler, { type: 'take' });
      await run(id, handler, { type: 'confirm_category', category: 'work_product_harm' });
      return id;
    },
    info: async () => { const id = await STAGES.triage!(); await ask(id); return id; },
    coverage: async () => {
      const id = await STAGES.triage!();
      await run(id, handler, { type: 'start_coverage_review', note: null });
      await run(id, handler, { type: 'save_coverage', coverage: COVERAGE });
      await run(id, handler, { type: 'set_reserve', reserveCents: 80_000, note: null });
      return id;
    },
    investigation: async () => {
      const id = await STAGES.coverage!();
      await run(id, handler, { type: 'start_investigation', note: null });
      await run(id, handler, { type: 'save_investigation', causation: CAUSATION, forensicVendor: null });
      return id;
    },
    decision: async () => { const id = await STAGES.coverage!(); await run(id, handler, { type: 'send_to_decision', note: null }); return id; },
    proposed: async () => { const id = await STAGES.decision!(); await propose(id, 'accepted'); return id; },
    accepted: async () => { const id = await STAGES.proposed!(); await approve(id); return id; },
    partial: async () => { const id = await STAGES.decision!(); await propose(id, 'partial'); await approve(id); return id; },
    denied: async () => { const id = await STAGES.decision!(); await propose(id, 'denied'); await approve(id); return id; },
    response: async () => { const id = await STAGES.accepted!(); await run(id, handler, { type: 'start_response', note: null }); return id; },
    'response, asking': async () => { const id = await STAGES.response!(); await ask(id); return id; },
    settled: async () => { const id = await STAGES.response!(); await run(id, handler, { type: 'agree_settlement', breakdown: BREAKDOWN }); return id; },
    payable: async () => { const id = await STAGES.settled!(); await run(id, handler, PAYABLE); return id; },
    resolved: async () => {
      const id = await STAGES.payable!();
      await run(id, handler, { type: 'resolve', outcome: 'Settled on paper', lossLessons: 'Check citations' });
      return id;
    },
    closed: async () => {
      const id = await STAGES.resolved!(), claim = await claimOf(id);
      await h.repository.apply({ claimId: id, revision: claim.revision, at: h.at(), actor: { type: 'system', userId: null },
        moves: [{ to: 'closed', by: 'system', note: null }], patch: movePatch(claim, ['closed'], h.clock()) });
      return id;
    },
    withdrawn: async () => {
      const id = await STAGES.info!(), claim = await claimOf(id);
      await h.repository.apply({ claimId: id, revision: claim.firm_revision, at: h.at(), actor: { type: 'insured', userId: firm.owner.user.userId },
        moves: [{ to: 'withdrawn', by: 'actor', note: null }], patch: movePatch(claim, ['withdrawn'], h.clock()) });
      return id;
    },
  };
  return { ...h, h, home: firm, handler, lead, bundle, claimOf, run, report, propose, approve, ask, stage: (name: string) => STAGES[name]!() };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** A body each command accepts, for this claim. */
async function sample(s: Setup, id: string, type: OpsClaimCommandType, other: Person): Promise<OpsClaimCommand> {
  const { proposals } = await s.bundle(id), note = text;
  const proposalId = proposals.find(proposal => proposal.status === 'open')?.id ?? randomUUID();
  const demand = { kind: 'lawsuit', receivedDate: '2027-01-14' } as const;
  switch (type) {
    case 'take': return { type };
    case 'assign': return { type, handlerUserId: other.user.userId };
    case 'confirm_category': return { type, category: 'data_exposure' };
    case 'change_policy': return { type, policyId: s.policies[1]!.id, note };
    case 'save_narrative': return { type, narrative: { incidentDescription: 'What happened', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' } };
    case 'add_note': return { type, text };
    case 'log_communication': return { type, channel: 'phone', direction: 'inbound', with: 'Dana', occurredOn: '2027-01-15', summary: text };
    case 'request_info': return { type, dueDate: null, items: [{ kind: 'answer', prompt: 'When?' }] };
    case 'record_demand': return { type, demand, deadlines: [] };
    case 'convert_circumstance': return { type, demand, deadlines: [] };
    case 'save_coverage': return { type, coverage: COVERAGE };
    case 'set_reserve': return { type, reserveCents: 1, note };
    case 'save_investigation': return { type, causation: CAUSATION, forensicVendor: null };
    case 'propose_decision': return { type, result: 'denied', reason: text, message: text };
    case 'approve_decision': return { type, proposalId };
    case 'return_decision': return { type, proposalId, note };
    case 'save_response': return { type, arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] };
    case 'agree_settlement': return { type, breakdown: BREAKDOWN };
    case 'compute_payable': return PAYABLE;
    case 'resolve': return { type, outcome: text, lossLessons: null };
    default: return { type, note };
  }
}

const ALWAYS = 'add_note log_communication';
// Written by hand from DN-15 §4: what the assigned handler may do in each stage, and after the bar what a lead may do besides.
const OFFERED: Record<string, string> = {
  circumstance: `save_narrative handle_circumstance convert_circumstance | assign`,
  triage: `confirm_category change_policy save_narrative request_info record_demand start_coverage_review set_reserve | assign`,
  'triage, no demand': `confirm_category change_policy save_narrative request_info record_demand log_circumstance start_coverage_review set_reserve | assign`,
  info: `save_narrative close_info_request record_demand set_reserve | assign`,
  coverage: `save_narrative request_info record_demand save_coverage set_reserve start_investigation send_to_decision | assign`,
  investigation: `save_narrative request_info record_demand save_coverage set_reserve save_investigation send_to_decision | assign`,
  decision: `record_demand set_reserve propose_decision | assign`,
  proposed: `record_demand set_reserve | assign approve_decision return_decision`,
  accepted: `record_demand set_reserve start_response | assign`,
  partial: `record_demand set_reserve start_response | assign`,
  denied: `record_demand set_reserve | assign reopen`,
  response: `request_info record_demand set_reserve save_response agree_settlement | assign`,
  'response, asking': `close_info_request record_demand set_reserve save_response agree_settlement | assign`,
  settled: `record_demand set_reserve compute_payable | assign revise_settlement`,
  payable: `record_demand set_reserve resolve | assign revise_settlement`,
  resolved: `| assign reopen`,
  closed: `| reopen`,
  withdrawn: `|`,
};
/** What each move leaves the claim in; a command that is not here moves nothing. */
const LANDS: Partial<Record<OpsClaimCommandType, string>> = { request_info: 'info_requested', close_info_request: 'triage',
  log_circumstance: 'circumstance_noted', handle_circumstance: 'triage', convert_circumstance: 'triage', start_coverage_review: 'coverage_review',
  start_investigation: 'investigation', send_to_decision: 'decision_pending', approve_decision: 'accepted', return_decision: 'coverage_review',
  start_response: 'response_active', agree_settlement: 'settlement_agreed', compute_payable: 'payment_pending', revise_settlement: 'response_active',
  resolve: 'resolved', reopen: 'triage' };
const names = (list: string) => list.split(/\s+/).filter(Boolean);

describe('the commands of each stage', () => {
  it.each(Object.keys(OFFERED))('%s: what is offered works, and everything else is refused with nothing written', async name => {
    const s = await setup();
    const other = await s.staff('other@arca.example', 'claims_handler');
    s.policies.push(issuedPolicy(s.home.orgId, { policy_number: 'ARCA-FL-2026-000002' }));
    const [own, besides] = OFFERED[name]!.split('|').map(names) as [string[], string[]];
    const handlers = [...names(ALWAYS), ...own], leads = [...handlers, ...besides];
    const id = await s.stage(name);
    expect((await s.claims.ops.detail(s.handler.user, id)).commands.sort()).toEqual([...handlers].sort());
    expect((await s.claims.ops.detail(s.lead.user, id)).commands.sort()).toEqual([...leads].sort());

    const before = await s.bundle(id);
    for (const type of OPS_CLAIM_COMMANDS) {
      for (const [who, may] of [[s.handler, handlers], [s.lead, leads]] as const) {
        if (may.includes(type)) continue;
        await expect(s.run(id, who, await sample(s, id, type, other)), type).rejects.toMatchObject({ claimCode: 'claim_move_refused' });
      }
    }
    expect(await s.bundle(id)).toEqual(before);

    for (const type of leads as OpsClaimCommandType[]) {
      if (name === 'response, asking' && type === 'agree_settlement') continue; // Offered, and it asks for the request to be closed first.
      const fresh = await s.stage(name), was = await s.claimOf(fresh);
      if (type === 'convert_circumstance') await s.attach(fresh, s.home.owner);
      const after = await s.run(fresh, besides.includes(type) ? s.lead : s.handler, await sample(s, fresh, type, other));
      expect(OpsClaimDetail.parse(after).revision, type).toBe(was.revision + 1);
      const stays = was.state === 'response_active' && (type === 'request_info' || type === 'close_info_request');
      expect(after!.state, type).toBe(stays ? was.state : LANDS[type] ?? was.state);
    }
  });
  it('is not offered to who only holds another role in the claim: a lead who is no handler assigns, and does not take', async () => {
    const s = await setup();
    const id = await s.report();
    expect((await s.claims.ops.detail(s.lead.user, id)).commands).toContain('assign');
    expect((await s.claims.ops.detail(s.lead.user, id)).commands).not.toContain('take');
    await expect(s.run(id, s.lead, { type: 'take' })).rejects.toMatchObject({ claimCode: 'claim_move_refused' });
  });
});

describe('what a stage asks for on leaving it', () => {
  it('the coverage review: each of its checks, the coverages, the reserve and a handler, by both ways out', async () => {
    const s = await setup();
    const id = await s.report();
    await s.run(id, s.lead, { type: 'confirm_category', category: 'work_product_harm' });
    await s.run(id, s.lead, { type: 'start_coverage_review', note: null });
    const leave = () => Promise.all((['start_investigation', 'send_to_decision'] as const).map(type =>
      s.run(id, s.lead, { type, note: null }).then(() => 'left', error => `${error.claimCode} ${error.message}`)));
    for (const message of await leave()) expect(message).toMatch(/^claim_incomplete .*handler.*force.*period.*retroactive.*coverages.*reserve/);
    await s.run(id, s.lead, { type: 'save_coverage', coverage: { ...COVERAGE, withinRetro: null } });
    await s.run(id, s.lead, { type: 'set_reserve', reserveCents: 0, note: null });
    for (const message of await leave()) expect(message).toBe('claim_incomplete This is still missing: an assigned handler, the retroactive date check');
    // An answer of "no" is an answer: a person decides what follows from it.
    await s.run(id, s.lead, { type: 'save_coverage', coverage: { ...COVERAGE, inForce: false, withinRetro: 'not_met' } });
    await s.run(id, s.lead, { type: 'assign', handlerUserId: s.handler.user.userId });
    expect((await s.run(id, s.handler, { type: 'send_to_decision', note: null }))!.state).toBe('decision_pending');
  });
  it('triage: the category, even when the firm chose one', async () => {
    const s = await setup();
    const id = await s.report();
    await expect(s.run(id, s.lead, { type: 'start_coverage_review', note: null })).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
  });
  it('the investigation: every part of the causation, and the coverage again', async () => {
    const s = await setup();
    const id = await s.stage('investigation');
    await s.run(id, s.handler, { type: 'save_investigation', causation: { ...CAUSATION, linkToHarm: '' }, forensicVendor: '' });
    await expect(s.run(id, s.handler, { type: 'send_to_decision', note: null })).rejects.toThrow('the link to the harm');
    await s.run(id, s.handler, { type: 'save_investigation', causation: CAUSATION, forensicVendor: null });
    await s.run(id, s.handler, { type: 'save_coverage', coverage: { ...COVERAGE, triggered: [] } });
    await expect(s.run(id, s.handler, { type: 'send_to_decision', note: null })).rejects.toThrow('the triggered coverages');
  });
  it('the response: a counsel, when ARCA defends the firm against somebody', async () => {
    const s = await setup();
    const id = await s.stage('response');
    const settle = { type: 'agree_settlement', breakdown: BREAKDOWN } as const;
    await s.run(id, s.handler, { type: 'save_response', arcaControlsDefense: true, counselAssigned: '', approvedCosts: [] });
    await expect(s.run(id, s.handler, settle)).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    await s.run(id, s.handler, { type: 'save_response', arcaControlsDefense: true, counselAssigned: 'Panel LLP', approvedCosts: [] });
    await s.ask(id);
    await expect(s.run(id, s.handler, settle)).rejects.toThrow('Close the request for information first');
    await s.run(id, s.handler, { type: 'close_info_request', note: text });
    expect((await s.run(id, s.handler, settle))!.settlement).toEqual({ amountCents: 13_000, breakdown: BREAKDOWN });
  });
});

describe('the amounts', () => {
  it('payable is indemnity, defense and first party minus the retention', async () => {
    const s = await setup();
    const id = await s.stage('settled');
    expect((await s.run(id, s.handler, PAYABLE))!.payment).toEqual({ payableCents: 10_000, payee: 'Doe LLC', retentionCents: 3_000,
      retentionNote: 'Per claim', overLimitNote: null, disbursementEnabled: false, paymentExecuted: false });
  });
  it('the retention reaches indemnity and defense, not one cent more', async () => {
    const s = await setup();
    const id = await s.stage('settled');
    await expect(s.run(id, s.handler, { ...PAYABLE, retentionCents: 12_501 })).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    expect((await s.run(id, s.handler, { ...PAYABLE, retentionCents: 12_500 }))!.payment.payableCents).toBe(500);
  });
  it('over the limit of the policy asks for a note, and is not cut', async () => {
    const s = await setup();
    const id = await s.stage('response'), limit = 25_000_000;
    await s.run(id, s.handler, { type: 'agree_settlement', breakdown: { indemnityCents: limit + 1, defenseCents: 0, firstPartyCents: 0 } });
    const payable = { ...PAYABLE, retentionCents: 0 };
    await expect(s.run(id, s.handler, payable)).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    expect((await s.run(id, s.handler, { ...payable, overLimitNote: text }))!.payment.payableCents).toBe(limit + 1);
    const exact = await s.stage('response');
    await s.run(exact, s.handler, { type: 'agree_settlement', breakdown: { indemnityCents: limit, defenseCents: 0, firstPartyCents: 0 } });
    expect((await s.run(exact, s.handler, payable))!.state).toBe('payment_pending');
  });
  it('a corrected amount leaves the one before in the history, and the exposure back at the reserve', async () => {
    const s = await setup();
    const id = await s.stage('payable');
    const underwriter = await s.staff('uw@arca.example', 'underwriter');
    const amount = async () => (await s.claims.ops.exposure(underwriter.user)).claims[0];
    expect(await amount()).toMatchObject({ amountKind: 'settlement', amountCents: 13_000, open: true });
    const after = (await s.run(id, s.lead, { type: 'revise_settlement', note: 'Wrong figure' }))!;
    expect(after).toMatchObject({ state: 'response_active', settlement: null, payment: { payableCents: null, payee: null } });
    expect(after.events.filter(event => event.amountCents !== null).map(event => [event.kind, event.amountCents, event.text]))
      .toEqual([['reserve_set', 80_000, null], ['settlement_agreed', 13_000, null], ['payable_computed', 10_000, 'Per claim']]);
    expect((await s.claims.ops.log(s.lead.user, id)).transitions.at(-1)).toMatchObject({ to: 'response_active', note: 'Wrong figure' });
    expect(await amount()).toMatchObject({ amountKind: 'reserve', amountCents: 80_000 });
  });
});

describe('the decision', () => {
  it('is proposed by a handler and approved by a lead, who only then tells the firm', async () => {
    const s = await setup();
    const id = await s.stage('decision');
    await s.propose(id, 'denied');
    expect((await s.repository.notices(s.home.owner.user.userId, 50)).notices.map(notice => notice.kind)).not.toContain('decision_available');
    const detail = (await s.approve(id))!;
    expect(detail).toMatchObject({ state: 'denied', closesOn: '2027-02-15', proposals: [{ status: 'approved', selfApproved: false,
      proposedBy: { email: 'handler@arca.example' }, reviewedBy: { email: 'lead@arca.example' } }] });
    expect((await s.repository.notices(s.home.owner.user.userId, 50)).notices.map(notice => notice.kind)).toContain('decision_available');
    expect((await s.claims.ops.log(s.lead.user, id)).transitions.at(-1)!.decision).toEqual({ selfApproved: false,
      proposedBy: { userId: s.handler.user.userId, email: 'handler@arca.example' }, approvedBy: { userId: s.lead.user.userId, email: 'lead@arca.example' } });
  });
  it('by the person who proposed it says so', async () => {
    const s = await setup();
    const id = await s.stage('decision');
    await s.repository.grantOpsRole(s.handler.user.userId, 'claims_lead', null, { actor: { actor_kind: 'system', actor_user_id: null }, at: s.at() });
    await s.propose(id, 'accepted');
    expect((await s.approve(id, s.handler))!.proposals[0]!.selfApproved).toBe(true);
    expect((await s.claims.ops.log(s.handler.user, id)).transitions.at(-1)!.decision!.selfApproved).toBe(true);
  });
  it('returned keeps the proposal and its note, newest first, and only the open one can be approved', async () => {
    const s = await setup();
    const id = await s.stage('proposed');
    const first = (await s.bundle(id)).proposals[0]!.id;
    expect(await s.run(id, s.lead, { type: 'return_decision', proposalId: first, note: 'Explain the reserve' })).toMatchObject({ state: 'coverage_review',
      proposals: [{ status: 'returned', reviewNote: 'Explain the reserve' }] });
    await s.run(id, s.handler, { type: 'send_to_decision', note: null });
    s.advance(1000);
    expect((await s.propose(id, 'partial'))!.proposals.map(proposal => proposal.status)).toEqual(['open', 'returned']);
    await expect(s.run(id, s.lead, { type: 'approve_decision', proposalId: first })).rejects.toMatchObject({ claimCode: 'claim_move_refused' });
    expect((await s.claimOf(id)).state).toBe('decision_pending');
  });
});

describe('information from the firm', () => {
  it('is due in ten business days unless told otherwise, and never before today', async () => {
    const s = await setup();
    const id = await s.stage('triage');
    await expect(s.ask(id, '2027-01-14')).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    // Monday 18 January is a holiday.
    expect((await s.ask(id))!.infoRequests[0]).toMatchObject({ dueDate: '2027-02-01', status: 'open', requestedBy: { email: 'handler@arca.example' } });
    expect((await s.repository.notices(s.home.owner.user.userId, 1)).notices[0]).toMatchObject({ kind: 'info_requested', due_date: '2027-02-01' });
  });
  it('stops the coverage target, which goes on where it was, and shows only the running clocks', async () => {
    const s = await setup();
    const id = await s.stage('triage');
    // Due after the coverage target, which is stopped and so is not the next thing.
    const asked = (await s.ask(id, '2027-01-29'))!;
    expect(asked.clocks.find(clock => clock.clock === 'coverage_position')).toMatchObject({ paused: true, overdue: false });
    const next = async () => (await s.claims.ops.queue(s.lead.user, { queue: 'open', before: null, limit: 50 })).claims[0]!.nextDue;
    expect(await next()).toEqual({ clock: 'insured_response', dueAt: '2027-01-30T04:59:59.000Z', overdue: false, paused: false });
    s.advance(20 * 86_400_000);
    expect(await next()).toMatchObject({ clock: 'insured_response', overdue: true });
    const back = (await s.run(id, s.handler, { type: 'close_info_request', note: 'They called' }))!;
    // Asked on the day it was sent, so its five business days were all left.
    expect(back.clocks.find(clock => clock.clock === 'coverage_position')).toEqual({ clock: 'coverage_position', paused: false, overdue: false,
      dueAt: '2027-02-11T22:00:00.000Z' });
    expect(back.infoRequests[0]).toMatchObject({ status: 'closed', items: [{ answer: null }, { documents: [] }] });
  });
});

describe('a demand and its deadlines', () => {
  it('a court deadline brings the coverage target to 24 hours, and an ordinary one does not', async () => {
    const s = await setup();
    const id = await s.stage('triage');
    const due = (await s.claimOf(id)).coverage_due_at;
    const add = (kind: 'court' | 'other', date: string) => s.run(id, s.handler, { type: 'record_demand', demand: null, deadlines: [{ kind, date }] });
    await add('other', '2027-03-01');
    expect(await s.claimOf(id)).toMatchObject({ urgent: false, coverage_due_at: due });
    expect((await add('court', '2027-02-01'))!.flags.urgent).toBe(true);
    const soon = new Date(s.clock() + 86_400_000).toISOString();
    expect((await s.claimOf(id)).coverage_due_at).toBe(soon);
    s.advance(3_600_000);
    await add('court', '2027-02-02');
    expect((await s.claimOf(id)).coverage_due_at).toBe(soon);
  });
  it('one that arrives while the firm is asked leaves 24 hours for when it answers', async () => {
    const s = await setup();
    const id = await s.stage('info');
    s.advance(86_400_000);
    await s.run(id, s.handler, { type: 'record_demand', demand: null, deadlines: [{ kind: 'regulator', date: '2027-02-01' }] });
    s.advance(86_400_000);
    await s.run(id, s.handler, { type: 'close_info_request', note: text });
    expect((await s.claimOf(id)).coverage_due_at).toBe(new Date(s.clock() + 86_400_000).toISOString());
  });
  it('a second demand takes the place of the first, which stays in the history', async () => {
    const s = await setup();
    const id = await s.stage('triage');
    const after = (await s.run(id, s.handler, { type: 'record_demand', demand: { kind: 'lawsuit', receivedDate: '2027-01-15' },
      deadlines: [{ kind: 'court', date: '2027-02-10' }] }))!;
    expect(after.report.demand).toEqual({ exists: true, kind: 'lawsuit', receivedDate: '2027-01-15' });
    expect(after.events.at(-1)).toMatchObject({ kind: 'demand_recorded',
      text: 'Received on 2027-01-15: lawsuit\nBefore: demand letter received on 2027-01-10\nDeadline on 2027-02-10: court' });
  });
  it('refuses an empty one, one from tomorrow, and one deadline too many', async () => {
    const s = await setup();
    const id = await s.stage('triage'), before = await s.bundle(id);
    const days = Array.from({ length: 20 }, (_, index) => ({ kind: 'other' as const, date: `2027-03-${String(index + 1).padStart(2, '0')}` }));
    const record = (demand: { kind: 'lawsuit'; receivedDate: string } | null, deadlines: typeof days) =>
      s.run(id, s.handler, { type: 'record_demand', demand, deadlines });
    await expect(record(null, [])).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    await expect(record({ kind: 'lawsuit', receivedDate: '2027-01-16' }, [])).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    expect(await s.bundle(id)).toEqual(before);
    await record(null, days);
    await expect(record(null, [{ kind: 'other', date: '2027-04-01' }])).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
  });
  it('turns a circumstance into a claim, with its document, and keeps the moment of the notice', async () => {
    const s = await setup();
    const id = await s.stage('circumstance');
    const { reported_at: reported } = await s.claimOf(id);
    s.advance(5 * 86_400_000);
    const convert: OpsClaimCommand = { type: 'convert_circumstance', demand: { kind: 'demand_letter', receivedDate: '2027-01-19' }, deadlines: [] };
    await expect(s.run(id, s.handler, convert)).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    await s.attach(id, s.home.owner);
    expect(await s.run(id, s.handler, convert)).toMatchObject({ state: 'triage', reportedAt: reported, convertedAt: s.at() });
    expect((await s.claims.ops.log(s.handler.user, id)).transitions.map(move => move.to))
      .toEqual(['draft', 'circumstance_noted', 'submitted', 'acknowledged', 'triage']);
  });
});

describe('the rest of the work', () => {
  it('a wrong policy is changed for another of the same firm, and the flags follow', async () => {
    const s = await setup();
    const id = await s.stage('triage');
    const old = issuedPolicy(s.home.orgId, { policy_number: 'ARCA-FL-2025-000009', effective_from: '2025-11-16', effective_to: '2026-11-16', limit_amount: 100 });
    const elsewhere = await s.firm('elsewhere');
    s.policies.push(old);
    const change = (policyId: string) => s.run(id, s.handler, { type: 'change_policy', policyId, note: text });
    await expect(change(s.policies.find(policy => policy.org_id === elsewhere.orgId)!.id)).rejects.toMatchObject({ claimCode: 'claim_move_refused' });
    // 60 days after it ended is the day of this report.
    expect(await change(old.id)).toMatchObject({ policy: { number: 'ARCA-FL-2025-000009', limitCents: 10_000 }, flags: { outOfPeriod: true },
      reportingEndsOn: '2027-01-15', otherPolicies: [{ number: 'ARCA-FL-2026-000001' }] });
    expect((await s.claims.ops.detail(s.handler.user, id)).events.at(-1)).toMatchObject({ kind: 'policy_changed', text,
      change: { from: 'ARCA-FL-2026-000001', to: 'ARCA-FL-2025-000009' } });
  });
  it('a communication counts as an update, a note does not, and one from tomorrow is refused', async () => {
    const s = await setup();
    const id = await s.stage('triage');
    const flags = async () => (await s.claims.ops.detail(s.handler.user, id)).flags.updateDue;
    const call = (occurredOn: string) => s.run(id, s.handler, { type: 'log_communication', channel: 'phone', direction: 'outbound', with: 'Dana', occurredOn, summary: text });
    s.setNow('2027-02-01T21:59:00.000Z');
    expect(await flags()).toBe(false);
    s.advance(60_000);
    expect(await flags()).toBe(true);
    await s.run(id, s.handler, { type: 'add_note', text });
    expect(await flags()).toBe(true);
    await expect(call('2027-02-02')).rejects.toMatchObject({ claimCode: 'claim_incomplete' });
    expect((await call('2027-01-29'))!.events.at(-1)).toMatchObject({ kind: 'communication', text,
      communication: { channel: 'phone', direction: 'outbound', with: 'Dana', occurredOn: '2027-01-29' } });
    expect(await flags()).toBe(false);
  });
  it('reopening starts the clocks again and asks for the amounts and the outcome again, with the last ones in the history', async () => {
    const s = await setup();
    const id = await s.stage('closed');
    const after = (await s.run(id, s.lead, { type: 'reopen', note: 'New evidence' }))!;
    expect(after).toMatchObject({ state: 'triage', settlement: null, outcome: null, closedAt: null, resolvedAt: null, closesOn: null,
      payment: { payableCents: null }, reserveCents: 80_000, assignedTo: { email: 'handler@arca.example' } });
    expect(after.clocks.map(clock => clock.clock)).toContain('coverage_position');
    expect(after.events.find(event => event.kind === 'resolved')).toMatchObject({ text: 'Settled on paper' });
    expect((await s.claims.ops.log(s.lead.user, id)).transitions.slice(-2).map(move => [move.to, move.actorType])).toEqual([['reopened', 'operations'], ['triage', 'system']]);
    expect((await s.repository.notices(s.handler.user.userId, 1)).notices[0]!.kind).toBe('claim_queued');
  });
  it('a denial approved by mistake is reopened at once by a lead, with a reason, and no longer closes by itself', async () => {
    const s = await setup();
    const id = await s.stage('denied');
    await expect(s.run(id, s.handler, { type: 'reopen', note: 'Wrong policy read' })).rejects.toMatchObject({ claimCode: 'claim_move_refused' });
    const after = (await s.run(id, s.lead, { type: 'reopen', note: 'Wrong policy read' }))!;
    expect(after).toMatchObject({ state: 'triage', label: 'Under review', closesOn: null, closedAt: null });
    expect(after.clocks.map(clock => clock.clock)).toContain('coverage_position');
    const { transitions } = await s.claims.ops.log(s.lead.user, id);
    expect(transitions.slice(-2).map(move => [move.from, move.to, move.note])).toEqual([['denied', 'reopened', 'Wrong policy read'], ['reopened', 'triage', null]]);
  });
  it('a claim of a deleted organization is not reopened, nor offered, and nobody at the firm is told anything', async () => {
    const s = await setup();
    const id = await s.stage('closed'), offered = async () => (await s.claims.ops.detail(s.lead.user, id)).commands;
    expect(await offered()).toContain('reopen');
    await s.webapp.markOrganizationDeleted(s.home.orgId, s.at());
    const before = await s.repository.bundle(id);
    await expect(s.run(id, s.lead, { type: 'reopen', note: 'New evidence' })).rejects.toMatchObject({ claimCode: 'claim_move_refused',
      message: expect.stringContaining('organization was deleted') });
    expect(await s.repository.bundle(id)).toEqual(before);
    expect(await offered()).not.toContain('reopen');
    // What is left of the case can still be written down.
    expect((await s.run(id, s.lead, { type: 'add_note', text }))!.state).toBe('closed');
  });
  it('a claim turned into an urgent circumstance tells the firm and the leads, and has no clocks', async () => {
    const s = await setup();
    const id = await s.stage('triage, no demand');
    await s.run(id, s.handler, { type: 'record_demand', demand: null, deadlines: [{ kind: 'regulator', date: '2027-02-01' }] });
    expect((await s.run(id, s.handler, { type: 'log_circumstance', note: null }))!.clocks).toEqual([]);
    expect((await s.repository.notices(s.home.owner.user.userId, 1)).notices[0]!.kind).toBe('circumstance_logged');
    expect((await s.repository.notices(s.lead.user.userId, 1)).notices[0]!.kind).toBe('urgent_circumstance');
  });
  it('a claim is assigned only to a handler whose account is open', async () => {
    const s = await setup();
    const id = await s.report();
    const underwriter = await s.staff('uw@arca.example', 'underwriter'), gone = await s.staff('gone@arca.example', 'claims_handler');
    await s.webapp.deleteAccount(gone.user.userId, s.at());
    for (const who of [underwriter, gone, s.home.owner]) {
      await expect(s.run(id, s.lead, { type: 'assign', handlerUserId: who.user.userId })).rejects.toMatchObject({ claimCode: 'claim_move_refused' });
    }
    expect((await s.claims.ops.handlers(s.lead.user)).handlers).toEqual([{ userId: s.handler.user.userId, email: 'handler@arca.example' }]);
    expect((await s.run(id, s.lead, { type: 'assign', handlerUserId: s.handler.user.userId }))!.events.at(-1))
      .toMatchObject({ kind: 'assigned', change: { from: null, to: 'handler@arca.example' } });
    expect((await s.claimOf(id)).human_contact_due_at).toBeNull();
  });
});
