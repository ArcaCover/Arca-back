import { randomUUID } from 'node:crypto';
import { can, EMPTY_FNOL, FnolSubmission, type AnswerInfoRequest, type ClaimReviewRequest, type ClaimRevisionRequest, type ClaimSettings,
  type ConvertCircumstanceRequest, type InsuredClaimAction, type InsuredClaimList, type InsuredClaimView, type Permission, type Role,
  type SaveFnolRequest } from '@arca/contracts';
import type { PolicyRecord } from '../assessment/repository.js';
import { WindowLimiter } from '../http/rate-limit.js';
import type { AppUser } from '../webapp/auth.js';
import { asUuid, timestampOf } from '../webapp/common.js';
import { fail, WebappFailure } from '../webapp/failure.js';
import type { OrganizationRecord } from '../webapp/types.js';
import { newYorkDay } from './calendar.js';
import { CLAIMS_CONFIG } from './config.js';
import { claimChanged, refuse } from './failure.js';
import { claimSummary, claimView, firmActions, isUnsent, openRequestOf } from './firm-view.js';
import { conversion, movePatch, policyForReport, submission } from './lifecycle.js';
import { joinMessages } from './messenger.js';
import type { ClaimsDeps } from './services.js';
import { ClaimChanged, ClaimMoveRefused, type ClaimBundle, type ClaimChange, type ClaimMessages, type ClaimRecord } from './types.js';

const DAY_MS = 24 * 3_600_000;
/** In the firm's words: what the store says of a refused move names internal states. */
const REFUSED: Readonly<Record<InsuredClaimAction, string>> = {
  edit: 'This claim is no longer a draft', submit: 'This claim is no longer a draft',
  answer_info: 'ARCA is not waiting for information on this claim', convert: 'Only a logged circumstance can become a claim',
  request_review: 'A review can be requested once, within the days given after a claim is not covered',
  withdraw: 'This claim can no longer be withdrawn',
};
/** `fields` are paths of the report, so the form can mark each one. */
const incomplete = (fields: readonly string[]) => refuse('claim_incomplete', `Missing or not valid: ${[...new Set(fields)].join(', ')}`);
const hasDemandFile = (bundle: ClaimBundle) => bundle.documents.some(document => document.purpose === 'demand' && document.purged_at === null);
const dayProblems = (today: string, days: Record<string, string | null>) =>
  Object.entries(days).filter(([, day]) => day !== null && day > today).map(([field]) => `${field} (after today)`);

