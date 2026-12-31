import type { OpsClaimCommandRequest, OpsClaimCommandResponse, OpsClaimDetail, OpsClaimExposure, OpsClaimLog, OpsClaimPage, OpsClaimQueue,
  OpsHandlerList } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import { asUuid } from '../webapp/common.js';
import type { OpsStaff } from './access.js';
import { claimChanged, refuse } from './failure.js';
import { availableCommands, canTake, commandChange } from './ops-commands.js';
import { detailView, exposureView, logView, peopleOf, rowView, type PersonOf } from './ops-view.js';
import type { ClaimsDeps } from './services.js';
import { ClaimChanged, ClaimMoveRefused, type ClaimBundle, type ClaimChange } from './types.js';

/** What ARCA does with a claim, behind ClaimsAccess (DN-15 §4, §5). */
export class OpsClaimsService {
  constructor(protected readonly deps: ClaimsDeps) {}

  async queue(user: AppUser, { queue, before, limit }: { queue: OpsClaimQueue; before: number | null; limit: number }): Promise<OpsClaimPage> {
    const { staff: access, claims, clock } = this.deps;
    const staff = await access.requireQueue(user);
    const page = { before, limit: limit + 1 };
    const [found, requests] = await Promise.all([claims.queue(queue === 'mine' ? { queue, userId: staff.userId, ...page } : { queue, ...page }),
      claims.openRequests()]);
    const shown = found.slice(0, limit), person = await this.people(shown.map(claim => claim.assigned_to));
    return { nextBefore: found.length > limit ? shown.at(-1)!.case_seq : null, claims: shown.map(claim =>
      rowView(claim, requests.find(request => request.claim_id === claim.id) ?? null,
        { canOpen: access.canRead(staff, claim), canTake: canTake(claim, staff) }, person, clock())) };
  }
  async exposure(user: AppUser): Promise<OpsClaimExposure> {
    await this.deps.staff.requireExposure(user);
    return { claims: (await this.deps.claims.exposure()).map(exposureView) };
  }
  async handlers(user: AppUser): Promise<OpsHandlerList> {
    await this.deps.staff.requireLead(user);
    const ids = await this.liveHandlers();
    return { handlers: ids.map(await this.people(ids)) };
  }
  async detail(user: AppUser, claimId: string): Promise<OpsClaimDetail> {
    const { staff, claim } = await this.deps.staff.requireContent(user, claimId);
    return this.view(await this.bundle(claim.id), staff);
  }
  async log(user: AppUser, claimId: string): Promise<OpsClaimLog> {
    const { claim } = await this.deps.staff.requireContent(user, claimId);
    const bundle = await this.bundle(claim.id);
    return logView(bundle, await this.people(peopleOf(bundle)));
  }

  /** The case is opened to the person first, then the revision they read, then whether the command is offered, and only then its body. */
  async command(user: AppUser, claimId: string, { revision, command }: OpsClaimCommandRequest): Promise<OpsClaimCommandResponse> {
    const { staff: access, clock, messenger, policies } = this.deps;
    const { staff, claim: { id } } = command.type === 'take' ? await this.openToTake(user, claimId, revision)
      : await access.requireContent(user, claimId);
    const bundle = await this.bundle(id);
    if (bundle.claim.revision !== revision) throw claimChanged();
    const change = await commandChange({ bundle, staff, now: clock(), messenger, policies: () => policies.issuedPolicies(bundle.claim.org_id),
      handlers: () => this.liveHandlers() }, command);
    if (command.type === 'reopen' && await this.orgDeleted(bundle)) {
      throw refuse('claim_move_refused', 'The organization was deleted, so its claims are not reopened');
    }
    await this.apply(change);
    const after = await this.bundle(id);
    // Read again: somebody may have given the case to another person since.
    return { claim: access.canRead(staff, after.claim) ? await this.view(after, staff) : null };
  }

  /**
   * A handler takes a claim nobody has from the row of the queue, without having been able to read it. When somebody else was faster
   * the answer is that it changed, which the queue shows anyway; for anything else, the same refusals as opening it.
   */
  private async openToTake(user: AppUser, claimId: string, revision: number) {
    const staff = await this.deps.staff.requireQueue(user);
    const id = asUuid(claimId), claim = id && await this.deps.claims.get(id);
    if (claim && claim.case_seq !== null && staff.roles.has('claims_handler')) {
      if (claim.revision !== revision) throw claimChanged();
      if (canTake(claim, staff)) return { staff, claim };
    }
    return this.deps.staff.requireContent(user, claimId);
  }
  /** The store checks the revision, the role and the move again, in the same step as it writes. */
  private async apply(change: ClaimChange): Promise<void> {
    try { await this.deps.claims.apply(change); } catch (error) {
      if (error instanceof ClaimChanged) throw claimChanged();
      if (error instanceof ClaimMoveRefused) throw refuse('claim_move_refused', 'This claim does not allow that now; reload it and try again');
      throw error;
    }
    if (change.messages?.emails.length) this.deps.sendSoon();
  }

  private async bundle(id: string): Promise<ClaimBundle> {
    const bundle = await this.deps.claims.bundle(id);
    if (!bundle) throw new Error('Claim not found');
    return bundle;
  }
  private async view(bundle: ClaimBundle, staff: OpsStaff): Promise<OpsClaimDetail> {
    const [policies, person, orgDeleted] = await Promise.all([this.deps.policies.issuedPolicies(bundle.claim.org_id),
      this.people(peopleOf(bundle)), this.orgDeleted(bundle)]);
    const commands = availableCommands(bundle, staff).filter(type => type !== 'reopen' || !orgDeleted);
    return detailView(bundle, policies, commands, person, this.deps.clock());
  }
  /** Its people can open nothing any more, so a claim of theirs would wait for an answer nobody can give. */
  private async orgDeleted({ claim }: ClaimBundle): Promise<boolean> {
    return (await this.deps.orgs.getOrganization(claim.org_id))?.deleted_at != null;
  }
  /** A closed account keeps its place in the history, but takes no new claim. */
  private async liveHandlers(): Promise<string[]> {
    const holders = await this.deps.claims.opsHolders('claims_handler');
    const profiles = await Promise.all(holders.map(userId => this.deps.profiles.getProfile(userId)));
    return holders.filter((_, index) => profiles[index]?.deleted_at === null);
  }
  private async people(userIds: Array<string | null>): Promise<PersonOf> {
    const known = [...new Set(userIds)].filter(userId => userId !== null);
    const profiles = await Promise.all(known.map(userId => this.deps.profiles.getProfile(userId)));
    const emails = new Map(profiles.map((profile, index) => [known[index], profile?.email]));
    return userId => ({ userId, email: emails.get(userId) ?? null });
  }
}
