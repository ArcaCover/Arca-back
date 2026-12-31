import type { OpsClaimCommandRequest, OpsClaimCommandResponse, OpsClaimDetail, OpsClaimExposure, OpsClaimLog, OpsClaimPage, OpsClaimQueue,
  OpsHandlerList } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import type { ClaimsDeps } from './services.js';

/** What ARCA does with a claim, behind ClaimsAccess (DN-15 §4, §5). */
export class OpsClaimsService {
  constructor(protected readonly deps: ClaimsDeps) {}
  async queue(user: AppUser, _query: { queue: OpsClaimQueue; before: number | null; limit: number }): Promise<OpsClaimPage> {
    await this.deps.staff.requireQueue(user); throw new Error('Not implemented'); }
  async exposure(user: AppUser): Promise<OpsClaimExposure> { await this.deps.staff.requireExposure(user); throw new Error('Not implemented'); }
  async handlers(user: AppUser): Promise<OpsHandlerList> { await this.deps.staff.requireLead(user); throw new Error('Not implemented'); }
  async detail(user: AppUser, claimId: string): Promise<OpsClaimDetail> { await this.deps.staff.requireContent(user, claimId); throw new Error('Not implemented'); }
  async log(user: AppUser, claimId: string): Promise<OpsClaimLog> { await this.deps.staff.requireContent(user, claimId); throw new Error('Not implemented'); }
  async command(user: AppUser, claimId: string, _request: OpsClaimCommandRequest): Promise<OpsClaimCommandResponse> {
    await this.deps.staff.requireContent(user, claimId); throw new Error('Not implemented'); }
}
