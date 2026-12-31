import type { AnswerInfoRequest, ClaimReviewRequest, ClaimRevisionRequest, ClaimSettings, ConvertCircumstanceRequest, InsuredClaimList,
  InsuredClaimView, SaveFnolRequest } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import type { ClaimsDeps } from './services.js';

/** What a firm does with its claims (DN-15 §4, §5). Every write answers the claim as the person may see it afterwards. */
export class FirmClaimsService {
  constructor(protected readonly deps: ClaimsDeps) {}
  async list(_user: AppUser, _orgId: string): Promise<InsuredClaimList> { throw new Error('Not implemented'); }
  async create(_user: AppUser, _orgId: string): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async view(_user: AppUser, _orgId: string, _claimId: string): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async save(_user: AppUser, _orgId: string, _claimId: string, _request: SaveFnolRequest): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async submit(_user: AppUser, _orgId: string, _claimId: string, _request: ClaimRevisionRequest): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async withdraw(_user: AppUser, _orgId: string, _claimId: string, _request: ClaimRevisionRequest): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async convert(_user: AppUser, _orgId: string, _claimId: string, _request: ConvertCircumstanceRequest): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async answerInfo(_user: AppUser, _orgId: string, _claimId: string, _request: AnswerInfoRequest): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async requestReview(_user: AppUser, _orgId: string, _claimId: string, _request: ClaimReviewRequest): Promise<InsuredClaimView> { throw new Error('Not implemented'); }
  async settings(_user: AppUser, _orgId: string): Promise<ClaimSettings> { throw new Error('Not implemented'); }
  async updateSettings(_user: AppUser, _orgId: string, _settings: ClaimSettings): Promise<ClaimSettings> { throw new Error('Not implemented'); }
}
