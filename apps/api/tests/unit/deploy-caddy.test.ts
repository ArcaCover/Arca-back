import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLAIM_FILE_MAX_BYTES } from '@arca/contracts';
import { FORM_OVERHEAD_BYTES } from '../../src/claims/documents.js';
import { claimsHarness } from '../fixtures/claims.js';

// deploy/Caddyfile (DN-13 §9.2, T17). Stripe's webhook gets its own body limit of 1 MB, so a large event is never a 413 that Stripe
// retries for days, and the files of a claim get 21 MB (DN-15 §7); every other request keeps 32 KB. No Caddy binary runs here
// (`caddy validate` needs the image; deploy/activate.sh runs it on the host), so the test reads the structure: which block holds
// which directive.
const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');
const CADDYFILE = read('deploy/Caddyfile');

type Block = { head: string; lines: string[]; children: Block[] };

/** The Caddyfile as nested blocks, comments dropped. */
function parse(text: string): Block {
  const root: Block = { head: '', lines: [], children: [] };
  const stack = [root];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    if (line === '}') { stack.pop(); continue; }
    if (line.endsWith('{')) {
      const block: Block = { head: line.slice(0, -1).trim(), lines: [], children: [] };
      stack.at(-1)!.children.push(block);
      stack.push(block);
      continue;
    }
    stack.at(-1)!.lines.push(line);
  }
  expect(stack, 'every block is closed').toHaveLength(1);
  return root;
}
const child = (block: Block, head: string) => block.children.find(candidate => candidate.head === head);
const maxSize = (block: Block | undefined) => block && child(block, 'request_body')?.lines.find(line => line.startsWith('max_size'));
/** Every line of a block and of its children, with the snippets it imports expanded. */
function flat(block: Block, snippets: Map<string, Block>): string[] {
  return block.lines.flatMap(line => {
    const snippet = /^import\s+(\S+)$/.exec(line)?.[1];
    return snippet && snippets.has(snippet) ? flat(snippets.get(snippet)!, snippets) : [line];
  }).concat(block.children.flatMap(nested => [nested.head, ...flat(nested, snippets)]));
}

