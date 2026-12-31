import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_NOTICE_KINDS, EMPTY_FNOL, type ClaimNoticeKind } from '@arca/contracts';
import { CLAIMS_CONFIG } from '../../src/claims/config.js';
import { claimEmail } from '../../src/claims/emails.js';
import { ClaimOutbox } from '../../src/claims/outbox.js';
import type { ClaimRecord } from '../../src/claims/types.js';
import type { EmailMessage } from '../../src/webapp/mailer.js';
import { APP_ORIGIN, claimsHarness, NOW, type ClaimsHarness } from '../fixtures/claims.js';

// What the emails of a claim say, and how they go out (DN-15 §8).
const FIRM_KINDS = ['claim_received', 'circumstance_logged', 'info_requested', 'info_reminder', 'decision_available', 'claim_resolved',
  'claim_closed'] as const satisfies readonly ClaimNoticeKind[];
const ARCA_KINDS = CLAIM_NOTICE_KINDS.filter(kind => !(FIRM_KINDS as readonly string[]).includes(kind));
const PRIVATE = { shortDescription: 'Brief-cites-Varghese', vendor: 'HallucinaCorp', tool: 'LexPilot', contact: 'Dana Reyes', phone: '+1 305 555 0100',
  insured: 'Smith & Co', policy: 'ARCA-FL-2026-000001', narrative: 'privileged-narrative', outcome: 'paid-in-full', reserve: '7654321', file: 'complaint-doe.pdf' };

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => vi.restoreAllMocks());
const logged = () => error.mock.calls.map((call: unknown[]) => call.join(' '));

/** A numbered claim full of what must not leave, written straight into the store. */
async function filed(h: ClaimsHarness): Promise<ClaimRecord> {
  const orgId = randomUUID(), userId = randomUUID();
  const report = { ...EMPTY_FNOL, awarenessDate: '2027-01-10', demand: { exists: true, kind: 'lawsuit' as const, receivedDate: '2027-01-11' },
    incidentCategory: 'work_product_harm' as const, shortDescription: PRIVATE.shortDescription,
    aiSystems: [{ vendor: PRIVATE.vendor, tool: PRIVATE.tool, version: null }],
    contact: { name: PRIVATE.contact, email: 'dana@firm.example', phone: PRIVATE.phone } };
  const claim = await h.repository.create({ id: randomUUID(), org_id: orgId, state: 'draft', config_version: CLAIMS_CONFIG.version, revision: 1,
    firm_revision: 1, created_by: userId, created_at: h.at(), updated_at: h.at(), case_seq: null, assigned_to: null, report } as unknown as ClaimRecord);
  await h.attach(claim.id, { user: { userId, email: 'owner@firm.example' }, token: '' }, { name: PRIVATE.file });
  return h.repository.apply({ claimId: claim.id, revision: 1, at: h.at(), actor: { type: 'insured', userId },
    moves: [{ to: 'submitted', by: 'actor', note: null }],
    patch: { report, policy_id: randomUUID(), policy_number: PRIVATE.policy, insured_name: PRIVATE.insured, reserve_cents: Number(PRIVATE.reserve),
      narrative: { incidentDescription: PRIVATE.narrative, aiOutputDescription: '', aiHowUsed: '', harmDescription: '', affectedMatterRef: '' },
      outcome: PRIVATE.outcome } });
}
const queue = (h: ClaimsHarness, claim: ClaimRecord, kind: ClaimNoticeKind, to = 'dana@firm.example', dueDate: string | null = null) =>
  h.repository.enqueue(claim.id, { notices: [], emails: [{ id: randomUUID(), to_address: to, kind, due_date: dueDate, dedupe_key: randomUUID() }] }, h.at());

describe('the emails of a claim', () => {
  it('say the case number, the due date and the way in, and nothing of the case', async () => {
    const h = claimsHarness(), claim = await filed(h);
    for (const kind of FIRM_KINDS) await queue(h, claim, kind, 'dana@firm.example', kind === 'info_requested' || kind === 'info_reminder' ? '2027-01-29' : null);
    expect(await h.claims.outbox.flush()).toEqual({ sent: FIRM_KINDS.length, retried: 0, abandoned: 0 });
    expect(h.mailer.sent).toHaveLength(FIRM_KINDS.length);
    expect(new Set(h.mailer.sent.map(email => email.subject)).size).toBe(FIRM_KINDS.length);
    for (const email of h.mailer.sent) {
      expect(email).toMatchObject({ from: 'ARCA <no-reply@arca.example>', to: 'dana@firm.example' });
      expect(email.subject).toContain('ARCA-CLM-2027-000001');
      for (const body of [email.text, email.html!]) {
        expect(body).toContain('ARCA-CLM-2027-000001');
        expect(body).toContain(`${APP_ORIGIN}/app/claims/${claim.id}`);
        expect(body.includes('January 29, 2027')).toBe(/information/i.test(email.subject));
      }
      const all = `${email.subject}\n${email.text}\n${email.html}`;
      for (const secret of [...Object.values(PRIVATE), 'lawsuit', 'demand', 'Dana', 'firm.example', '76,543.21']) expect(all).not.toContain(secret);
    }
  });

  it('never let on which decision it was, in the subject or in the text', () => {
    const email = claimEmail({ id: 'e1', to: 'a@b.example', from: 'ARCA <x@arca.example>', kind: 'decision_available', caseNumber: 'ARCA-CLM-2027-000001',
      dueDate: null, claimUrl: 'https://app/app/claims/c1' });
    expect(`${email.subject}\n${email.text}\n${email.html}`).not.toMatch(/accept|approv|cover|partial|den(y|ied)|reject|declin/i);
  });

  it('are never written for what only ARCA is told', () => {
    for (const kind of ARCA_KINDS) {
      expect(() => claimEmail({ id: 'e1', to: 'a@b.example', from: 'x', kind, caseNumber: 'ARCA-CLM-2027-000001', dueDate: null, claimUrl: 'https://x' })).toThrow();
    }
  });

  it('keep one address when the front\'s ends in a slash, and one key across the tries', async () => {
    const h = claimsHarness(), claim = await filed(h), tries: EmailMessage[] = [];
    await queue(h, claim, 'claim_received');
    const outbox = new ClaimOutbox({ ...h.claims.deps, appBaseUrl: `${APP_ORIGIN}/`,
      mailer: { send: async message => { tries.push(message); if (tries.length === 1) throw new Error('down'); } } });
    await outbox.flush();
    h.advance(60_000);
    await outbox.flush();
    expect(tries).toHaveLength(2);
    expect(tries[0]!.text).toContain(`${APP_ORIGIN}/app/claims/`);
    expect(tries[0]!.idempotencyKey).toBeTruthy();
    // Resend refuses a key that comes back with another body.
    expect(tries[1]).toEqual(tries[0]);
  });
});