/** An empty draft, with everything a case holds still blank. */
export function newClaim(orgId: string, userId: string, at: string): ClaimRecord {
  return { id: randomUUID(), org_id: orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1, firm_revision: 1, created_by: userId,
    created_at: at, updated_at: at, report: structuredClone(EMPTY_FNOL), case_seq: null, case_number: null, reported_at: null, policy_id: null,
    policy_number: null, policy_effective_from: null, policy_effective_to: null, policy_limit_cents: null, insured_name: null,
    days_since_awareness: null, late_notice: false, out_of_period: false, reporting_ends_on: null, converted_at: null, urgent: false,
    on_hold_since: null, assigned_to: null, confirmed_category: null,
    narrative: { incidentDescription: '', aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' },
    coverage: { inForce: null, withinPeriod: null, withinRetro: null, triggered: [], reservationOfRights: false }, reserve_cents: null,
    investigation: { causation: { system: '', input: '', output: '', howUsed: '', reviewProcess: '', linkToHarm: '' }, forensicVendor: null },
    response: { arcaControlsDefense: false, counselAssigned: null, approvedCosts: [] }, settlement: null, payable: null, outcome: null,
    loss_lessons: null, resolved_at: null, closed_at: null, closes_on: null, review_reason: null, review_requested_at: null,
    human_contact_due_at: null, coverage_due_at: null, coverage_paused_at: null, last_update_at: at };
}

/**
 * What a firm does with its claims (DN-15 §4, §5). Every write answers the claim as the person may see it afterwards. None of it asks
 * for paid access: a firm whose policy just ended still has to be able to report.
 */
export class FirmClaimsService {
  private readonly limiter: WindowLimiter;
  constructor(protected readonly deps: ClaimsDeps) { this.limiter = new WindowLimiter(DAY_MS, deps.clock); }
  /** Forgets the drafts and reports of the last day. The debug reset uses it; production never calls it. */
  clearLimits(): void { this.limiter.clear(); }

  async list(user: AppUser, orgId: string): Promise<InsuredClaimList> {
    const { org, role } = await this.deps.orgAccess.authorize(user, orgId, 'org.read', { payment: false });
    const [rows, canOpen] = await Promise.all([this.deps.claims.listByOrg(org.id),
      can(role, 'claims.open') && this.policy(org.id).then(policy => policy !== null)]);
    return { canOpen, claims: rows.filter(({ claim }) => !isUnsent(claim) || can(role, 'claims.read_detail'))
      .map(({ claim, openRequest }) => claimSummary(claim, openRequest, role)) };
  }

  async create(user: AppUser, orgId: string): Promise<InsuredClaimView> {
    const { org, role } = await this.deps.orgAccess.authorize(user, orgId, 'claims.open', { payment: false });
    await this.requirePolicy(org.id);
    this.limit(`drafts:${org.id}`, CLAIMS_CONFIG.draftsPerDay);
    const claim = await this.deps.claims.create(newClaim(org.id, user.userId, timestampOf(this.deps.clock)));
    return this.read(user, org.id, role, claim.id);
  }

  async view(user: AppUser, orgId: string, claimId: string): Promise<InsuredClaimView> {
    const { org, role } = await this.deps.orgAccess.authorize(user, orgId, 'org.read', { payment: false });
    return this.read(user, org.id, role, claimId);
  }

  async save(user: AppUser, orgId: string, claimId: string, { revision, report }: SaveFnolRequest): Promise<InsuredClaimView> {
    return this.write(user, orgId, claimId, revision, 'claims.open', 'edit', async () => ({ patch: { report } }));
  }

  async submit(user: AppUser, orgId: string, claimId: string, { revision }: ClaimRevisionRequest): Promise<InsuredClaimView> {
    return this.write(user, orgId, claimId, revision, 'claims.open', 'submit', async (bundle, org, now) => {
      const policy = await this.requirePolicy(org.id);
      const { claim } = bundle;
      const parsed = FnolSubmission.safeParse(claim.report);
      const problems = [...(parsed.success ? [] : parsed.error.issues.map(issue => issue.path.join('.'))),
        ...dayProblems(newYorkDay(now), { awarenessDate: claim.report.awarenessDate, 'demand.receivedDate': claim.report.demand.receivedDate }),
        ...(claim.report.demand.exists && !hasDemandFile(bundle) ? ['demand.documents'] : [])];
      if (!parsed.success || problems.length) throw incomplete(problems);
      // Counted only once it can be sent: correcting a report spends nothing.
      this.limit(`reports:${org.id}`, CLAIMS_CONFIG.reportsPerDay);
      const change = submission(claim, parsed.data, policy, org.name, now);
      const sent: ClaimRecord = { ...claim, ...change.patch };
      const noted = change.moves!.at(-1)!.to === 'circumstance_noted';
      return { ...change, messages: await (noted ? this.circumstanceLogged(sent) : this.received(sent)) };
    });
  }

  async withdraw(user: AppUser, orgId: string, claimId: string, { revision }: ClaimRevisionRequest): Promise<InsuredClaimView> {
    return this.write(user, orgId, claimId, revision, 'claims.withdraw', 'withdraw', async ({ claim }, _org, now) =>
      ({ moves: [{ to: 'withdrawn', by: 'actor', note: null }], patch: movePatch(claim, ['withdrawn'], now) }));
  }

  async convert(user: AppUser, orgId: string, claimId: string,
    { revision, demand, deadlines }: ConvertCircumstanceRequest): Promise<InsuredClaimView> {
    return this.write(user, orgId, claimId, revision, 'claims.open', 'convert', async (bundle, _org, now) => {
      const problems = [...dayProblems(newYorkDay(now), { 'demand.receivedDate': demand.receivedDate }),
        ...(hasDemandFile(bundle) ? [] : ['demand.documents'])];
      if (problems.length) throw incomplete(problems);
      const change = conversion(bundle.claim, demand, deadlines, now);
      return { ...change, messages: await this.received({ ...bundle.claim, ...change.patch }) };
    });
  }

  /** After acceptance the claim stays where it is; anywhere else it goes back to triage. */
  async answerInfo(user: AppUser, orgId: string, claimId: string, { revision, requestId, answers }: AnswerInfoRequest): Promise<InsuredClaimView> {
    return this.write(user, orgId, claimId, revision, 'claims.contribute', 'answer_info', async (bundle, _org, now) => {
      const request = openRequestOf(bundle)!;
      if (request.id !== requestId) throw refuse('claim_move_refused', 'That request is no longer open');
      const given = new Set(answers.map(answer => answer.itemId));
      const missing = request.items.flatMap((item, index) => (item.kind === 'answer' ? given.delete(item.id)
        : bundle.documents.some(document => document.item_id === item.id)) ? [] : [`item ${index + 1}`]);
      if (missing.length) throw incomplete(missing);
      if (given.size) throw fail('invalid_request', 'An answer names no question of this request');
      return { endRequest: { id: request.id, status: 'answered', answers },
        ...(bundle.claim.state === 'info_requested'
          ? { moves: [{ to: 'triage', by: 'actor', note: null }], patch: movePatch(bundle.claim, ['triage'], now) } : {}),
        events: [{ id: randomUUID(), kind: 'info_provided', text: null, data: { requestId: request.id } }],
        messages: await this.deps.messenger.toAssignee(bundle.claim, 'info_provided', request.id) };
    });
  }

  async requestReview(user: AppUser, orgId: string, claimId: string, { revision, reason }: ClaimReviewRequest): Promise<InsuredClaimView> {
    return this.write(user, orgId, claimId, revision, 'claims.open', 'request_review', async ({ claim }, _org, now) => ({
      moves: [{ to: 'triage', by: 'actor', note: null }],
      patch: movePatch(claim, ['triage'], now, { review_reason: reason, review_requested_at: new Date(now).toISOString() }),
      messages: await this.deps.messenger.toAssignee(claim, 'review_requested', String(claim.revision)) }));
  }

  async settings(user: AppUser, orgId: string): Promise<ClaimSettings> {
    const { org } = await this.deps.orgAccess.authorize(user, orgId, 'org.update', { payment: false });
    return { notifyAdmins: (await this.deps.claims.settings(org.id)).notify_admins };
  }
  async updateSettings(user: AppUser, orgId: string, { notifyAdmins }: ClaimSettings): Promise<ClaimSettings> {
    const { org } = await this.deps.orgAccess.authorize(user, orgId, 'org.update', { payment: false });
    await this.deps.claims.setSettings(org.id, { notify_admins: notifyAdmins }, timestampOf(this.deps.clock));
    return { notifyAdmins };
  }

  /**
   * Every write to a claim: the role, the claim, the revision the person read and what their view offers, in that order; only then what
   * the write itself asks for. The store checks the revision and the move again, in one step with the change.
   */
  private async write(user: AppUser, orgId: string, claimId: string, revision: number, permission: Permission, action: InsuredClaimAction,
    decide: (bundle: ClaimBundle, org: OrganizationRecord, now: number) => Promise<Omit<ClaimChange, 'claimId' | 'revision' | 'at' | 'actor'>>) {
    const { org, role } = await this.deps.orgAccess.authorize(user, orgId, permission, { payment: false });
    const bundle = await this.find(org.id, role, claimId);
    const now = this.deps.clock();
    if (bundle.claim.firm_revision !== revision) throw claimChanged();
    const offered = firmActions(bundle.claim, openRequestOf(bundle), role, newYorkDay(now));
    if (!offered.includes(action)) throw refuse('claim_move_refused', REFUSED[action]);
    const change = await decide(bundle, org, now);
    try {
      await this.deps.claims.apply({ ...change, claimId: bundle.claim.id, revision, at: new Date(now).toISOString(),
        actor: { type: 'insured', userId: user.userId } });
    } catch (error) {
      if (error instanceof ClaimChanged) throw claimChanged();
      if (error instanceof ClaimMoveRefused) throw refuse('claim_move_refused', 'This claim does not allow that now; reload it and try again');
      throw error;
    }
    if (change.messages) this.deps.sendSoon();
    return this.read(user, org.id, role, bundle.claim.id);
  }

  /** A claim of another organization, and a report never sent for who cannot read it, are claims that do not exist. */
  private async find(orgId: string, role: Role, claimId: string): Promise<ClaimBundle> {
    const id = asUuid(claimId);
    const bundle = id && await this.deps.claims.bundle(id);
    if (!bundle || bundle.claim.org_id !== orgId || (isUnsent(bundle.claim) && !can(role, 'claims.read_detail'))) {
      throw fail('not_found', 'Claim not found');
    }
    return bundle;
  }
  private async read(user: AppUser, orgId: string, role: Role, claimId: string): Promise<InsuredClaimView> {
    const bundle = await this.find(orgId, role, claimId);
    const senders = can(role, 'claims.read_detail')
      ? new Set(bundle.documents.filter(document => document.uploaded_by_type === 'insured').map(document => document.uploaded_by)) : [];
    const profiles = await Promise.all([...senders].map(id => this.deps.profiles.getProfile(id)));
    const emails = new Map(profiles.flatMap(profile => profile?.email ? [[profile.user_id, profile.email] as const] : []));
    return claimView(bundle, { role, userId: user.userId }, newYorkDay(this.deps.clock()), emails);
  }

  private limit(key: string, max: number): void {
    const { allowed, retryAfter } = this.limiter.check([[key, max]]);
    if (!allowed) throw new WebappFailure('rate_limited', 'Too many claims in the last day; try again later', retryAfter);
  }

  /** Policies that cannot be read are never "no policy": the firm is told to try again, not that it cannot report. */
  private async policy(orgId: string): Promise<PolicyRecord | null> {
    const policies = await this.deps.policies.issuedPolicies(orgId).catch((error: unknown) => {
      console.error('[claims] policies unavailable', orgId, error instanceof Error ? error.name : 'Unknown error');
      throw fail('unavailable', 'Your policies cannot be read right now; try again in a minute');
    });
    return policyForReport(policies, newYorkDay(this.deps.clock()));
  }
  private async requirePolicy(orgId: string): Promise<PolicyRecord> {
    const policy = await this.policy(orgId);
    if (!policy) throw refuse('claim_no_policy', 'Your organization has no issued policy to report a claim under');
    return policy;
  }

  /** `claim` as it is once sent: its contact is told. A circumstance ARCA already gave to someone goes back to them, not to the queue. */
  private async received(claim: ClaimRecord): Promise<ClaimMessages> {
    const { messenger } = this.deps, occurrence = String(claim.revision);
    return joinMessages(...await Promise.all([messenger.toFirm(claim, 'claim_received', occurrence), claim.assigned_to
      ? messenger.toAssignee(claim, 'claim_queued', occurrence) : messenger.toRole('claims_handler', claim, 'claim_queued', occurrence)]));
  }
  /** It has no clocks, so a deadline of a court or a regulator is told to the leads at once (DN-15 §6). */
  private async circumstanceLogged(claim: ClaimRecord): Promise<ClaimMessages> {
    const { messenger } = this.deps, occurrence = String(claim.revision);
    return joinMessages(await messenger.toFirm(claim, 'circumstance_logged', occurrence),
      ...(claim.urgent ? [await messenger.toRole('claims_lead', claim, 'urgent_circumstance', occurrence)] : []));
  }
}
