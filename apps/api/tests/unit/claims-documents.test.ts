import { describe, expect, it } from 'vitest';
import { CLAIM_FILE_MAX_BYTES, CLAIM_FILE_TYPES } from '@arca/contracts';
import { ClaimsBucketError, MemoryDocumentStore, SupabaseDocumentStore, claimsBucket, parseBucketArgs } from '../../src/claims/document-store.js';

type Call = { method: string; path: string; headers: Headers; body: unknown };
/** Supabase Storage as far as the store asks of it: `answer` gives the status and the body of each call. */
function storage(answer: (call: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const config = { url: 'https://project.supabase.example', key: 'service-key', bucket: 'claim-documents',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const call = { method: init?.method ?? 'GET', path: decodeURI(new URL(String(input)).pathname), headers: new Headers(init?.headers), body: init?.body };
      calls.push(call);
      const [status, body] = answer(call);
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch };
  return { calls, config };
}
const BUCKET = { id: 'claim-documents', name: 'claim-documents', public: false, file_size_limit: CLAIM_FILE_MAX_BYTES,
  allowed_mime_types: Object.keys(CLAIM_FILE_TYPES) };

describe('SupabaseDocumentStore', () => {
  it('stores the bytes under the type found, never over another file, and not to be kept by a cache', async () => {
    const { calls, config } = storage(() => [200, { Key: 'claim-documents/abc' }]);
    await new SupabaseDocumentStore(config).put('abc', new Uint8Array([1, 2, 3]), 'application/pdf');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/storage/v1/object/claim-documents/abc' });
    expect(calls[0]!.headers.get('content-type')).toBe('application/pdf');
    expect(calls[0]!.headers.get('x-upsert')).toBe('false');
    expect(calls[0]!.headers.get('cache-control')).toBe('max-age=0');
  });
  it('signs a link for the seconds asked, which downloads under the name exactly', async () => {
    const { calls, config } = storage(() => [200, { signedURL: '/object/sign/claim-documents/abc?token=t.o.k' }]);
    const url = new URL(await new SupabaseDocumentStore(config).link('abc', 'Peña & Co 50%.pdf', 300));
    expect(url.origin + url.pathname).toBe('https://project.supabase.example/storage/v1/object/sign/claim-documents/abc');
    expect(url.searchParams.get('token')).toBe('t.o.k');
    expect(url.searchParams.get('download')).toBe('Peña & Co 50%.pdf');
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ expiresIn: 300 });
  });
  it('fails when the storage refuses, and does not when there was nothing to remove', async () => {
    const refusing = new SupabaseDocumentStore(storage(() => [403, { statusCode: '403', error: 'Unauthorized', message: 'no' }]).config);
    await expect(refusing.put('abc', new Uint8Array([1]), 'image/png')).rejects.toThrow('Unable to store');
    await expect(refusing.link('abc', 'a.pdf', 300)).rejects.toThrow('Unable to sign');
    await expect(refusing.remove('abc')).rejects.toThrow('Unable to remove');
    await expect(new SupabaseDocumentStore(storage(() => [200, []]).config).remove('abc')).resolves.toBeUndefined();
  });
  it('refuses to start on a public bucket, a missing one, or one it cannot read', async () => {
    const check = (status: number, body: unknown) => new SupabaseDocumentStore(storage(() => [status, body]).config).assertPrivate();
    await expect(check(200, BUCKET)).resolves.toBeUndefined();
    await expect(check(200, { ...BUCKET, public: true })).rejects.toThrow('public');
    await expect(check(400, { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' })).rejects.toThrow('storage:bucket');
    // An answer that does not say it is private is not a yes.
    await expect(check(200, {})).rejects.toThrow();
  });
});

describe('MemoryDocumentStore', () => {
  it('opens a link until it expires, and never one for a file that is gone', async () => {
    let now = 0;
    const store = new MemoryDocumentStore({ linkBaseUrl: 'https://api.example/files', clock: () => now });
    await store.put('abc', new Uint8Array([1]), 'image/png');
    const token = (await store.link('abc', 'a.png', 300)).split('/').at(-1)!;
    now = 299_999;
    expect(store.open(token)).toMatchObject({ name: 'a.png', contentType: 'image/png' });
    now = 300_000;
    expect(store.open(token)).toBeNull();
    now = 0;
    await store.remove('abc');
    expect(store.open(token)).toBeNull();
    expect(store.open('never-given')).toBeNull();
  });
});

describe('npm run storage:bucket', () => {
  const run = async (buckets: unknown[], apply: boolean) => {
    const log: string[] = [];
    const { calls, config } = storage(call => call.method === 'GET' ? [200, buckets] : [200, { name: 'claim-documents' }]);
    const outcome = await claimsBucket(config, { apply, log: line => log.push(line) });
    return { outcome, log: log.join('\n'), created: calls.filter(call => call.method !== 'GET') };
  };
  it('reads its one flag', () => {
    expect(parseBucketArgs([])).toEqual({ apply: false });
    expect(parseBucketArgs(['--apply'])).toEqual({ apply: true });
    expect(() => parseBucketArgs(['--aply'])).toThrow(ClaimsBucketError);
  });
  it('writes nothing without --apply', async () => {
    expect(await run([], false)).toMatchObject({ outcome: 'would_create', created: [] });
  });
  it('creates it private, with the size limit and the four types', async () => {
    const { outcome, created } = await run([{ ...BUCKET, name: 'other', id: 'other', public: true }], true);
    expect(outcome).toBe('created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ method: 'POST', path: '/storage/v1/bucket' });
    expect(JSON.parse(String(created[0]!.body))).toMatchObject({ name: 'claim-documents', public: false, file_size_limit: CLAIM_FILE_MAX_BYTES,
      allowed_mime_types: Object.keys(CLAIM_FILE_TYPES) });
  });
  it('leaves an existing one alone, and says how it differs', async () => {
    expect(await run([{ ...BUCKET, allowed_mime_types: [...BUCKET.allowed_mime_types].reverse() }], true)).toMatchObject({ outcome: 'ready', created: [] });
    const differs = await run([{ ...BUCKET, file_size_limit: null, allowed_mime_types: null }], true);
    expect(differs).toMatchObject({ outcome: 'differs', created: [] });
    expect(differs.log).toContain('file_size_limit');
    expect(differs.log).toContain('allowed_mime_types');
  });
  it('refuses a public one, with --apply or without', async () => {
    for (const apply of [true, false]) await expect(run([{ ...BUCKET, public: true }], apply)).rejects.toThrow('public');
  });
  it('takes storage that does not answer for a failure, never for a missing bucket', async () => {
    const { calls, config } = storage(() => [500, { message: 'down' }]);
    await expect(claimsBucket(config, { apply: true, log: () => {} })).rejects.toThrow();
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });
});
