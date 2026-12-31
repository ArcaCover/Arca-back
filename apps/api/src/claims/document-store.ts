import { createClient } from '@supabase/supabase-js';
import { CLAIM_FILE_MAX_BYTES, CLAIM_FILE_TYPES, type ClaimFileType } from '@arca/contracts';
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

/** A file of 20 MB over a slow link: the client of the data gives a request 5 seconds. */
const FILE_TIMEOUT_MS = 60_000;
export type BucketConfig = { url: string; key: string; bucket: string; /** The tests' own; otherwise the global one. */ fetch?: typeof fetch };
function storageOf({ url, key, fetch: send = fetch }: BucketConfig) {
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (input, init) => {
      const timeout = AbortSignal.timeout(FILE_TIMEOUT_MS);
      return send(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    } } }).storage;
}

/** The files in a private bucket of Supabase Storage (DN-15 §7), with a client of its own: only its requests may take a minute. */
export class SupabaseDocumentStore implements DocumentStore {
  private readonly storage: ReturnType<typeof storageOf>;
  constructor(private readonly config: BucketConfig) { this.storage = storageOf(config); }
  async put(path: string, bytes: Uint8Array, contentType: ClaimFileType) {
    // No cache may go on serving a file after its link ended.
    const { error } = await this.storage.from(this.config.bucket).upload(path, bytes, { contentType, upsert: false, cacheControl: '0' });
    if (error) throw new Error('Unable to store the file', { cause: error });
  }
  async link(path: string, name: string, seconds: number) {
    const { data, error } = await this.storage.from(this.config.bucket).createSignedUrl(path, seconds);
    if (error) throw new Error('Unable to sign a link', { cause: error });
    // The client's own `download` option encodes the name twice, and an accent would reach the person as %C3%A1.
    const url = new URL(data.signedUrl);
    url.searchParams.set('download', name);
    return url.href;
  }
  async remove(path: string) {
    const { error } = await this.storage.from(this.config.bucket).remove([path]);
    if (error) throw new Error('Unable to remove the file', { cause: error });
  }
  async assertPrivate() {
    const { bucket } = this.config;
    const { data, error } = await this.storage.getBucket(bucket);
    if (error) throw new Error(`Unable to read the claims bucket ${bucket}: ${error.message}. npm run storage:bucket creates it`, { cause: error });
    if (data.public !== false) throw new Error(`The claims bucket ${bucket} is public: it must be private before claims are on`);
  }
}

// `npm run storage:bucket [-- --apply]`: the bucket of the files, which no migration makes (pilot and the tests have no storage).
export class ClaimsBucketError extends Error { override readonly name = 'ClaimsBucketError'; }
export function parseBucketArgs(argv: readonly string[]): { apply: boolean } {
  if (argv.some(arg => arg !== '--apply')) throw new ClaimsBucketError('Usage: npm run storage:bucket [-- --apply]');
  return { apply: argv.includes('--apply') };
}
/** Creates the bucket when there is none. One that exists is never changed: it says how it differs, and a public one is refused. */
export async function claimsBucket(config: BucketConfig,
  options: { apply: boolean; log: (line: string) => void }): Promise<'would_create' | 'created' | 'ready' | 'differs'> {
  const { bucket } = config, storage = storageOf(config);
  const wanted = { file_size_limit: CLAIM_FILE_MAX_BYTES, allowed_mime_types: Object.keys(CLAIM_FILE_TYPES) };
  // Listed rather than asked for by name: a failure can then never read as a bucket that is not there.
  const { data, error } = await storage.listBuckets();
  if (error) throw new Error('Unable to list the buckets', { cause: error });
  const found = data.find(candidate => candidate.id === bucket);
  if (!found) {
    if (!options.apply) { options.log(`${bucket} does not exist; --apply creates it, private`); return 'would_create'; }
    const created = await storage.createBucket(bucket, { public: false, fileSizeLimit: wanted.file_size_limit,
      allowedMimeTypes: wanted.allowed_mime_types });
    if (created.error) throw new Error('Unable to create the bucket', { cause: created.error });
    options.log(`${bucket} created, private`);
    return 'created';
  }
  if (found.public !== false) throw new ClaimsBucketError(`${bucket} is public: make it private in Supabase, or name another in CLAIMS_BUCKET`);
  const sorted = (value: unknown) => JSON.stringify(Array.isArray(value) ? [...value].sort() : value ?? null);
  const differences = (Object.keys(wanted) as Array<keyof typeof wanted>).filter(key => sorted(found[key]) !== sorted(wanted[key]));
  for (const key of differences) options.log(`${bucket}: ${key} is ${sorted(found[key])}, and should be ${sorted(wanted[key])}`);
  if (!differences.length) options.log(`${bucket} is ready: private, with its size limit and its types`);
  return differences.length ? 'differs' : 'ready';
}
