import type { ClaimsDeps } from './services.js';

export type OutboxReport = { sent: number; retried: number; abandoned: number };
/** Sends the emails the changes left in the store, once each, and tries again the ones that fail (DN-15 §8). */
export class ClaimOutbox {
  constructor(protected readonly deps: Pick<ClaimsDeps, 'claims' | 'mailer' | 'emailFrom' | 'appBaseUrl' | 'clock'>) {}
  async flush(): Promise<OutboxReport> { return { sent: 0, retried: 0, abandoned: 0 }; }
  /** Starts a flush and returns at once; a failure is a log line. */
  sendSoon(): void { /* Task 6 */ }
}
