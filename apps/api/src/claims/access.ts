import type { OpsRole } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import { asUuid } from '../webapp/common.js';
import { fail } from '../webapp/failure.js';
import type { PlatformAdminsRepository } from '../webapp/types.js';
import type { ClaimRecord, ClaimsRepository } from './types.js';

export type OpsStaff = { userId: string; roles: ReadonlySet<OpsRole>; platformAdmin: boolean };

/**
 * Who at ARCA may do what with a claim (spec §2.2, DN-15 §5). Read again on every request, so a role taken away stops working at once.
 * Only the assigned handler and the leads read what is in a claim: not another handler, not an underwriter, not a platform admin.
 */
export class ClaimsAccess {
  constructor(private readonly deps: { claims: Pick<ClaimsRepository, 'opsRoles' | 'get'>; admins: Pick<PlatformAdminsRepository, 'isPlatformAdmin'>;
    ensureProfile: (user: AppUser) => Promise<void> }) {}

  async staff(user: AppUser): Promise<OpsStaff> {
    const [roles, platformAdmin] = await Promise.all([this.deps.claims.opsRoles(user.userId), this.deps.admins.isPlatformAdmin(user.userId)]);
    if (!roles.length && !platformAdmin) throw fail('forbidden', 'Only ARCA claims staff can do this');
    await this.deps.ensureProfile(user);
    return { userId: user.userId, roles: new Set(roles), platformAdmin };
  }
  /** The queue without content: handlers, leads and platform admins. */
  async requireQueue(user: AppUser): Promise<OpsStaff> {
    const staff = await this.staff(user);
    if (!staff.platformAdmin && !staff.roles.has('claims_handler') && !staff.roles.has('claims_lead')) {
      throw fail('forbidden', 'Your role does not open the claims queue');
    }
    return staff;
  }
  /** That a claim exists and its amount: underwriters and platform admins, and the leads, who see it all. */
  async requireExposure(user: AppUser): Promise<OpsStaff> {
    const staff = await this.staff(user);
    if (!staff.platformAdmin && !staff.roles.has('underwriter') && !staff.roles.has('claims_lead')) {
      throw fail('forbidden', 'Your role does not open the claims exposure');
    }
    return staff;
  }
  async requireLead(user: AppUser): Promise<OpsStaff> {
    const staff = await this.staff(user);
    if (!staff.roles.has('claims_lead')) throw fail('forbidden', 'Only a claims lead can do this');
    return staff;
  }
  canRead(staff: Pick<OpsStaff, 'userId' | 'roles'>, claim: Pick<ClaimRecord, 'assigned_to'>): boolean {
    return staff.roles.has('claims_lead') || (staff.roles.has('claims_handler') && claim.assigned_to === staff.userId);
  }
  /** A claim that was sent, for who may read it. A draft, or an id that is no claim, is a 404 to all of them. */
  async requireContent(user: AppUser, claimId: string): Promise<{ staff: OpsStaff; claim: ClaimRecord }> {
    const staff = await this.requireQueue(user);
    const id = asUuid(claimId);
    const claim = id && await this.deps.claims.get(id);
    if (!claim || claim.case_seq === null) throw fail('not_found', 'Claim not found');
    if (!this.canRead(staff, claim)) throw fail('forbidden', 'Only the assigned handler and the claims leads can open this claim');
    return { staff, claim };
  }
}
