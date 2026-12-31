import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ClaimDocumentLink, ClaimDocumentReceipt } from '@arca/contracts';
import { SupabaseAssessmentRepository } from '../../src/assessment/repository.js';
import { claimsBucket, SupabaseDocumentStore } from '../../src/claims/document-store.js';
import { SupabaseClaimsRepository } from '../../src/claims/supabase.js';
import type { StorageClient } from '../../src/webapp/real-adapters.js';
import { SupabaseWebappRepository } from '../../src/webapp/supabase.js';
import { describeClaimsRepository } from '../conformance/claims-repository.js';
import { claimsHarnessOver, type Firm } from '../fixtures/claims.js';
import { insuredFirm, issuePolicy } from '../fixtures/claims-database.js';
import { claimsJourney, decide, reportOf } from '../fixtures/claims-mock.js';

// `npm run test:supabase`: insurance claims over a whole local Supabase (`supabase start`), for what PGlite does not have: PostgREST with
// safeupdate and its own roles, two connections at once, and Storage. It writes cases that cannot be deleted, so it only takes a
// Supabase on this machine; `supabase db reset` empties it. Skipped without one.
const { ARCA_LOCAL_SUPABASE_URL: url = '', ARCA_LOCAL_SUPABASE_KEY: key = '', ARCA_LOCAL_SUPABASE_ANON_KEY: anonKey = '' } = process.env;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('These tests write cases that stay: only on a Supabase of this machine');
const BUCKET = 'claim-documents', DAY = 86_400_000;
const clientWith = (secret: string) => createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });

