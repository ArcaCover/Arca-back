import { addDays, newYorkDay, newYorkInstant } from './calendar.js';
import { claimsConfig } from './config.js';
import type { ClaimDocumentsService } from './documents.js';
import { movePatch } from './lifecycle.js';
import { errorName, type ClaimOutbox, type OutboxReport } from './outbox.js';
import type { ClaimsDeps } from './services.js';
import { ClaimChanged, type ClaimActor, type ClaimInfoRequestRecord, type ClaimMessages, type ClaimRecord } from './types.js';

export type SweepReport = OutboxReport & { reminded: number; held: number; missed: number; closed: number; purged: number; failed: number };
const TIMER: ClaimActor = { type: 'system', userId: null };

/** What time does to a claim (DN-15 §6, §8): reminders, on hold, missed targets, closing, retention and the emails still to send. */
export class ClaimsSweep {
  /** The events this process already told, so a run every five minutes asks nothing again. After a restart it is the dedupe_key that knows. */
  private readonly told = new Set<string>();
  constructor(protected readonly deps: ClaimsDeps, protected readonly outbox: ClaimOutbox, protected readonly documents: ClaimDocumentsService) {}

  async run(): Promise<SweepReport> {
    const now = this.deps.clock();
    const report: SweepReport = { sent: 0, retried: 0, abandoned: 0, reminded: 0, held: 0, missed: 0, closed: 0, purged: 0, failed: 0 };
    await this.step(report, 'claims', async () => {
      const claims = await this.deps.claims.openClaims();
      // Read after the claims: a request answered in between is not here, so nobody is reminded of it.
      const requests = new Map((await this.deps.claims.openRequests()).map(request => [request.claim_id, request]));
      for (const claim of claims) await this.step(report, `claim ${claim.id}`, () => this.claim(claim, requests.get(claim.id), now, report));
    });
    await this.step(report, 'purge', async () => { report.purged = await this.documents.purgeExpired(now); });
    // Last, so that what this run told goes out with it.
    await this.step(report, 'emails', async () => { Object.assign(report, await this.outbox.flush()); });
    return report;
  }

  /** One that fails is counted and logged, and the rest go on. A claim somebody changed since it was read is seen again by the next run. */
  private async step(report: SweepReport, what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (error instanceof ClaimChanged) return;
      report.failed += 1;
      console.error(`[claims] sweep ${what} failed (${errorName(error)})`);
    }
  }

  private async claim(claim: ClaimRecord, request: ClaimInfoRequestRecord | undefined, now: number, report: SweepReport): Promise<void> {
    const { claims, messenger } = this.deps;
    const at = new Date(now).toISOString();
    if (claim.closes_on && claim.closes_on <= newYorkDay(now)) {
      await claims.apply({ claimId: claim.id, revision: claim.revision, at, actor: TIMER, moves: [{ to: 'closed', by: 'system', note: null }],
        patch: movePatch(claim, ['closed'], now), messages: await messenger.toFirm(claim, 'claim_closed', claim.closes_on) });
      report.closed += 1;
      return;
    }
    const targets = [{ clock: 'human_contact', dueAt: claim.human_contact_due_at },
      { clock: 'coverage_position', dueAt: claim.coverage_paused_at ? null : claim.coverage_due_at }] as const;
    for (const { clock, dueAt } of targets) {
      if (dueAt && Date.parse(dueAt) < now) {
        report.missed += await this.tell(claim, `${clock}:${dueAt}`, at,
          once => messenger.toRole('claims_lead', claim, 'target_missed', once, { clock }));
      }
    }
    if (request && !claim.on_hold_since) await this.unanswered(claim, request, now, report);
  }

  private async unanswered(claim: ClaimRecord, request: ClaimInfoRequestRecord, now: number, report: SweepReport): Promise<void> {
    const { claims, messenger } = this.deps;
    const config = claimsConfig(claim.config_version), at = new Date(now).toISOString(), today = newYorkDay(now), dueDate = request.due_date;
    // Only the latest one due: after a stop, the earlier ones say nothing new. Nor does one of the day it was asked, or of a day before.
    const asked = newYorkDay(Date.parse(request.requested_at));
    const reminder = config.reminderDays.map(offset => addDays(dueDate, offset))
      .filter(day => day > asked && newYorkInstant(day, config.reminderHour) <= now).sort().at(-1);
    if (reminder) {
      report.reminded += await this.tell(claim, `${request.id}:${reminder}`, at, once => messenger.toFirm(claim, 'info_reminder', once, { dueDate }));
    }
    if (claim.state !== 'info_requested') {
      // After acceptance the claim goes on without the answer (DN-15 §4): ARCA is told the day after it was due, and that is all.
      if (today > dueDate) {
        report.missed += await this.tell(claim, `insured_response:${request.id}`, at,
          once => messenger.toAssignee(claim, 'target_missed', once, { clock: 'insured_response', dueDate }));
      }
    } else if (today > addDays(dueDate, Math.max(...config.reminderDays))) {
      await claims.apply({ claimId: claim.id, revision: claim.revision, at, actor: TIMER, keepRevision: true, patch: { on_hold_since: at },
        messages: await messenger.toAssignee(claim, 'claim_on_hold', request.id) });
      report.held += 1;
    }
  }

  /** 1 when it told somebody, 0 when it was told before or there is nobody to tell yet. */
  private async tell(claim: ClaimRecord, occurrence: string, at: string, write: (occurrence: string) => Promise<ClaimMessages>): Promise<number> {
    const event = `${claim.id}:${occurrence}`;
    if (this.told.has(event)) return 0;
    const messages = await write(occurrence);
    if (!messages.notices.length && !messages.emails.length) return 0;
    await this.deps.claims.enqueue(claim.id, messages, at);
    this.told.add(event);
    return 1;
  }
}
