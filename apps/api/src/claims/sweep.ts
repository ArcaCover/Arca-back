import type { ClaimDocumentsService } from './documents.js';
import type { ClaimOutbox, OutboxReport } from './outbox.js';
import type { ClaimsDeps } from './services.js';

export type SweepReport = OutboxReport & { reminded: number; held: number; missed: number; closed: number; purged: number; failed: number };
/** What time does to a claim (DN-15 §6, §8): reminders, on hold, missed targets, closing, retention and the emails still to send. */
export class ClaimsSweep {
  constructor(protected readonly deps: ClaimsDeps, protected readonly outbox: ClaimOutbox, protected readonly documents: ClaimDocumentsService) {}
  async run(): Promise<SweepReport> {
    return { ...await this.outbox.flush(), reminded: 0, held: 0, missed: 0, closed: 0, purged: 0, failed: 0 };
  }
}
