import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAIM_ACTOR_TYPES, CLAIM_DECISIONS, CLAIM_STATES, EMPTY_FNOL, type ClaimDecision, type ClaimState, type FnolDraft } from '@arca/contracts';
import { CLAIM_MOVES, findMove, isOpen } from '../../src/claims/machine.js';
import { ARCA_DEMAND_FILES_MAX, ClaimChanged, ClaimDocumentLimit, ClaimMoveRefused, type ClaimActor, type ClaimBundle, type ClaimChange, type ClaimDocumentRecord, type ClaimMessages,
  type ClaimPatch, type ClaimRecord, type ClaimsRepository } from '../../src/claims/types.js';
import type { WebappRepository } from '../../src/webapp/types.js';

/**
 * The contract every ClaimsRepository keeps: the in-memory store and the Supabase one over PGlite run these same tests, and so can the
 * Supabase one over a real local Supabase (its target needs only a client: see claims-database.test.ts).
 *
 * It never assumes an empty store: ids are fresh, lists are filtered to what the test wrote, and case numbers are compared with each other.
 */
export type ClaimsFirm = { orgId: string; policyId: string; policyNumber: string };
export type ClaimsTarget = {
  repository: ClaimsRepository;
  /** An organization with an issued policy. */
  firm(): Promise<ClaimsFirm>;
  /** The store beside it: the organizations, their members and the audit. */
  webapp: Pick<WebappRepository, 'listAllAudit' | 'addMember' | 'removeMember' | 'markOrganizationDeleted'>;
  close?(): Promise<void>;
};

const uuid = () => randomUUID();
let clock = Date.parse('2027-01-15T15:00:00.000Z');
const tick = () => new Date(clock += 1000).toISOString();
const plus = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();
const person = (type: 'insured' | 'operations') => ({ type, userId: uuid() });
const system: ClaimActor = { type: 'system', userId: null };
const DEMAND: FnolDraft['demand'] = { exists: true, kind: 'demand_letter', receivedDate: '2027-01-10' };
const reportOf = (change: Partial<FnolDraft> = {}): FnolDraft => ({ ...EMPTY_FNOL, awarenessDate: '2027-01-10', incidentCategory: 'fix_needed',
  demand: { exists: false, kind: null, receivedDate: null }, shortDescription: 'It cited two cases that do not exist.', ...change });

export const draftOf = (orgId: string, patch: Partial<ClaimRecord> = {}): ClaimRecord => {
  const at = tick();
  return { id: uuid(), org_id: orgId, state: 'draft', config_version: '1.0.0', revision: 1, firm_revision: 1, created_by: uuid(), created_at: at,
    updated_at: at, report: structuredClone(EMPTY_FNOL), case_seq: null, case_number: null, reported_at: null, policy_id: null, policy_number: null,
    policy_effective_from: null, policy_effective_to: null, policy_limit_cents: null, insured_name: null, days_since_awareness: null,
    late_notice: false, out_of_period: false, reporting_ends_on: null, converted_at: null, urgent: false, on_hold_since: null, assigned_to: null,
    confirmed_category: null, narrative: { incidentDescription: '', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' },
    coverage: { inForce: null, withinPeriod: null, withinRetro: null, triggered: [], reservationOfRights: false }, reserve_cents: null,
    investigation: { causation: { system: '', input: '', output: '', howUsed: '', reviewProcess: '', linkToHarm: '' }, forensicVendor: null },
    response: { arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] }, settlement: null, payable: null, outcome: null,
    loss_lessons: null, resolved_at: null, closed_at: null, closes_on: null, review_reason: null, review_requested_at: null,
    human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null, last_update_at: at, ...patch };
};
export const sealOf = (firm: ClaimsFirm, report = reportOf()): ClaimPatch => ({ report, policy_id: firm.policyId, policy_number: firm.policyNumber,
  policy_effective_from: '2026-12-03', policy_effective_to: '2027-12-03', policy_limit_cents: 100_000_000, insured_name: 'Smith & Co',
  days_since_awareness: 5, reporting_ends_on: '2028-02-01' });
const documentOf = (claim: ClaimRecord, change: Partial<ClaimDocumentRecord> = {}): ClaimDocumentRecord => {
  const id = uuid();
  return { id, claim_id: claim.id, purpose: 'demand', item_id: null, name: 'demand.pdf', content_type: 'application/pdf', size_bytes: 1234,
    object_path: `claims/${id}`, uploaded_at: tick(), uploaded_by: claim.created_by, uploaded_by_type: 'insured', purged_at: null, ...change };
};
const noticeOf = (userId: string, key: string = uuid()): ClaimMessages['notices'][number] =>
  ({ id: uuid(), user_id: userId, org_id: null, kind: 'claim_queued', clock: null, due_date: null, dedupe_key: key });
const emailOf = (key: string = uuid()): ClaimMessages['emails'][number] =>
  ({ id: uuid(), to_address: 'dana@firm.example', kind: 'info_requested', due_date: '2027-02-01', dedupe_key: key });
const isDecision = (state: ClaimState): state is ClaimDecision => (CLAIM_DECISIONS as readonly string[]).includes(state);

/** The shortest way from a draft to each state, by the moves of the table. */
const PATHS = new Map<ClaimState, ClaimState[]>([['draft', []]]);
for (const [from, path] of PATHS) for (const move of CLAIM_MOVES) if (move.from === from && !PATHS.has(move.to)) PATHS.set(move.to, [...path, move.to]);

