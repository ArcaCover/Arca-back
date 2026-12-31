import { randomUUID } from 'node:crypto';
import type { ClaimClock, ClaimNoticeKind, OpsRole } from '@arca/contracts';
import type { MembersRepository, ProfilesRepository } from '../webapp/types.js';
import type { ClaimMessages, ClaimRecord, ClaimsRepository } from './types.js';

type Details = { clock?: ClaimClock; dueDate?: string };
/** The kinds the firm gets by email only (spec §5). */
const EMAIL_ONLY: readonly ClaimNoticeKind[] = ['claim_resolved', 'claim_closed'];

export const joinMessages = (...parts: ClaimMessages[]): ClaimMessages =>
  ({ notices: parts.flatMap(part => part.notices), emails: parts.flatMap(part => part.emails) });

/**
 * Who is told of each event (spec §5, DN-15 §8). It only decides; the messages are written by the store in the same step as the change.
 * `occurrence` tells one event from the next of its kind on the same claim (a request's id, a revision, a day): the same one is told once.
 */
export class ClaimMessenger {
  constructor(private readonly deps: { claims: Pick<ClaimsRepository, 'settings' | 'opsHolders'>;
    members: Pick<MembersRepository, 'listMembers'>; profiles: Pick<ProfilesRepository, 'getProfile'> }) {}

  /**
   * To the firm: its owners always, its admins when the organization asked for it, and the contact of the claim. Each address gets one
   * email. In the app the contact is told only if they are a member: being the contact gives no access.
   */
  async toFirm(claim: ClaimRecord, kind: ClaimNoticeKind, occurrence: string, details: Details = {}): Promise<ClaimMessages> {
    const [members, settings] = await Promise.all([this.deps.members.listMembers(claim.org_id), this.deps.claims.settings(claim.org_id)]);
    const contact = claim.report.contact.email.trim().toLowerCase();
    const people = (await Promise.all(members.map(async member => ({ ...member, email: await this.emailOf(member.user_id) }))))
      .filter((member): member is typeof member & { email: string } => member.email !== null);
    const told = people.filter(person => person.role === 'owner' || (person.role === 'admin' && settings.notify_admins) || person.email === contact);
    const addresses = new Set([...told.map(person => person.email), ...(contact ? [contact] : [])]);
    return {
      notices: EMAIL_ONLY.includes(kind) ? [] : told.map(person => this.notice(claim, kind, occurrence, person.user_id, claim.org_id, details)),
      emails: [...addresses].map(address => ({ id: randomUUID(), to_address: address, kind, due_date: details.dueDate ?? null,
        dedupe_key: `${claim.id}:${kind}:${occurrence}:email:${address}` })),
    };
  }
  /** To the handler of the claim; to the leads while it has none, or has one who lost the role and so can no longer open it. In the app only. */
  async toAssignee(claim: ClaimRecord, kind: ClaimNoticeKind, occurrence: string, details: Details = {}): Promise<ClaimMessages> {
    const [handlers, leads] = await Promise.all([this.deps.claims.opsHolders('claims_handler'), this.deps.claims.opsHolders('claims_lead')]);
    const assignee = [...handlers, ...leads].find(userId => userId === claim.assigned_to);
    return this.staff(claim, kind, occurrence, assignee ? [assignee] : leads, details);
  }
  /** To everyone at ARCA with a role. In the app only. */
  async toRole(role: OpsRole, claim: ClaimRecord, kind: ClaimNoticeKind, occurrence: string, details: Details = {}): Promise<ClaimMessages> {
    return this.staff(claim, kind, occurrence, await this.deps.claims.opsHolders(role), details);
  }

  private staff(claim: ClaimRecord, kind: ClaimNoticeKind, occurrence: string, userIds: string[], details: Details): ClaimMessages {
    return { emails: [], notices: userIds.map(userId => this.notice(claim, kind, occurrence, userId, null, details)) };
  }
  private notice(claim: ClaimRecord, kind: ClaimNoticeKind, occurrence: string, userId: string, orgId: string | null, details: Details) {
    return { id: randomUUID(), user_id: userId, org_id: orgId, kind, clock: details.clock ?? null, due_date: details.dueDate ?? null,
      dedupe_key: `${claim.id}:${kind}:${occurrence}:${orgId ? 'firm' : 'arca'}:${userId}` };
  }
  /** Null for a closed account. */
  private async emailOf(userId: string): Promise<string | null> {
    const profile = await this.deps.profiles.getProfile(userId);
    return profile?.email && profile.deleted_at === null ? profile.email.toLowerCase() : null;
  }
}
