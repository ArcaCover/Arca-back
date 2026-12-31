import type { ClaimFileType } from '@arca/contracts';
import type { DocumentStore } from './types.js';

/** The files in this process: mock, pilot and the tests. Its links are served by the debug tools, from `open`. */
export class MemoryDocumentStore implements DocumentStore {
  private readonly files = new Map<string, { bytes: Uint8Array; contentType: ClaimFileType }>();
  private readonly links = new Map<string, { path: string; name: string; expiresAt: number }>();
  constructor(private readonly options: { linkBaseUrl: string; clock?: () => number }) {}
  async put(path: string, bytes: Uint8Array, contentType: ClaimFileType) { this.files.set(path, { bytes: bytes.slice(), contentType }); }
  async link(path: string, name: string, seconds: number) {
    if (!this.files.has(path)) throw new Error('No such file');
    const token = crypto.randomUUID();
    this.links.set(token, { path, name, expiresAt: (this.options.clock ?? Date.now)() + seconds * 1000 });
    return `${this.options.linkBaseUrl}/${token}`;
  }
  /** What a link leads to; null once it expired, or for one never given. */
  open(token: string): { bytes: Uint8Array; contentType: ClaimFileType; name: string } | null {
    const link = this.links.get(token);
    const file = link && link.expiresAt > (this.options.clock ?? Date.now)() ? this.files.get(link.path) : undefined;
    return link && file ? { ...file, name: link.name } : null;
  }
  async remove(path: string) { this.files.delete(path); }
  async assertPrivate() { /* Nothing outside the process reaches it. */ }
  clear() { this.files.clear(); this.links.clear(); }
  get size() { return this.files.size; }
}
