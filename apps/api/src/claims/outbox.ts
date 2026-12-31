import { timestampIn, timestampOf } from '../webapp/common.js';
import { claimEmail } from './emails.js';
import type { ClaimsDeps } from './services.js';

export type OutboxReport = { sent: number; retried: number; abandoned: number };

/** Minutes to wait after each failed try; hourly from there on. All of them fit in the 24 hours Resend remembers an idempotency key. */
const RETRY_MINUTES = [1, 5, 15, 60];
const ATTEMPTS_MAX = 24;
/** One at a time and at most 10 seconds each (ResendMailer), so a batch ends well before its lease does. */
const BATCH = 20;
const LEASE_MS = 5 * 60_000;

/** All a log line may say of an error: its message can quote an address. */
export const errorName = (error: unknown) => error instanceof Error ? error.name : 'unknown error';

/** Sends the emails the changes left in the store, once each, and tries again the ones that fail (DN-15 §8). */
export class ClaimOutbox {
  private last: Promise<unknown> = Promise.resolve();
  private waiting: Promise<OutboxReport> | null = null;
  private readonly claimsUrl: string;
  constructor(protected readonly deps: Pick<ClaimsDeps, 'claims' | 'mailer' | 'emailFrom' | 'appBaseUrl' | 'clock'>) {
    this.claimsUrl = `${deps.appBaseUrl.replace(/\/+$/, '')}/app/claims`;
  }

  /** One at a time in this process: a second one waits for the first, and whoever else asks meanwhile shares it. */
  flush(): Promise<OutboxReport> {
    if (this.waiting) return this.waiting;
    const run = this.last.then(() => { this.waiting = null; return this.drain(); });
    this.last = run.catch(() => undefined);
    return this.waiting = run;
  }
  /** Starts a flush and returns at once; a failure is a log line. */
  sendSoon(): void {
    this.flush().catch(error => console.error(`[claims] emails failed (${errorName(error)})`));
  }

  private async drain(): Promise<OutboxReport> {
    const { claims, mailer, emailFrom, clock } = this.deps;
    const report: OutboxReport = { sent: 0, retried: 0, abandoned: 0 };
    // What was due when it started: one that fails now is for a later flush, so this one always ends.
    const due = timestampOf(clock);
    for (let batch = BATCH; batch === BATCH;) {
      const emails = await claims.leaseEmails(due, timestampIn(clock, LEASE_MS), BATCH);
      batch = emails.length;
      for (const email of emails) {
        let failure: string | null = null;
        try {
          await mailer.send(claimEmail({ id: email.id, to: email.to_address, from: emailFrom, kind: email.kind, caseNumber: email.case_number,
            dueDate: email.due_date, claimUrl: `${this.claimsUrl}/${email.claim_id}` }));
        } catch (error) {
          failure = errorName(error);
        }
        if (failure === null) {
          await claims.settleEmail(email.id, { sentAt: timestampOf(clock) });
          report.sent += 1;
        } else if (email.attempts < ATTEMPTS_MAX) {
          await claims.settleEmail(email.id, { retryAt: timestampIn(clock, (RETRY_MINUTES[email.attempts - 1] ?? 60) * 60_000) });
          report.retried += 1;
        } else {
          await claims.settleEmail(email.id, { failedAt: timestampOf(clock) });
          console.error(`[claims] email ${email.id} given up (${failure})`);
          report.abandoned += 1;
        }
      }
    }
    return report;
  }
}
