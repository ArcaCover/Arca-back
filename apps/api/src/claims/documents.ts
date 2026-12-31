import type { ClaimDocumentLink, ClaimDocumentReceipt } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import type { ClaimsDeps } from './services.js';

/** The files of a claim (DN-15 §7). The upload reads the request itself: the size is cut while the body arrives, not after. */
export class ClaimDocumentsService {
  constructor(protected readonly deps: ClaimsDeps) {}
  async uploadAsFirm(_user: AppUser, _orgId: string, _claimId: string, _request: Request): Promise<ClaimDocumentReceipt> { throw new Error('Not implemented'); }
  async removeAsFirm(_user: AppUser, _orgId: string, _claimId: string, _documentId: string): Promise<void> { throw new Error('Not implemented'); }
  async linkAsFirm(_user: AppUser, _orgId: string, _claimId: string, _documentId: string): Promise<ClaimDocumentLink> { throw new Error('Not implemented'); }
  async uploadAsStaff(user: AppUser, claimId: string, _request: Request): Promise<ClaimDocumentReceipt> {
    await this.deps.staff.requireContent(user, claimId); throw new Error('Not implemented'); }
  async linkAsStaff(user: AppUser, claimId: string, _documentId: string): Promise<ClaimDocumentLink> {
    await this.deps.staff.requireContent(user, claimId); throw new Error('Not implemented'); }
  /** The files whose retention period is over: the file goes, the row stays. Zero, always, without a period. */
  async purgeExpired(_now: number): Promise<number> { return 0; }
}