describe('the outbox', () => {
  it('tries again after 1, 5, 15 and 60 minutes, then hourly, and gives up after 24', async () => {
    const h = claimsHarness(), claim = await filed(h);
    await queue(h, claim, 'claim_received');
    const at: number[] = [];
    h.mailer.send = async () => { at.push((h.clock() - NOW) / 60_000);
      throw Object.assign(new Error('no such mailbox dana@firm.example'), { name: 'validation_error' }); };
    const totals = { sent: 0, retried: 0, abandoned: 0 };
    for (let minute = 0; minute <= 30 * 60; minute += 1) {
      const report = await h.claims.outbox.flush();
      totals.retried += report.retried; totals.abandoned += report.abandoned;
      if (at.length < 24) expect(logged()).toEqual([]);
      h.advance(60_000);
    }
    expect(at.slice(0, 6)).toEqual([0, 1, 6, 21, 81, 141]);
    expect(at).toHaveLength(24);
    expect(totals).toEqual({ sent: 0, retried: 23, abandoned: 1 });
    expect(logged()).toEqual([expect.stringMatching(/^\[claims\] email [0-9a-f-]{36} given up \(validation_error\)$/)]);
  });

  it('is not stopped by an address that fails, and empties more than one batch', async () => {
    const h = claimsHarness(), claim = await filed(h), send = h.mailer.send.bind(h.mailer);
    for (let n = 0; n < 45; n += 1) await queue(h, claim, 'claim_received', `person${n}@firm.example`);
    h.mailer.send = async message => { if (message.to === 'person0@firm.example') throw new Error('refused'); await send(message); };
    expect(await h.claims.outbox.flush()).toEqual({ sent: 44, retried: 1, abandoned: 0 });
    expect(new Set(h.mailer.sent.map(email => email.to)).size).toBe(44);
  });

  it('never runs twice at once in a process, and what arrives meanwhile goes out without the timer', async () => {
    const h = claimsHarness(), claim = await filed(h), send = h.mailer.send.bind(h.mailer);
    let open!: () => void, inFlight = 0, most = 0;
    const gate = new Promise<void>(resolve => { open = resolve; });
    h.mailer.send = async message => { most = Math.max(most, ++inFlight); await gate; await send(message); inFlight -= 1; };
    await queue(h, claim, 'claim_received', 'first@firm.example');
    h.claims.outbox.sendSoon();
    await vi.waitFor(() => expect(inFlight).toBe(1));
    await queue(h, claim, 'info_requested', 'second@firm.example');
    h.claims.outbox.sendSoon();
    h.claims.outbox.sendSoon();
    const swept = h.claims.outbox.flush();
    expect(h.mailer.sent).toEqual([]);
    open();
    expect((await swept).sent).toBe(1);
    expect(h.mailer.sent.map(email => email.to)).toEqual(['first@firm.example', 'second@firm.example']);
    expect(most).toBe(1);
  });

  it('shares the emails with another process instead of sending them twice', async () => {
    const h = claimsHarness(), claim = await filed(h);
    for (let n = 0; n < 5; n += 1) await queue(h, claim, 'claim_received', `person${n}@firm.example`);
    await Promise.all([h.claims.outbox.flush(), new ClaimOutbox(h.claims.deps).flush()]);
    expect(h.mailer.sent).toHaveLength(5);
  });

  it('never throws from sendSoon, and works again after the store failed', async () => {
    const h = claimsHarness(), claim = await filed(h);
    await queue(h, claim, 'claim_received');
    vi.spyOn(h.repository, 'leaseEmails').mockImplementationOnce(() => { throw new TypeError('dana@firm.example'); });
    expect(() => h.claims.outbox.sendSoon()).not.toThrow();
    await vi.waitFor(() => expect(logged()).toEqual(['[claims] emails failed (TypeError)']));
    h.claims.outbox.sendSoon();
    await vi.waitFor(() => expect(h.mailer.sent).toHaveLength(1));
  });
});
