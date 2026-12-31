import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { AnswerInfoRequest, ClaimReviewRequest, ClaimRevisionRequest, ClaimSettings, ConvertCircumstanceRequest, OPS_CLAIM_QUEUES,
  OpsClaimCommandRequest, ReadNoticesRequest, SaveFnolRequest } from '@arca/contracts';
import type { AppUser } from '../webapp/auth.js';
import type { ClaimsServices } from './services.js';

/** What webappRoutes shares: its session check, its parsers and its answer for what is not on. */
export type ClaimsRouteTools = {
  signedIn: (handler: (c: Context, user: AppUser) => Promise<Response>) => (c: Context) => Promise<Response>;
  body: <T extends z.ZodTypeAny>(c: Context, schema: T) => Promise<z.output<T>>;
  query: <T extends z.ZodTypeAny>(c: Context, schema: T) => z.output<T>;
  param: (c: Context, name: string) => string;
  notConfigured: (c: Context) => Response;
};
const CLAIMS_PATHS = ['/orgs/:id/claims', '/orgs/:id/claims/*', '/orgs/:id/claim-settings', '/admin/claims', '/admin/claims/*',
  '/notifications', '/notifications/*'] as const;
const QueueQuery = z.object({
  queue: z.enum(OPS_CLAIM_QUEUES).default('open'),
  before: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number).nullable().default(null),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).default('50'),
});

/** Insurance claims (the table at the top of insurance-claims.ts). Without them, as in production until CLAIMS_ENABLED=true, 501. */
export function claimsRoutes(app: Hono, claims: ClaimsServices | undefined, { signedIn, body, query, param, notConfigured }: ClaimsRouteTools): void {
  if (!claims) {
    for (const path of CLAIMS_PATHS) app.all(path, c => notConfigured(c));
    return;
  }
  const { firm, ops, documents, notices } = claims;
  app.get('/orgs/:id/claims', signedIn(async (c, me) => c.json(await firm.list(me, param(c, 'id')))));
  app.post('/orgs/:id/claims', signedIn(async (c, me) => c.json(await firm.create(me, param(c, 'id')), 201)));
  app.get('/orgs/:id/claims/:claimId', signedIn(async (c, me) => c.json(await firm.view(me, param(c, 'id'), param(c, 'claimId')))));
  app.patch('/orgs/:id/claims/:claimId', signedIn(async (c, me) =>
    c.json(await firm.save(me, param(c, 'id'), param(c, 'claimId'), await body(c, SaveFnolRequest)))));
  app.post('/orgs/:id/claims/:claimId/submit', signedIn(async (c, me) =>
    c.json(await firm.submit(me, param(c, 'id'), param(c, 'claimId'), await body(c, ClaimRevisionRequest)))));
  app.post('/orgs/:id/claims/:claimId/withdraw', signedIn(async (c, me) =>
    c.json(await firm.withdraw(me, param(c, 'id'), param(c, 'claimId'), await body(c, ClaimRevisionRequest)))));
  app.post('/orgs/:id/claims/:claimId/convert', signedIn(async (c, me) =>
    c.json(await firm.convert(me, param(c, 'id'), param(c, 'claimId'), await body(c, ConvertCircumstanceRequest)))));
  app.post('/orgs/:id/claims/:claimId/info', signedIn(async (c, me) =>
    c.json(await firm.answerInfo(me, param(c, 'id'), param(c, 'claimId'), await body(c, AnswerInfoRequest)))));
  app.post('/orgs/:id/claims/:claimId/review-request', signedIn(async (c, me) =>
    c.json(await firm.requestReview(me, param(c, 'id'), param(c, 'claimId'), await body(c, ClaimReviewRequest)))));
  app.post('/orgs/:id/claims/:claimId/documents', signedIn(async (c, me) =>
    c.json(await documents.uploadAsFirm(me, param(c, 'id'), param(c, 'claimId'), c.req.raw), 201)));
  app.delete('/orgs/:id/claims/:claimId/documents/:documentId', signedIn(async (c, me) => {
    await documents.removeAsFirm(me, param(c, 'id'), param(c, 'claimId'), param(c, 'documentId'));
    return c.body(null, 204);
  }));
  app.post('/orgs/:id/claims/:claimId/documents/:documentId/link', signedIn(async (c, me) =>
    c.json(await documents.linkAsFirm(me, param(c, 'id'), param(c, 'claimId'), param(c, 'documentId')))));
  app.get('/orgs/:id/claim-settings', signedIn(async (c, me) => c.json(await firm.settings(me, param(c, 'id')))));
  app.patch('/orgs/:id/claim-settings', signedIn(async (c, me) =>
    c.json(await firm.updateSettings(me, param(c, 'id'), await body(c, ClaimSettings)))));

  app.get('/notifications', signedIn(async (c, me) => c.json(await notices.list(me))));
  app.post('/notifications/read', signedIn(async (c, me) => {
    await notices.read(me, await body(c, ReadNoticesRequest));
    return c.body(null, 204);
  }));

  // The role is checked before the body and the query, so anyone else gets the same 403 whatever they send.
  const staff = (handler: (c: Context, user: AppUser) => Promise<Response>) => signedIn(async (c, me) => {
    await claims.deps.staff.staff(me);
    return handler(c, me);
  });
  app.get('/admin/claims', staff(async (c, me) => c.json(await ops.queue(me, query(c, QueueQuery)))));
  app.get('/admin/claims/exposure', staff(async (c, me) => c.json(await ops.exposure(me))));
  app.get('/admin/claims/handlers', staff(async (c, me) => c.json(await ops.handlers(me))));
  app.get('/admin/claims/:claimId', staff(async (c, me) => c.json(await ops.detail(me, param(c, 'claimId')))));
  app.get('/admin/claims/:claimId/log', staff(async (c, me) => c.json(await ops.log(me, param(c, 'claimId')))));
  app.post('/admin/claims/:claimId/commands', staff(async (c, me) =>
    c.json(await ops.command(me, param(c, 'claimId'), await body(c, OpsClaimCommandRequest)))));
  app.post('/admin/claims/:claimId/documents', staff(async (c, me) =>
    c.json(await documents.uploadAsStaff(me, param(c, 'claimId'), c.req.raw), 201)));
  app.post('/admin/claims/:claimId/documents/:documentId/link', staff(async (c, me) =>
    c.json(await documents.linkAsStaff(me, param(c, 'claimId'), param(c, 'documentId')))));
}
