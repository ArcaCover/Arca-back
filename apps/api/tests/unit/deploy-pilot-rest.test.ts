import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// PostgREST in pilot (deploy/pilot). It lost its database connections one by one until none was left, and the API did not start on the
// next deploy. No Docker runs here, so the test reads what the host runs.
const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

describe("pilot's PostgREST", () => {
  it('gets no request on a connection it is about to close: the proxy drops idle ones before its 30 s', () => {
    const seconds = /reverse_proxy rest:3000 \{\s*transport http \{[^}]*\n\s*keepalive (\d+)s\s*\}/.exec(read('deploy/pilot/rest.Caddyfile'))?.[1];
    expect(Number(seconds)).toBeGreaterThan(0);
    expect(Number(seconds)).toBeLessThan(30);
  });

  it('starts again on every deploy with its proxy, after the migrations and before the API', () => {
    const script = read('deploy/activate.sh');
    const pilot = script.slice(script.indexOf('= "pilot" ]'), script.indexOf('echo "Deployed pilot'));
    const compose = pilot.split('\n').map(line => line.trim()).filter(line => line.startsWith('docker compose '));
    const migrate = compose.findIndex(line => line.endsWith('exec -T db arca-migrate'));
    expect(migrate).toBeGreaterThan(-1);
    expect(compose[migrate + 1]).toMatch(/ up --detach --no-deps --force-recreate .* rest rest-proxy$/);
    expect(compose[migrate + 2]).toMatch(/ up --detach --remove-orphans --wait --wait-timeout \d+$/);
  });
});
