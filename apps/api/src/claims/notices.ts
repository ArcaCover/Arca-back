import type { ClaimNoticeList, ReadNoticesRequest } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import { iso, timestampOf } from '../webapp/common.js';
import type { ClaimsDeps } from './services.js';

/** The unread count covers the older ones. */
const LISTED = 50;

/** The bell (DN-15 §8): a person's own notices, whichever side they are on, as long as they may see them; the store leaves out the rest. */
export class NoticesService {
  constructor(protected readonly deps: ClaimsDeps) {}
  async list(user: AppUser): Promise<ClaimNoticeList> {
    const { notices, unread } = await this.deps.claims.notices(user.userId, LISTED);
    return { unread, notices: notices.map(notice => ({ id: notice.id, kind: notice.kind, at: iso(notice.created_at), read: notice.read_at !== null,
      claimId: notice.claim_id, caseNumber: notice.case_number, orgId: notice.org_id, clock: notice.clock, dueDate: notice.due_date })) };
  }
  async read(user: AppUser, request: ReadNoticesRequest): Promise<void> {
    // The store compares instants as text, and the client may write the same one without its milliseconds.
    await this.deps.claims.readNotices(user.userId, 'ids' in request ? request : { upTo: iso(request.upTo) }, timestampOf(this.deps.clock));
  }
}