export function describeClaimsRepository(name: string, setup: () => Promise<ClaimsTarget>) {
  describe(`ClaimsRepository conformance: ${name}`, () => {
    let target: ClaimsTarget;
    let repo: ClaimsRepository;
    let firm: ClaimsFirm;
    const [lead, handler, other, insured] = [person('operations'), person('operations'), person('operations'), person('insured')];
    const byScript = () => ({ actor: { actor_kind: 'system' as const, actor_user_id: null }, at: tick() });
    beforeAll(async () => {
      target = await setup();
      repo = target.repository;
      firm = await target.firm();
      await repo.grantOpsRole(lead.userId, 'claims_lead', null, byScript());
      await repo.grantOpsRole(handler.userId, 'claims_handler', null, byScript());
      await repo.grantOpsRole(other.userId, 'claims_handler', null, byScript());
    }, 120_000);
    afterAll(async () => { await target?.close?.(); });

    /** A change made on the claim as given: what the actor read. */
    const change = (claim: ClaimRecord, part: Partial<ClaimChange>, actor: ClaimActor = lead) => repo.apply({ claimId: claim.id, at: tick(), actor,
      revision: actor.type === 'insured' ? claim.firm_revision : claim.revision, ...part });
    const draft = (orgId = firm.orgId) => repo.create(draftOf(orgId));
    const send = (claim: ClaimRecord, seal = sealOf(firm)) => change(claim, { patch: seal, moves: [{ to: 'submitted', by: 'actor', note: null },
      { to: 'acknowledged', by: 'system', note: null }, { to: 'triage', by: 'system', note: null }] }, insured);
    const requestOf = (...kinds: Array<'answer' | 'document'>): NonNullable<ClaimChange['openRequest']> => ({ id: uuid(), due_date: '2027-02-01',
      items: kinds.map(kind => ({ id: uuid(), kind, prompt: `The ${kind}` })) });
    const proposalOf = (result: ClaimDecision = 'denied') => ({ id: uuid(), result, reason: 'The work was done by hand', message: 'We cannot cover this' });

    /** What has to come with a move beside the move itself, so a refusal is about the move. */
    async function movePart(claim: ClaimRecord, to: ClaimState, note = 'Because', known?: ClaimBundle | null): Promise<Partial<ClaimChange>> {
      const part: Partial<ClaimChange> = { moves: [{ to, by: 'actor', note }] };
      const { requests, proposals } = (known ?? await repo.bundle(claim.id))!;
      const open = requests.find(request => request.status === 'open');
      if (claim.state === 'draft' && to !== 'withdrawn') part.patch = sealOf(firm);
      if (open && to !== 'withdrawn') part.endRequest = { id: open.id, status: 'closed', answers: [] };
      if (to === 'info_requested') part.openRequest = requestOf('answer');
      const proposal = proposals.find(row => row.status === 'open' && row.result === to);
      if (proposal) part.review = { proposalId: proposal.id, status: 'approved', note: null };
      return part;
    }
    async function move(claim: ClaimRecord, to: ClaimState, actor: ClaimActor): Promise<ClaimRecord> {
      let current = claim;
      if (current.state === 'circumstance_noted') await repo.addDocument(documentOf(current), 10);
      if (isDecision(to) && actor.type === 'operations') current = await change(current, { propose: proposalOf(to) }, actor);
      const part = await movePart(current, to);
      if (actor.type === 'insured' && part.endRequest) {
        const items = (await repo.bundle(claim.id))!.requests.find(request => request.status === 'open')!.items;
        part.endRequest = { ...part.endRequest, status: 'answered', answers: items.map(item => ({ itemId: item.id, answer: 'Here it is' })) };
      }
      return change(current, part, actor);
    }
    const actorOf = (type: ClaimActor['type']) => type === 'insured' ? insured : type === 'operations' ? lead : system;
    /** A claim in a state, brought there move by move. */
    async function reach(state: ClaimState, from?: ClaimRecord): Promise<ClaimRecord> {
      let claim = from ?? await draft();
      const path = PATHS.get(state)!;
      for (const to of path.slice(path.indexOf(claim.state) + 1)) claim = await move(claim, to, actorOf(CLAIM_MOVES.find(row => row.from === claim.state && row.to === to)!.actor));
      return claim;
    }
    /** The change is refused, and the claim and all that hangs from it stay as they were. */
    async function refuses(claim: ClaimRecord, attempt: () => Promise<unknown>, error: new (...args: never[]) => Error = ClaimMoveRefused) {
      const before = await repo.bundle(claim.id);
      await expect(attempt()).rejects.toBeInstanceOf(error);
      expect(await repo.bundle(claim.id)).toEqual(before);
    }
    const seqOf = (claim: ClaimRecord) => claim.case_seq!;

    describe('a claim', () => {
      it('starts as a draft, once, with the first row of its log, and reads back as it was written', async () => {
        const claim = draftOf(firm.orgId, { report: reportOf({ deadlines: [{ kind: null, date: '2027-02-01' }] }) });
        expect(await repo.create(claim)).toEqual(claim);
        expect(await repo.get(claim.id)).toEqual(claim);
        expect(await repo.bundle(claim.id)).toEqual({ claim, documents: [], requests: [], proposals: [], events: [],
          transitions: [{ seq: expect.any(Number), claim_id: claim.id, from_state: null, to_state: 'draft', actor_type: 'insured',
            actor_id: claim.created_by, at: claim.created_at, note: null, proposed_by: null, approved_by: null, self_approved: null }] });
        await expect(repo.create(claim)).rejects.toThrow('Duplicate claim');
        await expect(repo.create(draftOf(firm.orgId, { state: 'triage' }))).rejects.toThrow('A claim starts as a draft');
        expect([await repo.get(uuid()), await repo.bundle(uuid())]).toEqual([null, null]);
        await expect(change(draftOf(firm.orgId), {})).rejects.toThrow('Claim not found');
      });
      it('keeps every field a change writes, and puts a field back to null', async () => {
        const claim = await reach('triage');
        const at = tick();
        const patch: Required<ClaimPatch> = { ...sealOf(firm, reportOf({ shortDescription: 'Another "text"\nin two lines — ñ' })) as Required<ClaimPatch>,
          late_notice: true, out_of_period: true, urgent: true, converted_at: at, on_hold_since: at, assigned_to: handler.userId,
          confirmed_category: 'bias_claim', narrative: { ...claim.narrative, harmDescription: 'A lost motion' },
          coverage: { inForce: true, withinPeriod: false, withinRetro: 'not_met', triggered: ['error_remediation'], reservationOfRights: true },
          reserve_cents: 12_345_678_901, investigation: { ...claim.investigation, forensicVendor: 'Kroll' },
          response: { arcaControlsDefense: true, counselAssigned: 'Counsel', approvedCosts: [{ description: 'Experts', amountCents: 100 }] },
          settlement: { indemnityCents: 1, defenseCents: 2, firstPartyCents: 3 },
          payable: { payableCents: 6, payee: 'Smith & Co', retentionCents: 0, retentionNote: 'None', overLimitNote: null }, outcome: 'Paid',
          loss_lessons: 'Check citations', resolved_at: at, closed_at: at, closes_on: '2027-03-01', review_reason: 'New facts', review_requested_at: at,
          human_contact_due_at: at, coverage_due_at: at, coverage_paused_at: at, last_update_at: at };
        const changed = await change(claim, { at, patch });
        expect(changed).toEqual({ ...claim, ...patch, updated_at: at, revision: claim.revision + 1, firm_revision: claim.firm_revision + 1 });
        const cleared = await change(changed, { patch: { settlement: null, payable: null, reserve_cents: null, assigned_to: null, on_hold_since: null } });
        expect(cleared).toMatchObject({ settlement: null, payable: null, reserve_cents: null, assigned_to: null, on_hold_since: null, outcome: 'Paid' });
        expect(await repo.get(claim.id)).toEqual(cleared);
      });
    });

    describe('sending the report', () => {
      it('seals the number and the moment, and logs each step with who made it', async () => {
        const sent = await send(await draft());
        expect(sent).toMatchObject({ state: 'triage', reported_at: sent.updated_at, policy_number: firm.policyNumber, revision: 2, firm_revision: 2 });
        expect(sent.case_number).toBe(`ARCA-CLM-2027-${String(seqOf(sent)).padStart(6, '0')}`);
        expect((await repo.bundle(sent.id))!.transitions.map(row => [row.from_state, row.to_state, row.actor_type, row.actor_id, row.at])).toEqual([
          [null, 'draft', 'insured', sent.created_by, sent.created_at], ['draft', 'submitted', 'insured', insured.userId, sent.updated_at],
          ['submitted', 'acknowledged', 'system', null, sent.updated_at], ['acknowledged', 'triage', 'system', null, sent.updated_at]]);
      });
      it('numbers by the year in New York, not in UTC', async () => {
        const last = await change(await draft(), { at: '2027-01-01T04:59:59.000Z', moves: [{ to: 'submitted', by: 'actor', note: null }], patch: sealOf(firm) }, insured);
        const first = await change(await draft(), { at: '2027-01-01T05:00:00.000Z', moves: [{ to: 'submitted', by: 'actor', note: null }], patch: sealOf(firm) }, insured);
        expect([last.case_number!.slice(0, 13), first.case_number!.slice(0, 13)]).toEqual(['ARCA-CLM-2026', 'ARCA-CLM-2027']);
      });
      it('takes one number for two submissions at once, and none for one that is refused', async () => {
        const claim = await draft();
        const both = await Promise.allSettled([send(claim), send(claim)]);
        expect(both.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(both.find(result => result.status === 'rejected')).toMatchObject({ reason: expect.any(ClaimChanged) });
        const sent = (await repo.get(claim.id))!;

        const next = await draft();
        const { policy_id: _policy, ...unsealed } = sealOf(firm);
        await refuses(next, () => send(next, unsealed));
        await refuses(next, () => send(next, sealOf(firm, reportOf({ demand: DEMAND }))));
        // Refused after its number was taken: that move is good, the next one is not.
        await refuses(next, () => change(next, { patch: sealOf(firm), moves: [{ to: 'submitted', by: 'actor', note: null }, { to: 'closed', by: 'system', note: null }] }, insured));
        expect(seqOf(await send(next))).toBe(seqOf(sent) + 1);
      });
      it('takes a report with a demand once the demand has its document', async () => {
        const claim = await draft();
        const seal = sealOf(firm, reportOf({ demand: DEMAND }));
        await refuses(claim, () => send(claim, seal));
        await repo.addDocument(documentOf(claim), 10);
        expect((await send(claim, seal)).state).toBe('triage');
      });
      it('keeps the number and the moment of a circumstance that becomes a claim, which needs the document of its demand', async () => {
        const noted = await change(await draft(), { patch: sealOf(firm), moves: [{ to: 'circumstance_noted', by: 'actor', note: null }] }, insured);
        const convert = () => change(noted, { moves: [{ to: 'submitted', by: 'actor', note: null }, { to: 'acknowledged', by: 'system', note: null },
          { to: 'triage', by: 'system', note: null }], patch: { report: reportOf({ demand: DEMAND }), converted_at: tick() } }, insured);
        await refuses(noted, convert);
        await repo.addDocument(documentOf(noted), 10);
        expect(await convert()).toMatchObject({ state: 'triage', case_seq: noted.case_seq, case_number: noted.case_number, reported_at: noted.reported_at });
      });
      it('leaves a draft withdrawn before it was sent with no number', async () => {
        expect(await move(await draft(), 'withdrawn', insured)).toMatchObject({ state: 'withdrawn', case_seq: null, case_number: null, reported_at: null });
      });
    });

    describe('moves', () => {
      it('makes every move of the table, for the role it names and with the note it asks for', async () => {
        for (const row of CLAIM_MOVES) {
          const label = `${row.from} > ${row.to} by ${row.actor}`;
          let claim = await reach(row.from);
          let actor = actorOf(row.actor);
          if (row.actor === 'operations') {
            claim = await change(claim, { patch: { assigned_to: handler.userId } });
            if (row.role === 'handler') actor = handler;
            else {
              if (isDecision(row.to)) claim = await change(claim, { propose: proposalOf(row.to) }, handler);
              await refuses(claim, async () => change(claim, await movePart(claim, row.to), handler));
              if (isDecision(row.to)) {
                expect((await change(claim, await movePart(claim, row.to), lead)).state, label).toBe(row.to);
                continue;
              }
            }
          }
          if (row.note) {
            const part = await movePart(claim, row.to, ' \n');
            await refuses(claim, () => change(claim, part, actor));
          }
          const moved = await move(claim, row.to, actor);
          expect(moved.state, label).toBe(row.to);
          expect((await repo.bundle(claim.id))!.transitions.at(-1), label).toMatchObject({ from_state: row.from, to_state: row.to,
            actor_type: row.actor, actor_id: actor.userId, note: 'Because' });
        }
      }, 300_000);
      it('refuses every other move, with nothing written', async () => {
        for (const from of CLAIM_STATES) {
          const claim = await reach(from);
          const before = await repo.bundle(claim.id);
          for (const to of CLAIM_STATES) for (const type of CLAIM_ACTOR_TYPES) {
            if (findMove(from, to, type)) continue;
            const part = await movePart(claim, to, 'Because', before);
            if (type === 'insured' && part.endRequest) {
              part.endRequest = { ...part.endRequest, status: 'answered',
                answers: before!.requests.find(request => request.status === 'open')!.items.map(item => ({ itemId: item.id, answer: 'Here' })) };
            }
            if (type !== 'operations') delete part.openRequest;
            await expect(change(claim, part, actorOf(type)), `${from} > ${to} by ${type}`).rejects.toBeInstanceOf(ClaimMoveRefused);
          }
          expect(await repo.bundle(claim.id), from).toEqual(before);
        }
      }, 300_000);
      it('refuses a change made on a claim that changed since, with nothing of it written', async () => {
        const read = await reach('triage');
        const key = uuid(), person = uuid();
        await repo.grantOpsRole(person, 'claims_handler', null, byScript());
        const late = (actor: ClaimActor, revision: number): ClaimChange => ({ claimId: read.id, revision, at: tick(), actor,
          patch: { reserve_cents: 5 }, moves: [{ to: 'coverage_review', by: 'actor', note: null }], openRequest: requestOf('answer'),
          events: [{ id: uuid(), kind: 'note', text: 'Late', data: {} }], messages: { notices: [noticeOf(person, key)], emails: [] } });
        const now = await change(read, { patch: { reserve_cents: 1 } });
        await refuses(now, () => repo.apply(late(lead, read.revision)), ClaimChanged);
        await refuses(now, () => repo.apply(late(insured, read.firm_revision + 1)), ClaimChanged);
        expect((await repo.notices(person, 10)).notices).toEqual([]);
      });
      it('counts for the firm only what the firm can see, and for nobody what the timer marks', async () => {
        let claim = await reach('triage');
        const { revision, firm_revision } = claim;
        claim = await change(claim, { events: [{ id: uuid(), kind: 'note', text: 'Internal', data: {} }], patch: { reserve_cents: 100 } });
        expect(claim).toMatchObject({ revision: revision + 1, firm_revision });
        claim = await change(claim, { patch: { on_hold_since: tick() }, keepRevision: true }, system);
        expect(claim).toMatchObject({ revision: revision + 1, firm_revision, on_hold_since: expect.any(String) });
        // What the firm read before the note still lets it act.
        claim = await repo.apply({ claimId: claim.id, revision: firm_revision, at: tick(), actor: insured, moves: [{ to: 'withdrawn', by: 'actor', note: null }] });
        expect(claim).toMatchObject({ state: 'withdrawn', revision: revision + 2, firm_revision: firm_revision + 1 });
        const asked = await reach('response_active');
        const open = await change(asked, { openRequest: requestOf('answer') });
        expect(open.firm_revision).toBe(asked.firm_revision + 1);
      });
      it('tells the events of a claim in the order they were written', async () => {
        const claim = await reach('triage');
        const events = Array.from({ length: 12 }, (_, index) => ({ id: uuid(), kind: 'note' as const, text: `Note ${index}`, data: { index } }));
        const at = tick();
        await change(claim, { at, events });
        expect((await repo.bundle(claim.id))!.events).toEqual(events.map(event => ({ ...event, claim_id: claim.id, at, actor_id: lead.userId })));
      });
    });

    it('neither sends nor reopens a claim of a deleted organization', async () => {
      const gone = await target.firm();
      const unsent = await draft(gone.orgId), closed = await reach('closed', await send(await draft(gone.orgId), sealOf(gone)));
      const reopen = (claim: ClaimRecord) => change(claim, { moves: [{ to: 'reopened', by: 'actor', note: 'New facts' }, { to: 'triage', by: 'system', note: null }] });
      await target.webapp.markOrganizationDeleted(gone.orgId, tick());
      await refuses(unsent, () => send(unsent, sealOf(gone)));
      await refuses(closed, () => reopen(closed));
      expect((await reopen(await reach('closed'))).state).toBe('triage');
    });

    describe('who acts for ARCA', () => {
      const note = () => ({ events: [{ id: uuid(), kind: 'note' as const, text: 'A note', data: {} }] });
      it('lets a handler take a claim nobody has, for themselves only, and work on no other', async () => {
        const claim = await reach('triage');
        await refuses(claim, () => change(claim, note(), handler));
        await refuses(claim, () => change(claim, { patch: { assigned_to: other.userId } }, handler));
        const taken = await change(claim, { patch: { assigned_to: handler.userId } }, handler);
        await refuses(taken, () => change(taken, note(), other));
        await refuses(taken, () => change(taken, { patch: { assigned_to: other.userId } }, other));
        // Giving it to somebody else, or back to nobody, is the lead's.
        await refuses(taken, () => change(taken, { patch: { assigned_to: other.userId } }, handler));
        await refuses(taken, () => change(taken, { patch: { assigned_to: null } }, handler));
        const given = await change(taken, { ...note(), patch: { assigned_to: other.userId } }, lead);
        await refuses(given, () => change(given, note(), handler));
        expect((await change(given, note(), other)).revision).toBe(given.revision + 1);
      });
      it('stops a person at once when their role is taken away, or was never one that handles claims', async () => {
        const leaver = person('operations');
        await repo.grantOpsRole(leaver.userId, 'claims_handler', lead.userId, byScript());
        await repo.grantOpsRole(leaver.userId, 'underwriter', lead.userId, byScript());
        const claim = await change(await reach('triage'), { patch: { assigned_to: leaver.userId } }, leaver);
        await repo.revokeOpsRole(leaver.userId, 'claims_handler', byScript());
        await refuses(claim, () => change(claim, note(), leaver));
        await refuses(claim, async () => change(claim, await movePart(claim, 'coverage_review'), leaver));
      });
    });

    describe('requests for information', () => {
      it('opens one at a time, by ARCA, and never leaves the claim waiting for nothing', async () => {
        const claim = await reach('triage');
        await refuses(claim, () => change(claim, { moves: [{ to: 'info_requested', by: 'actor', note: null }] }));
        await refuses(claim, () => change(claim, { openRequest: requestOf('answer') }));
        const asking = requestOf('answer', 'document');
        const waiting = await change(claim, { moves: [{ to: 'info_requested', by: 'actor', note: null }], openRequest: asking });
        const [stored] = (await repo.bundle(claim.id))!.requests;
        expect(stored).toEqual({ id: asking.id, claim_id: claim.id, requested_by: lead.userId, requested_at: waiting.updated_at, due_date: '2027-02-01',
          status: 'open', closed_at: null, closed_by: null,
          items: asking.items.map((item, position) => ({ ...item, request_id: asking.id, position, answer: null })) });
        await refuses(waiting, () => change(waiting, { openRequest: requestOf('answer') }));
        await refuses(waiting, () => change(waiting, { moves: [{ to: 'triage', by: 'actor', note: 'Going on' }] }));
        expect((await repo.openRequests()).filter(request => request.claim_id === claim.id)).toEqual([stored]);
      });
      it('ends with every answer and document asked for, from the firm, or closed by ARCA without them', async () => {
        const asking = requestOf('answer', 'document');
        const [question, file] = asking.items as [typeof asking.items[0], typeof asking.items[0]];
        const claim = await change(await reach('triage'), { moves: [{ to: 'info_requested', by: 'actor', note: null }], openRequest: asking });
        const answer = (status: 'answered' | 'closed', ...answers: Array<{ itemId: string; answer: string }>) => ({
          moves: [{ to: 'triage' as const, by: 'actor' as const, note: 'Here' }], endRequest: { id: asking.id, status, answers } });
        const full = answer('answered', { itemId: question.id, answer: 'It was the assistant' });
        await refuses(claim, () => change(claim, full, insured));
        await repo.addDocument(documentOf(claim, { purpose: 'info', item_id: file.id }), 10);
        await refuses(claim, () => change(claim, answer('answered'), insured));
        await refuses(claim, () => change(claim, answer('closed'), insured));
        await refuses(claim, () => change(claim, full, lead));
        await refuses(claim, () => change(claim, { ...full, endRequest: { ...full.endRequest, id: uuid() } }, insured));
        const answered = await change(claim, full, insured);
        expect((await repo.bundle(claim.id))!.requests[0]).toMatchObject({ status: 'answered', closed_at: answered.updated_at, closed_by: insured.userId,
          items: [{ answer: 'It was the assistant' }, { answer: null }] });
        const again = await move(answered, 'info_requested', lead);
        await move(again, 'triage', lead);
        expect((await repo.bundle(claim.id))!.requests.map(request => [request.status, request.closed_by]))
          .toEqual([['answered', insured.userId], ['closed', lead.userId]]);
      });
      it('asks after acceptance without moving the claim, and asks nothing more of one that is withdrawn', async () => {
        const claim = await reach('response_active');
        const asking = requestOf('answer');
        const asked = await change(claim, { openRequest: asking });
        expect(asked.state).toBe('response_active');
        await refuses(asked, () => change(asked, { moves: [{ to: 'settlement_agreed', by: 'actor', note: null }] }));
        const answered = await change(asked, { endRequest: { id: asking.id, status: 'answered', answers: [{ itemId: asking.items[0]!.id, answer: 'Yes' }] } }, insured);
        expect(answered.state).toBe('response_active');
        const withdrawn = await move(await reach('info_requested'), 'withdrawn', insured);
        expect((await repo.bundle(withdrawn.id))!.requests).toMatchObject([{ status: 'closed', closed_by: insured.userId, closed_at: withdrawn.updated_at }]);
      });
    });

    describe('decisions', () => {
      it('are proposed once, returned with a note or approved by a lead, and say when one person did both', async () => {
        let claim = await change(await reach('decision_pending'), { patch: { assigned_to: handler.userId } });
        const first = proposalOf('denied'), second = proposalOf('partial');
        claim = await change(claim, { propose: first }, handler);
        await refuses(claim, () => change(claim, { propose: second }, handler));
        const approve = (proposalId: string, to: ClaimState = 'denied') => ({ review: { proposalId, status: 'approved' as const, note: null },
          moves: [{ to, by: 'actor' as const, note: null }] });
        await refuses(claim, () => change(claim, approve(first.id), handler));
        await refuses(claim, () => change(claim, approve(first.id, 'accepted')));
        await refuses(claim, () => change(claim, { review: approve(first.id).review }));
        await refuses(claim, () => change(claim, { moves: approve(first.id).moves }));
        claim = await change(claim, { review: { proposalId: first.id, status: 'returned', note: 'Say why' } });
        await refuses(claim, () => change(claim, approve(first.id)));
        claim = await change(claim, { propose: second });
        claim = await change(claim, approve(second.id, 'partial'));
        const { proposals, transitions } = (await repo.bundle(claim.id))!;
        expect(proposals).toEqual([
          { ...first, claim_id: claim.id, proposed_by: handler.userId, proposed_at: expect.any(String), status: 'returned', reviewed_by: lead.userId,
            reviewed_at: expect.any(String), self_approved: false, review_note: 'Say why' },
          { ...second, claim_id: claim.id, proposed_by: lead.userId, proposed_at: expect.any(String), status: 'approved', reviewed_by: lead.userId,
            reviewed_at: claim.updated_at, self_approved: true, review_note: null }]);
        expect(transitions.at(-1)).toMatchObject({ to_state: 'partial', proposed_by: lead.userId, approved_by: lead.userId, self_approved: true });
      });
      it('say when two people did them, and are proposed only while the claim waits for one', async () => {
        const early = await reach('triage');
        await refuses(early, () => change(early, { propose: proposalOf() }));
        let claim = await change(await reach('decision_pending'), { patch: { assigned_to: handler.userId } });
        const proposal = proposalOf('accepted');
        await refuses(claim, () => change(claim, { propose: proposal }, insured));
        claim = await change(claim, { propose: proposal }, handler);
        await change(claim, { review: { proposalId: proposal.id, status: 'approved', note: null }, moves: [{ to: 'accepted', by: 'actor', note: null }] });
        const { proposals, transitions } = (await repo.bundle(claim.id))!;
        expect(proposals[0]!.self_approved).toBe(false);
        expect(transitions.at(-1)).toMatchObject({ proposed_by: handler.userId, approved_by: lead.userId, self_approved: false });
      });
    });

    describe('documents', () => {
      it('takes ten in the report and ten more in a request, and refuses the eleventh of each', async () => {
        const claim = await draft();
        const stored = documentOf(claim);
        expect(await repo.addDocument(stored, 10)).toEqual(stored);
        for (let i = 1; i < 9; i++) await repo.addDocument(documentOf(claim), 10);
        // The last place, for two at once.
        const last = await Promise.allSettled([repo.addDocument(documentOf(claim), 10), repo.addDocument(documentOf(claim), 10)]);
        expect(last.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(last.find(result => result.status === 'rejected')).toMatchObject({ reason: expect.any(ClaimDocumentLimit) });
        const asking = requestOf('document', 'document');
        const waiting = await change(await send(claim), { moves: [{ to: 'info_requested', by: 'actor', note: null }], openRequest: asking });
        // The ten are of the request, whatever item they answer.
        for (let i = 0; i < 10; i++) await repo.addDocument(documentOf(waiting, { purpose: 'info', item_id: asking.items[i % 2]!.id }), 10);
        await refuses(waiting, () => repo.addDocument(documentOf(waiting, { purpose: 'info', item_id: asking.items[0]!.id }), 10), ClaimDocumentLimit);
        expect((await repo.bundle(claim.id))!.documents).toHaveLength(20);
        expect(await repo.get(claim.id)).toEqual(waiting);
      });
      it('keeps a place of a request for each document still missing', async () => {
        const asking = requestOf('document', 'document', 'answer', 'document');
        const waiting = await change(await send(await draft()), { moves: [{ to: 'info_requested', by: 'actor', note: null }], openRequest: asking });
        const upload = (item: number) => repo.addDocument(documentOf(waiting, { purpose: 'info', item_id: asking.items[item]!.id }), 10);
        for (let i = 0; i < 8; i++) await upload(0);
        await refuses(waiting, () => upload(0), ClaimDocumentLimit);
        await upload(1);
        await refuses(waiting, () => upload(0), ClaimDocumentLimit);
        await upload(3);
        await refuses(waiting, () => upload(3), ClaimDocumentLimit);
      });
      it('counts the files of the report, those since it was sent and those of ARCA each apart', async () => {
        const claim = await draft();
        const byFirm = () => repo.addDocument(documentOf(claim), 10);
        const byArca = () => repo.addDocument(documentOf(claim, { uploaded_by: lead.userId, uploaded_by_type: 'operations' }), 10);
        for (let i = 0; i < 10; i++) await byFirm();
        await refuses(claim, byFirm, ClaimDocumentLimit);
        const noted = await change(claim, { patch: sealOf(firm), moves: [{ to: 'circumstance_noted', by: 'actor', note: null }] }, insured);
        for (let i = 0; i < ARCA_DEMAND_FILES_MAX; i++) await byArca();
        await refuses(noted, byArca, ClaimDocumentLimit);
        for (let i = 0; i < 10; i++) await byFirm();
        await refuses(noted, byFirm, ClaimDocumentLimit);
        expect((await repo.bundle(claim.id))!.documents).toHaveLength(ARCA_DEMAND_FILES_MAX + 20);
      });
      it('takes one only where something asks for it', async () => {
        const asking = requestOf('answer', 'document');
        const waiting = await change(await reach('triage'), { moves: [{ to: 'info_requested', by: 'actor', note: null }], openRequest: asking });
        const [question, file] = asking.items.map(item => item.id) as [string, string];
        const elsewhere = await reach('triage');
        await refuses(waiting, () => repo.addDocument(documentOf(waiting, { purpose: 'info', item_id: question }), 10));
        await refuses(waiting, () => repo.addDocument(documentOf(waiting, { purpose: 'info', item_id: null }), 10));
        await refuses(waiting, () => repo.addDocument(documentOf(waiting, { purpose: 'demand', item_id: file }), 10));
        await refuses(elsewhere, () => repo.addDocument(documentOf(elsewhere, { purpose: 'info', item_id: file }), 10));
        const done = await move(waiting, 'triage', lead);
        await refuses(done, () => repo.addDocument(documentOf(done, { purpose: 'info', item_id: file }), 10));
        for (const state of ['withdrawn', 'closed'] as const) {
          const ended = await reach(state);
          await refuses(ended, () => repo.addDocument(documentOf(ended), 10));
        }
        await expect(repo.addDocument(documentOf(draftOf(firm.orgId)), 10)).rejects.toThrow('Claim not found');
      });
      it('lets one go only while the claim is a draft, and keeps who opened it', async () => {
        const claim = await draft();
        const [kept, gone] = [documentOf(claim), documentOf(claim)];
        for (const document of [kept, gone]) await repo.addDocument(document, 10);
        const access = (document: ClaimDocumentRecord, claimId = claim.id) => ({ id: uuid(), claim_id: claimId, document_id: document.id,
          user_id: insured.userId, actor_type: 'insured' as const, at: tick() });
        await repo.logDocumentAccess(access(gone));
        await expect(repo.logDocumentAccess(access(gone, (await draft()).id))).rejects.toThrow('Document not found');
        expect(await repo.removeDraftDocument((await draft()).id, gone.id)).toBeNull();
        expect(await repo.removeDraftDocument(claim.id, gone.id)).toEqual(gone);
        expect(await repo.removeDraftDocument(claim.id, gone.id)).toBeNull();
        await expect(repo.logDocumentAccess(access(gone))).rejects.toThrow('Document not found');
        const sent = await send(claim);
        await refuses(sent, () => repo.removeDraftDocument(claim.id, kept.id));
      });
      it('lists for the purge the files of claims that ended before a moment, oldest first, until they are marked', async () => {
        const end = async (closedAt: string, policyEnds = '2019-06-01') => {
          const claim = await send(await draft(), { ...sealOf(firm), policy_effective_to: policyEnds });
          for (let i = 0; i < 2; i++) await repo.addDocument(documentOf(claim), 10);
          return change(claim, { moves: [{ to: 'withdrawn', by: 'actor', note: null }], patch: { closed_at: closedAt } }, insured);
        };
        const later = await end('2020-01-02T00:00:00.000Z'), sooner = await end('2020-01-01T00:00:00.000Z');
        const open = await reach('triage');
        await repo.addDocument(documentOf(open), 10);
        const due = await repo.documentsOfClosedBefore('2020-01-02T00:00:00.001Z', 10);
        expect(due.map(row => row.claim.id)).toEqual([sooner.id, sooner.id, later.id, later.id]);
        expect(due[0]!.document).toEqual((await repo.bundle(sooner.id))!.documents[0]);
        expect((await repo.documentsOfClosedBefore('2020-01-02T00:00:00.000Z', 10)).map(row => row.claim.id)).toEqual([sooner.id, sooner.id]);
        expect(await repo.documentsOfClosedBefore('2020-01-02T00:00:00.001Z', 1)).toEqual([due[0]]);
        const at = tick();
        await repo.markDocumentPurged(due[0]!.document.id, at);
        await repo.markDocumentPurged(due[0]!.document.id, tick());
        expect((await repo.bundle(sooner.id))!.documents.map(document => document.purged_at)).toEqual([at, null]);
        for (const { document } of due) await repo.markDocumentPurged(document.id, at);
        expect(await repo.documentsOfClosedBefore('2020-01-02T00:00:00.001Z', 10)).toEqual([]);
      });
      it('counts the period of a claim from the end of its policy too, and that of a report never sent from its last change', async () => {
        const before = '2016-03-02T04:59:59.000Z', old = '2016-01-01T00:00:00.000Z';
        const ended = async (policyEnds: string) => {
          const claim = await send(await draft(), { ...sealOf(firm), policy_effective_to: policyEnds });
          await repo.addDocument(documentOf(claim), 10);
          return change(claim, { moves: [{ to: 'withdrawn', by: 'actor', note: null }], patch: { closed_at: old } }, insured);
        };
        const unsent = async (updatedAt: string, ...uploads: string[]) => {
          const claim = await repo.create(draftOf(firm.orgId, { created_at: old, updated_at: updatedAt }));
          for (const uploaded_at of uploads) await repo.addDocument(documentOf(claim, { uploaded_at }), 10);
          return claim;
        };
        // The moment asked for is still the first of March in New York.
        const over = await ended('2016-02-29');
        await ended('2016-03-01');
        const dropped = await change(await unsent(old, old), { moves: [{ to: 'withdrawn', by: 'actor', note: null }], patch: { closed_at: plus(old, 1) } }, insured);
        const left = await unsent(plus(old, 2), old);
        await unsent(before, old);
        // Still being written: a file of it is new, though the rest is not.
        await unsent(old, old, before);
        const due = await repo.documentsOfClosedBefore(before, 10);
        expect(due.map(row => row.claim.id)).toEqual([over.id, dropped.id, left.id]);
        expect(await repo.documentsOfClosedBefore(before, 2)).toEqual(due.slice(0, 2));
        for (const { document } of due) await repo.markDocumentPurged(document.id, tick());
        // A report whose file is gone needs it again.
        await refuses(left, () => send(left, sealOf(firm, reportOf({ demand: DEMAND }))));
        await repo.addDocument(documentOf(left), 10);
        expect((await send(left, sealOf(firm, reportOf({ demand: DEMAND })))).state).toBe('triage');
      });
    });

    describe('messages', () => {
      const staffed = async () => {
        const userId = uuid();
        await repo.grantOpsRole(userId, 'claims_handler', null, byScript());
        return userId;
      };
      it('tells each thing once, whether it comes with a change, by itself or twice together', async () => {
        const claim = await reach('triage');
        const person = await staffed(), notice = noticeOf(person), email = { ...emailOf(), dedupe_key: notice.dedupe_key };
        const twice = () => ({ notices: [notice, { ...notice, id: uuid() }], emails: [email, { ...email, id: uuid() }] });
        const at = '2019-01-01T00:00:00.000Z';
        await change(claim, { at, messages: twice() });
        await repo.enqueue(claim.id, { notices: [{ ...notice, id: uuid() }], emails: [{ ...email, id: uuid() }] }, at);
        expect(await repo.notices(person, 10)).toEqual({ unread: 1,
          notices: [{ ...notice, claim_id: claim.id, created_at: at, read_at: null, case_number: claim.case_number }] });
        expect(await repo.leaseEmails(at, '2019-01-01T00:05:00.000Z', 10)).toEqual([{ ...email, claim_id: claim.id, created_at: at, attempts: 1,
          next_attempt_at: '2019-01-01T00:05:00.000Z', sent_at: null, failed_at: null, case_number: claim.case_number }]);
        await repo.settleEmail(email.id, { sentAt: at });
        await expect(repo.enqueue(uuid(), twice(), at)).rejects.toThrow('Claim not found');
      });
      it('gives a due email to one caller at a time, oldest first, until it is sent or given up', async () => {
        const claim = await reach('triage');
        const at = '2018-01-01T00:00:00.000Z';
        const emails = [emailOf(), emailOf(), emailOf()];
        for (const [index, email] of emails.entries()) await repo.enqueue(claim.id, { notices: [], emails: [email] }, plus(at, index));
        const [first, second, third] = emails.map(email => email.id) as [string, string, string];
        const lease = async (now: string, limit = 10) => (await repo.leaseEmails(now, plus(now, 60), limit)).map(email => email.id);
        expect(await lease(plus(at, -1))).toEqual([]);
        const both = await Promise.all([lease(plus(at, 1), 1), lease(plus(at, 1), 1)]);
        expect(both.flat().sort()).toEqual([first, second].sort());
        expect(await lease(plus(at, 3))).toEqual([third]);
        // Nobody settled the first two: they are due again when their time runs out.
        expect(await lease(plus(at, 61))).toHaveLength(2);
        await repo.settleEmail(first, { sentAt: plus(at, 62) });
        await repo.settleEmail(first, { retryAt: at });
        await repo.settleEmail(second, { failedAt: plus(at, 62) });
        await repo.settleEmail(third, { retryAt: plus(at, 100) });
        expect(await lease(plus(at, 99))).toEqual([]);
        const [again] = await repo.leaseEmails(plus(at, 100), plus(at, 200), 10);
        expect(again).toMatchObject({ id: third, attempts: 2, sent_at: null, failed_at: null });
        await repo.settleEmail(third, { sentAt: plus(at, 101) });
        await repo.settleEmail(uuid(), { sentAt: at });
        expect(await lease(plus(at, 10_000))).toEqual([]);
      });
      it('lists a person their own notices, newest first, counts all the unread, and marks only theirs', async () => {
        const claim = await reach('triage');
        const [person, stranger] = [await staffed(), await staffed()];
        await target.webapp.addMember({ org_id: firm.orgId, user_id: person, role: 'member', invited_by: null, created_at: tick() });
        const base = tick();
        const mine = [noticeOf(person), { ...noticeOf(person), org_id: firm.orgId, kind: 'info_reminder' as const, due_date: '2027-02-01' },
          { ...noticeOf(person), kind: 'target_missed' as const, clock: 'coverage_position' as const }];
        for (const [index, notice] of mine.entries()) await repo.enqueue(claim.id, { notices: [notice, noticeOf(stranger)], emails: [] }, plus(base, index));
        const [oldest, middle, newest] = mine.map(notice => notice.id) as [string, string, string];
        const page = await repo.notices(person, 2);
        expect(page).toMatchObject({ unread: 3, notices: [{ ...mine[2], created_at: plus(base, 2) }, mine[1]] });
        expect(page.notices).toHaveLength(2);
        const at = tick();
        await repo.readNotices(stranger, { ids: [oldest, newest] }, at);
        expect((await repo.notices(person, 10)).unread).toBe(3);
        await repo.readNotices(person, { ids: [newest, uuid()] }, at);
        await repo.readNotices(person, { upTo: base }, plus(at, 5));
        await repo.readNotices(person, { upTo: base }, plus(at, 9));
        expect((await repo.notices(person, 10)).notices.map(notice => [notice.id, notice.read_at])).toEqual([[newest, at], [middle, null], [oldest, plus(at, 5)]]);
        expect((await repo.notices(stranger, 10)).unread).toBe(3);
      });
      it('lists and counts only what the person may still see: their organizations that live, and ARCA\'s while they hold a role over claims', async () => {
        const claim = await reach('triage'), left = await target.firm(), deleted = await target.firm(), kept = await target.firm();
        const person = await staffed(), owner = uuid();
        for (const { orgId } of [left, deleted, kept]) {
          await target.webapp.addMember({ org_id: orgId, user_id: owner, role: 'owner', invited_by: null, created_at: tick() });
          await target.webapp.addMember({ org_id: orgId, user_id: person, role: 'admin', invited_by: null, created_at: tick() });
        }
        const notices = [noticeOf(person), ...[kept, deleted, left].map(({ orgId }) => ({ ...noticeOf(person), org_id: orgId }))];
        const [arca, ofKept, ofDeleted, ofLeft] = notices.map(notice => notice.id) as [string, string, string, string];
        const base = tick();
        for (const [index, notice] of notices.entries()) await repo.enqueue(claim.id, { notices: [notice], emails: [] }, plus(base, index));
        const sees = async (limit = 10) => {
          const page = await repo.notices(person, limit);
          return [page.unread, ...page.notices.map(notice => notice.id)];
        };
        expect(await sees()).toEqual([4, ofLeft, ofDeleted, ofKept, arca]);
        await target.webapp.removeMember(left.orgId, person, { actorUserId: owner, actorRole: 'owner', audit: { actor_kind: 'member', actor_user_id: owner }, at: tick() });
        await target.webapp.markOrganizationDeleted(deleted.orgId, tick());
        // What is hidden takes no place in a page.
        expect(await sees(1)).toEqual([2, ofKept]);
        expect(await sees()).toEqual([2, ofKept, arca]);
        await repo.revokeOpsRole(person, 'claims_handler', byScript());
        await repo.grantOpsRole(person, 'underwriter', null, byScript());
        expect(await sees()).toEqual([1, ofKept]);
        await repo.readNotices(person, { ids: [ofLeft, arca] }, tick());
        expect(await sees()).toEqual([1, ofKept]);
        await repo.readNotices(person, { upTo: plus(base, 10) }, tick());
        expect(await sees()).toEqual([0, ofKept]);
        await repo.grantOpsRole(person, 'claims_lead', null, byScript());
        expect(await sees()).toEqual([0, ofKept, arca]);
      });
    });

    describe('lists', () => {
      it('sorts claims in their queues, newest first, a page at a time', async () => {
        const claims = new Map<ClaimState, ClaimRecord>();
        for (const state of ['draft', 'circumstance_noted', 'triage', 'denied', 'closed', 'withdrawn'] as const) claims.set(state, await reach(state));
        const unsent = await move(await draft(), 'withdrawn', insured);
        for (const state of ['circumstance_noted', 'triage'] as const) {
          claims.set(state, await change(claims.get(state)!, { patch: { assigned_to: handler.userId } }));
        }
        const ids = new Set([...claims.values(), unsent].map(claim => claim.id));
        const found = async (query: Parameters<ClaimsRepository['queue']>[0]) => {
          const page = await repo.queue(query);
          expect(page.map(seqOf)).toEqual(page.map(seqOf).sort((a, b) => b - a));
          return page.filter(claim => ids.has(claim.id)).map(claim => claim.state);
        };
        const page = { before: null, limit: 100 };
        expect(await found({ queue: 'open', ...page })).toEqual(['denied', 'triage']);
        expect(await found({ queue: 'unassigned', ...page })).toEqual(['denied']);
        expect(await found({ queue: 'mine', userId: handler.userId, ...page })).toEqual(['triage', 'circumstance_noted']);
        expect(await found({ queue: 'circumstances', ...page })).toEqual(['circumstance_noted']);
        expect((await found({ queue: 'closed', ...page })).sort()).toEqual(['closed']);
        const [newest] = await repo.queue({ queue: 'open', before: null, limit: 1 });
        expect(newest).toEqual(claims.get('denied'));
        expect((await repo.queue({ queue: 'open', before: seqOf(newest!), limit: 1 }))[0]!.id).toBe(claims.get('triage')!.id);
      });
      it('gives the exposure of every claim with a number and nothing else of it', async () => {
        const sent = await change(await reach('triage'), { patch: { reserve_cents: 700, settlement: { indemnityCents: 5, defenseCents: 0, firstPartyCents: 0 } } });
        const unsent = await draft();
        const rows = await repo.exposure();
        expect(rows[0]).toEqual({ case_number: sent.case_number, policy_number: firm.policyNumber, reported_at: sent.reported_at, state: 'triage',
          reserve_cents: 700, settlement: { indemnityCents: 5, defenseCents: 0, firstPartyCents: 0 } });
        expect(rows.every(row => row.case_number !== null)).toBe(true);
        expect((await repo.openClaims()).map(claim => claim.id)).not.toContain(unsent.id);
      });
      it('tells the claims of one organization from another’s, newest first, each with its open request', async () => {
        const mine = await target.firm(), theirs = await target.firm();
        const old = await send(await draft(mine.orgId), sealOf(mine));
        const asking = requestOf('answer', 'document');
        const waiting = await change(old, { moves: [{ to: 'info_requested', by: 'actor', note: null }], openRequest: asking });
        const young = await draft(mine.orgId);
        const listed = await repo.listByOrg(mine.orgId);
        expect(listed).toEqual([{ claim: young, openRequest: null }, { claim: waiting, openRequest: (await repo.bundle(old.id))!.requests[0] }]);
        expect(await repo.listByOrg(theirs.orgId)).toEqual([]);
        expect([await repo.hasOpenClaim(mine.orgId), await repo.hasOpenClaim(theirs.orgId)]).toEqual([true, false]);
        await draft(theirs.orgId);
        expect(await repo.hasOpenClaim(theirs.orgId)).toBe(false);
        await move(waiting, 'withdrawn', insured);
        expect(await repo.hasOpenClaim(mine.orgId)).toBe(false);
        expect((await repo.listByOrg(mine.orgId))[1]!.openRequest).toBeNull();
      });
      it('lists as open exactly the claims whose state is', async () => {
        const claims = [];
        for (const state of CLAIM_STATES) claims.push(await reach(state));
        const open = new Set((await repo.openClaims()).map(claim => claim.id));
        expect(claims.filter(claim => open.has(claim.id)).map(claim => claim.state)).toEqual(CLAIM_STATES.filter(isOpen));
      }, 60_000);
    });

    describe('settings and roles', () => {
      it('tells the admins of an organization only once it asks for it', async () => {
        const { orgId } = await target.firm();
        expect(await repo.settings(orgId)).toEqual({ notify_admins: false });
        await repo.setSettings(orgId, { notify_admins: true }, tick());
        expect(await repo.settings(orgId)).toEqual({ notify_admins: true });
        await repo.setSettings(orgId, { notify_admins: false }, tick());
        expect(await repo.settings(orgId)).toEqual({ notify_admins: false });
      });
      it('gives and takes a role once, each time audited with no organization', async () => {
        const person = uuid();
        const audit = { actor: { actor_kind: 'platform' as const, actor_user_id: lead.userId }, at: tick() };
        expect(await repo.grantOpsRole(person, 'underwriter', lead.userId, audit)).toBe(true);
        expect(await repo.grantOpsRole(person, 'underwriter', null, audit)).toBe(false);
        expect(await repo.grantOpsRole(person, 'claims_lead', null, audit)).toBe(true);
        expect(await repo.opsRoles(person)).toEqual(['claims_lead', 'underwriter']);
        expect(await repo.opsHolders('underwriter')).toContain(person);
        expect(await repo.opsHolders('claims_handler')).not.toContain(person);
        const later = { ...audit, at: tick() };
        expect(await repo.revokeOpsRole(person, 'underwriter', later)).toBe(true);
        expect(await repo.revokeOpsRole(person, 'underwriter', later)).toBe(false);
        expect(await repo.opsRoles(person)).toEqual(['claims_lead']);
        const rows = (await target.webapp.listAllAudit({ limit: 500 })).filter(row => row.target === person).reverse();
        expect(rows.map(({ action, org_id, actor_kind, actor_user_id, data }) => [action, org_id, actor_kind, actor_user_id, data])).toEqual([
          ['ops_role.granted', null, 'platform', lead.userId, { role: 'underwriter' }], ['ops_role.granted', null, 'platform', lead.userId, { role: 'claims_lead' }],
          ['ops_role.revoked', null, 'platform', lead.userId, { role: 'underwriter' }]]);
      });
    });
  });
}
