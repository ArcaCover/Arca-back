import type { AssessmentRepository } from '../assessment/repository.js';
import type { AppUser } from '../webapp/auth.js';
import type { Clock } from '../webapp/common.js';
import type { Mailer } from '../webapp/mailer.js';
import type { OrgAccess } from '../webapp/org-access.js';
import type { MembersRepository, OrganizationsRepository, PlatformAdminsRepository, ProfilesRepository } from '../webapp/types.js';
import { ClaimsAccess } from './access.js';
import { ClaimDocumentsService } from './documents.js';
import { FirmClaimsService } from './firm-service.js';
import { ClaimMessenger } from './messenger.js';
import { NoticesService } from './notices.js';
import { OpsClaimsService } from './ops-service.js';
import { ClaimOutbox } from './outbox.js';
import { ClaimsSweep } from './sweep.js';
import type { ClaimsRepository, DocumentStore } from './types.js';

/** What insurance claims bring of their own: with it in WebappDeps they are on (CLAIMS_ENABLED), without it every route answers 501. */
export type ClaimsConfigDeps = {
  repository: ClaimsRepository; documents: DocumentStore; mailer: Mailer; emailFrom: string;
  /** Null: no file is ever purged (DN-15 §7), until a lawyer gives the period. */
  retentionDays: number | null;
  /** Their own clock, which the debug tools move; the webapp's without it. */
  clock?: Clock;
};
/** What every claims service is given. */
export type ClaimsDeps = {
  claims: ClaimsRepository; documents: DocumentStore; orgAccess: OrgAccess; staff: ClaimsAccess; messenger: ClaimMessenger;
  orgs: Pick<OrganizationsRepository, 'getOrganization'>; members: Pick<MembersRepository, 'getMembership' | 'listMembers'>;
  profiles: Pick<ProfilesRepository, 'getProfile'>; policies: Pick<AssessmentRepository, 'issuedPolicies'>;
  mailer: Mailer; emailFrom: string; appBaseUrl: string; retentionDays: number | null; clock: Clock;
  /** After a change is written: sends its emails now, without making the request wait or fail. The timer sends what is left. */
  sendSoon: () => void;
};
export type ClaimsServices = { firm: FirmClaimsService; ops: OpsClaimsService; documents: ClaimDocumentsService; notices: NoticesService;
  outbox: ClaimOutbox; sweep: ClaimsSweep; readonly deps: Readonly<ClaimsDeps> };

export function composeClaims(own: ClaimsConfigDeps, shared: { access: OrgAccess; appBaseUrl: string; clock: Clock;
  policies: ClaimsDeps['policies']; ensureProfile: (user: AppUser) => Promise<void>;
  repository: OrganizationsRepository & MembersRepository & ProfilesRepository & PlatformAdminsRepository }): ClaimsServices {
  const { repository: webapp } = shared;
  let outbox: ClaimOutbox;
  const deps: ClaimsDeps = {
    claims: own.repository, documents: own.documents, orgAccess: shared.access, orgs: webapp, members: webapp, profiles: webapp,
    staff: new ClaimsAccess({ claims: own.repository, admins: webapp, ensureProfile: shared.ensureProfile }),
    messenger: new ClaimMessenger({ claims: own.repository, members: webapp, profiles: webapp }),
    policies: shared.policies, mailer: own.mailer, emailFrom: own.emailFrom, appBaseUrl: shared.appBaseUrl,
    retentionDays: own.retentionDays, clock: own.clock ?? shared.clock, sendSoon: () => outbox.sendSoon(),
  };
  outbox = new ClaimOutbox(deps);
  const documents = new ClaimDocumentsService(deps);
  return { deps, outbox, documents, firm: new FirmClaimsService(deps), ops: new OpsClaimsService(deps), notices: new NoticesService(deps),
    sweep: new ClaimsSweep(deps, outbox, documents) };
}
