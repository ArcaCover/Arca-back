import type { ClaimNoticeList, ReadNoticesRequest } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import type { ClaimsDeps } from './services.js';

/** The bell (DN-15 §8): a person's own notices, whichever side they are on. */
export class NoticesService {
  constructor(protected readonly deps: ClaimsDeps) {}
  async list(_user: AppUser): Promise<ClaimNoticeList> { return { notices: [], unread: 0 }; }
  async read(_user: AppUser, _request: ReadNoticesRequest): Promise<void> { /* Task 6 */ }
}