describe.skipIf(!url)('insurance claims on a local Supabase', () => {
  if (!url) return;
  const client = clientWith(key) as unknown as StorageClient;
  beforeAll(async () => { await claimsBucket({ url, key, bucket: BUCKET }, { apply: true, log: () => {} }); });

  describeClaimsRepository('Supabase over PostgREST', async () => ({ repository: new SupabaseClaimsRepository(client),
    webapp: new SupabaseWebappRepository(client), firm: () => insuredFirm(client), close: async () => {} }));

  describe('a whole claim with its files', () => {
    const name = `firm-${randomUUID().slice(0, 8)}`;
    const files = new SupabaseDocumentStore({ url, key, bucket: BUCKET });
    const h = claimsHarnessOver({ webapp: new SupabaseWebappRepository(client), repository: new SupabaseClaimsRepository(client), files,
      assessments: new SupabaseAssessmentRepository(client as unknown as SupabaseClient), insure: async orgId => { await issuePolicy(client, orgId); } });
    const setup = async () => {
      const firm: Firm = await h.firm(name);
      const handler = await h.staff(`handler@${name}.example`, 'claims_handler'), lead = await h.staff(`lead@${name}.example`, 'claims_lead');
      const j = await claimsJourney({ call: h.call, orgId: firm.orgId, owner: firm.owner.token, member: firm.member.token, handler: handler.token,
        lead: lead.token, now: h.clock, advance: async days => { h.advance(days * DAY); await h.claims.sweep.run(); } });
      return { firm, j };
    };

    it('is reported, asked, denied, reopened, accepted and resolved, and its files open only through a link of ARCA that ends', async () => {
      const { firm, j } = await setup();
      const sent = await j.report(reportOf(j, true));
      expect(sent).toMatchObject({ label: 'Under review', caseNumber: expect.stringMatching(/^ARCA-CLM-2027-\d{6}$/) });
      await j.take();
      await j.command(j.handler, { type: 'request_info', dueDate: null, items: [{ kind: 'document', prompt: 'The order of the court' }] });
      const { infoRequests: [request] } = await j.read();

      // The largest file there is, with an accent in its name.
      const bytes = new Uint8Array(20 * 1024 * 1024).fill(32);
      bytes.set(new TextEncoder().encode('%PDF-1.7 '));
      const form = new FormData();
      form.set('purpose', 'info'); form.set('itemId', request!.items[0]!.id);
      form.set('file', new File([bytes], 'Resolución.pdf', { type: 'application/pdf' }));
      const claimPath = `/orgs/${firm.orgId}/claims/${sent.id}`;
      const receipt = ClaimDocumentReceipt.parse(await j.ok('POST', `${claimPath}/documents`, j.member, form, 201));
      await j.write('info', { requestId: request!.id, answers: [] });

      const link = ClaimDocumentLink.parse(await j.ok('POST', `${claimPath}/documents/${receipt.id}/link`, j.owner));
      const opened = await fetch(link.url);
      expect([opened.status, opened.headers.get('content-type'), (await opened.arrayBuffer()).byteLength]).toEqual([200, 'application/pdf', bytes.length]);
      expect(opened.headers.get('content-disposition')).toMatch(/^attachment;.*Resoluci%C3%B3n\.pdf/);
      expect((await h.call('POST', `${claimPath}/documents/${receipt.id}/link`, j.member)).status).toBe(403);

      // No public address, no unsigned one, no changed signature, no key of the browser.
      const signed = new URL(link.url), path = signed.pathname.split(`/${BUCKET}/`)[1]!;
      const token = signed.searchParams.get('token')!;
      for (const address of [`${url}/storage/v1/object/public/${BUCKET}/${path}`, `${url}/storage/v1/object/${BUCKET}/${path}`, `${signed.origin}${signed.pathname}`,
        `${signed.origin}${signed.pathname}?token=${token.slice(0, -6)}AAAAAA`]) {
        const answer = await fetch(address);
        expect(answer.status, address).toBeGreaterThanOrEqual(400);
      }
      const browser = clientWith(anonKey).storage.from(BUCKET);
      expect((await browser.download(path)).error).not.toBeNull();
      expect((await browser.createSignedUrl(path, 60)).error).not.toBeNull();
      expect((await browser.upload(`${sent.id}/intruder`, new Blob(['%PDF-1.7']), { contentType: 'application/pdf' })).error).not.toBeNull();
      expect((await browser.list(sent.id)).data ?? []).toEqual([]);

      // A link lasts what it says, by the clock of Storage.
      const brief = await files.link(path, 'order.pdf', 2);
      expect((await fetch(brief)).status).toBe(200);
      await vi.waitFor(async () => { expect((await fetch(brief)).status).toBeGreaterThanOrEqual(400); }, { timeout: 10_000, interval: 500 });

      expect((await decide(j, 'denied')).state).toBe('denied');
      expect((await j.command(j.lead, { type: 'reopen', note: 'Read the wrong policy' })).state).toBe('triage');
      expect((await decide(j, 'accepted')).state).toBe('accepted');
      expect((await j.read()).decisions.map(decision => decision.result).sort()).toEqual(['accepted', 'denied']);
      await j.command(j.handler, { type: 'start_response', note: null });
      await j.command(j.handler, { type: 'agree_settlement', breakdown: { indemnityCents: 0, defenseCents: 500_000, firstPartyCents: 0 } });
      await j.command(j.handler, { type: 'compute_payable', payee: 'Lee & Partners', retentionCents: 0, retentionNote: 'None applies', overLimitNote: null });
      expect((await j.command(j.handler, { type: 'resolve', outcome: 'Defended', lossLessons: null })).state).toBe('resolved');
      await j.days(31);
      expect((await j.read()).label).toBe('Closed');
      expect(h.mailer.sent.length).toBeGreaterThan(0);

      await files.remove(path);
      expect((await clientWith(key).storage.from(BUCKET).download(path)).error).not.toBeNull();
    }, 120_000);

    it('takes one number for each of ten reports sent at once', async () => {
      const firm = await h.firm(`${name}-b`);
      const claims = await Promise.all(Array.from({ length: 10 }, async () => {
        const { body } = await h.call('POST', `/orgs/${firm.orgId}/claims`, firm.owner.token);
        const today = new Date(h.clock()).toISOString().slice(0, 10);
        const saved = await h.call('PATCH', `/orgs/${firm.orgId}/claims/${body.id}`, firm.owner.token, { revision: 1, report: { awarenessDate: today,
          demand: { exists: false, kind: null, receivedDate: null }, incidentCategory: 'work_product_harm', shortDescription: 'A wrong citation.',
          aiSystems: [{ vendor: 'Acme', tool: 'Research Assistant', version: null }], contact: { name: 'Dana Reyes', email: 'dana@firm.example', phone: '+1 305 555 0100' }, deadlines: [] } });
        return saved.body as { id: string; revision: number };
      }));
      const sent = await Promise.all(claims.map(claim => h.call('POST', `/orgs/${firm.orgId}/claims/${claim.id}/submit`, firm.owner.token, { revision: claim.revision })));
      expect(sent.map(answer => answer.status)).toEqual(Array(10).fill(200));
      const numbers = sent.map(answer => Number(answer.body.caseNumber.slice(-6))).sort((a, b) => a - b);
      expect(numbers).toEqual(numbers.map((_, place) => numbers[0]! + place));
    }, 60_000);
  });
});
