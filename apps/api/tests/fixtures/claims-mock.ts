import { CLAIM_STATES, ClaimNoticeList, InsuredClaimView, OpsClaimCommandResponse, OpsClaimDetail, OpsClaimLog, type FnolSubmission, type OpsClaimCommand } from '@arca/contracts';
import { DEBUG_REQUEST_HEADER, DebugSeedResponse } from '@arca/contracts/debug';
import { compose } from '../../src/compose.js';
import { loadEnv } from '../../src/config/env.js';
import { newYorkDay } from '../../src/claims/calendar.js';

type FullView = Extract<InsuredClaimView, { access: 'full' }>;
const DEMO = 'demo.arca.example';

/** The whole API in mock, as `npm run dev` serves it, reached over HTTP alone. */
export async function mockApi(overrides: Record<string, string> = {}) {
  const { app } = await compose(loadEnv({ ARCA_MODE: 'mock', SESSION_TOKEN_SECRET: 's'.repeat(40), CORS_ALLOWED_ORIGINS: 'http://localhost:3000', ...overrides }));
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const form = body instanceof FormData;
    const response = await app.request(path, { method, headers: { [DEBUG_REQUEST_HEADER]: '1', ...(form ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as unknown };
  };
  const login = async (name: string) => ((await call('POST', '/__debug/auth/login', undefined, { email: `${name}@${DEMO}` })).body as { token: string }).token;
  const seed = async () => DebugSeedResponse.parse((await call('POST', '/__debug/seed')).body);
  return { app, call, login, seed };
}

/** Where a journey happens: an API, a firm with a policy and ARCA's people by their tokens, and a clock that runs the timer when it moves. */
export type JourneyStage = { call: (method: string, path: string, token?: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
  orgId: string; owner: string; member: string; handler: string; lead: string; now: () => number; advance: (days: number) => Promise<void> };

/** The demo firm, in mock. */
async function mockStage(): Promise<JourneyStage> {
  const { call, login, seed } = await mockApi();
  const orgId = (await seed()).organization.id;
  const [owner, member, handler, lead] = await Promise.all(['owner', 'member', 'handler', 'lead'].map(login)) as [string, string, string, string];
  let now = Date.now();
  return { call, orgId, owner, member, handler, lead, now: () => now, advance: async days => {
    const { status, body } = await call('POST', '/__debug/claims/advance', owner, { hours: days * 24 });
    if (status !== 200) throw new Error(`The clock did not move: ${status}`);
    now = Date.parse((body as { now: string }).now);
  } };
}

/** One claim around a firm and ARCA's people. Every answer is parsed with the contract the front validates with. */
export async function claimsJourney(stage?: JourneyStage) {
  const { call, orgId, owner, member, handler, lead, now, advance } = stage ?? await mockStage();
  const ok = async (method: string, path: string, token: string, body?: unknown, status = 200) => {
    const reply = await call(method, path, token, body);
    if (reply.status !== status) throw new Error(`${method} ${path}: ${reply.status} ${JSON.stringify(reply.body)}`);
    return reply.body;
  };
  let claimId = '';
  const mine = () => `/orgs/${orgId}/claims/${claimId}`;
  const full = (body: unknown) => {
    const view = InsuredClaimView.parse(body);
    if (view.access !== 'full') throw new Error(`The view is ${view.access}`);
    return view as FullView;
  };
  const read = async () => full(await ok('GET', mine(), owner));
  const upload = async (token: string, path: string, fields: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    form.set('file', new File(['%PDF-1.7 a page'], 'letter.pdf', { type: 'application/pdf' }));
    return ok('POST', path, token, form, 201);
  };
  return {
    orgId, owner, member, handler, lead, ok, read,
    today: (days = 0) => newYorkDay(now() + days * 86_400_000),
    /** Writes a report and sends it; with a demand, its document goes too. */
    async report(report: FnolSubmission) {
      claimId = full(await ok('POST', `/orgs/${orgId}/claims`, owner, undefined, 201)).id;
      const saved = full(await ok('PATCH', mine(), owner, { revision: 1, report }));
      if (report.demand.exists) await upload(owner, `${mine()}/documents`, { purpose: 'demand' });
      return full(await ok('POST', `${mine()}/submit`, owner, { revision: saved.revision }));
    },
    /** A write of the firm's, with the revision as it stands. */
    write: async (what: string, body: object) => full(await ok('POST', `${mine()}/${what}`, owner, { revision: (await read()).revision, ...body })),
    firmUpload: (token: string, fields: Record<string, string>) => upload(token, `${mine()}/documents`, fields),
    detail: async (token = handler) => OpsClaimDetail.parse(await ok('GET', `/admin/claims/${claimId}`, token)),
    /** `take` comes with the queue's revision, as nobody reads the case before having it. */
    async take() {
      const { claims } = await ok('GET', '/admin/claims?queue=unassigned', handler) as { claims: Array<{ id: string; revision: number }> };
      const row = claims.find(claim => claim.id === claimId);
      if (!row) throw new Error('The claim is not in the queue');
      return OpsClaimCommandResponse.parse(await ok('POST', `/admin/claims/${claimId}/commands`, handler, { revision: row.revision, command: { type: 'take' } })).claim!;
    },
    async command(token: string, command: OpsClaimCommand) {
      const { revision } = OpsClaimDetail.parse(await ok('GET', `/admin/claims/${claimId}`, token));
      return OpsClaimCommandResponse.parse(await ok('POST', `/admin/claims/${claimId}/commands`, token, { revision, command })).claim!;
    },
    states: async () => OpsClaimLog.parse(await ok('GET', `/admin/claims/${claimId}/log`, lead)).transitions.map(({ to, actorType }) => [to, actorType] as [typeof CLAIM_STATES[number], string]),
    notices: async (token: string) => ClaimNoticeList.parse(await ok('GET', '/notifications', token)).notices.map(notice => notice.kind),
    /** Moves the claims clock, which runs the timer. */
    days: advance,
  };
}
export type ClaimsJourney = Awaited<ReturnType<typeof claimsJourney>>;

export const reportOf = (j: ClaimsJourney, demand: boolean): FnolSubmission => ({ awarenessDate: j.today(-2),
  demand: demand ? { exists: true, kind: 'demand_letter', receivedDate: j.today(-1) } : { exists: false, kind: null, receivedDate: null },
  incidentCategory: 'work_product_harm', shortDescription: 'The research assistant cited two cases that do not exist.',
  aiSystems: [{ vendor: 'Acme', tool: 'Research Assistant', version: null }], contact: { name: 'Dana Reyes', email: 'dana@firm.example', phone: '+1 305 555 0100' }, deadlines: [] });
const COVERAGE = { inForce: true, withinPeriod: true, withinRetro: 'no_retroactive_date' as const, triggered: ['ai_work_product_errors' as const], reservationOfRights: false };
const CAUSATION = { system: 'Research Assistant', input: 'A question on limitation periods', output: 'Two cases that do not exist', howUsed: 'Pasted into a brief',
  reviewProcess: 'One associate read it', linkToHarm: 'The motion was denied' };

/** From the queue to a decision told to the firm. */
export async function decide(j: ClaimsJourney, result: 'accepted' | 'denied') {
  await j.command(j.handler, { type: 'confirm_category', category: 'work_product_harm' });
  await j.command(j.handler, { type: 'start_coverage_review', note: null });
  await j.command(j.handler, { type: 'save_coverage', coverage: COVERAGE });
  await j.command(j.handler, { type: 'set_reserve', reserveCents: 4_000_000, note: 'A first look' });
  await j.command(j.handler, { type: 'start_investigation', note: null });
  await j.command(j.handler, { type: 'save_investigation', causation: CAUSATION, forensicVendor: null });
  await j.command(j.handler, { type: 'send_to_decision', note: null });
  const { proposals } = await j.command(j.handler, { type: 'propose_decision', result, reason: 'Reserve of 40,000 fits', message: `Your claim is ${result}.` });
  return j.command(j.lead, { type: 'approve_decision', proposalId: proposals[0]!.id });
}