describe('deploy/Caddyfile', () => {
  const root = parse(CADDYFILE);
  const snippets = new Map(root.children.filter(block => /^\(\w+\)$/.test(block.head)).map(block => [block.head.slice(1, -1), block]));
  const site = child(root, '{$DEMO_HOSTNAME}')!, pilot = child(root, '{$PILOT_HOSTNAME}')!;

  it('serves the API host', () => {
    expect(site).toBeDefined();
  });

  it('gives /billing/webhook its own 1 MB body limit, proxied to the API', () => {
    const webhook = child(site, 'handle /billing/webhook');
    expect(webhook).toBeDefined();
    expect(maxSize(webhook)).toBe('max_size 1MB');
    expect(flat(webhook!, snippets).some(line => line.startsWith('reverse_proxy api:8080'))).toBe(true);
  });

  it('keeps 32 KB for every other request, and no limit outside the handles that would cap the larger ones first', () => {
    const rest = child(site, 'handle');
    expect(maxSize(rest)).toBe('max_size 32KB');
    expect(flat(rest!, snippets).some(line => line.startsWith('reverse_proxy api:8080'))).toBe(true);
    expect(child(site, 'request_body')).toBeUndefined();
    expect(site.children.filter(block => block.head.startsWith('handle')).map(block => block.head)).toEqual(['handle /billing/webhook', 'handle @claim_upload', 'handle']);
  });

  it('gives the files of a claim 21 MB in production and in pilot, each to its own API', () => {
    for (const [block, api] of [[site, 'reverse_proxy api:8080'], [pilot, 'reverse_proxy api-pilot:8080']] as const) {
      expect(block.lines).toContain('import claim_upload');
      expect(maxSize(child(block, 'handle @claim_upload'))).toBe('max_size 21MB');
      expect(maxSize(child(block, 'handle'))).toBe('max_size 32KB');
      expect(child(block, 'request_body')).toBeUndefined();
      for (const handle of ['handle @claim_upload', 'handle']) {
        const lines = flat(child(block, handle)!, snippets);
        expect(lines.filter(line => line.startsWith('reverse_proxy')), `${block.head} ${handle}`).toEqual([api]);
        expect(lines).toContain('health_uri /health');
      }
    }
    expect(pilot.children.filter(block => block.head.startsWith('handle')).map(block => block.head)).toEqual(['handle @claim_upload', 'handle']);
    // Caddy counts an MB as a million bytes. The API has to be the one that refuses a file a little too large, in its own words.
    expect(21_000_000).toBeGreaterThan(CLAIM_FILE_MAX_BYTES + FORM_OVERHEAD_BYTES);
  });

  it('and to no other request', () => {
    const matcher = child(snippets.get('claim_upload')!, '@claim_upload')!;
    expect(matcher.lines).toHaveLength(2);
    expect(matcher.lines[0]).toBe('method POST');
    // Caddy's `*` inside a path stops at a slash.
    const paths = matcher.lines[1]!.replace(/^path /, '').split(' ').map(path => new RegExp(`^${path.replaceAll('*', '[^/]*')}$`));
    const open = claimsHarness().app.routes.filter(route => route.method === 'POST' && paths.some(path => path.test(route.path.replace(/:\w+/g, 'id'))));
    expect([...new Set(open.map(route => route.path))]).toEqual(['/orgs/:id/claims/:claimId/documents', '/admin/claims/:claimId/documents']);
  });

  it('keeps the health checks of the proxy, the security headers and the password on the documentation', () => {
    for (const handle of ['handle /billing/webhook', 'handle @claim_upload', 'handle']) {
      const lines = flat(child(site, handle)!, snippets);
      expect(lines, handle).toEqual(expect.arrayContaining(['health_uri /health', 'health_interval 15s', 'health_timeout 3s']));
    }
    expect(child(site, 'header')?.lines).toEqual(expect.arrayContaining(['Strict-Transport-Security "max-age=31536000; includeSubDomains"',
      'X-Content-Type-Options "nosniff"', 'Referrer-Policy "no-referrer"', '-Server']));
    expect(site.lines).toContain('@documentation path /docs /docs/* /openapi.json');
    expect(child(site, 'basic_auth @documentation')?.lines).toEqual(['{$DOCS_AUTH_USER} {$DOCS_AUTH_HASH}']);
    expect(site.lines).toContain('encode zstd gzip');
  });
});

// The Caddyfile is a single-file mount and the admin API is off, so the running proxy keeps the file it started with until its container
// is another one.
describe('deploy/activate.sh and the Caddyfile', () => {
  const script = read('deploy/activate.sh').split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  const at = (text: string, from = 0) => { const found = script.indexOf(text, from); expect(found, text).toBeGreaterThan(-1); return found; };

  it('is still mounted as a single file, with no admin API to reload it through', () => {
    expect(read('compose.yaml')).toContain('- ./deploy/Caddyfile:/etc/caddy/Caddyfile:ro');
    expect(CADDYFILE).toMatch(/^\{\n\tadmin off\n\}/);
  });
  it('compares with what the running proxy reads, checks a new file first, and recreates the proxy once the API is up', () => {
    expect(script).toContain('exec -T proxy cat /etc/caddy/Caddyfile');
    const installed = at('install -m 0644 "$payload/Caddyfile"'), check = at('if ! proxy_is_current; then', installed);
    const validate = at('caddy validate --config /etc/caddy/Caddyfile', check), up = at('--env-file .env.demo up --detach --remove-orphans', validate);
    const again = at('if ! proxy_is_current; then', up), recreate = at('up --detach --no-deps --force-recreate', again);
    expect(script.slice(recreate, script.indexOf('\n', recreate))).toMatch(/ proxy$/);
    // Never in every deploy, which would cut the site each time.
    expect(script.match(/--force-recreate/g)).toHaveLength(1);
    expect(at('\nfi', again)).toBeGreaterThan(recreate);
  });
  it('leaves the proxy out of a pilot deploy', () => {
    expect(script.slice(0, script.indexOf('exit 0'))).not.toContain('proxy');
  });
});
