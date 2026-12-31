import { InMemoryClaimsRepository } from './in-memory.js';
import { MemoryDocumentStore } from './document-store.js';
import type { AuditLog } from '../webapp/types.js';

/** The claims of the simulated webapp: their store, their files and a clock that can be moved forward. Mock, pilot and the tests. */
export class SimulatedClaims {
  private offsetMs = 0;
  readonly clock = () => Date.now() + this.offsetMs;
  readonly repository: InMemoryClaimsRepository;
  readonly documents: MemoryDocumentStore;
  /** `apiOrigin` is where this API is reached from a browser: the files are links to it. */
  constructor(options: { audit: Pick<AuditLog, 'appendAudit'>; apiOrigin: string }) {
    this.repository = new InMemoryClaimsRepository(options.audit);
    this.documents = new MemoryDocumentStore({ linkBaseUrl: `${options.apiOrigin}/__debug/claims/files`, clock: this.clock });
  }
  advance(hours: number): number {
    this.offsetMs += hours * 3_600_000;
    return this.clock();
  }
  clear(): void {
    this.offsetMs = 0;
    this.repository.clear();
    this.documents.clear();
  }
}
