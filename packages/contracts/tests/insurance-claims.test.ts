import { describe, expect, it } from 'vitest';
import {
  CLAIM_COVERAGES, CLAIM_STATES, ClaimDocumentFields, EMPTY_FNOL, FnolDraft, FnolSubmission, INCIDENT_CATEGORIES, INCIDENT_CATEGORY_CODES,
  INSURED_CLAIM_LABELS, INSURED_LABEL_OF, CLAIM_FILES_MAX, ReadNoticesRequest, InsuredClaimSummary, InsuredClaimView, MeResponse, OPS_CLAIM_COMMANDS, OpsClaimCommand,
  OpsClaimDetail, OpsClaimExposureRow, OpsClaimRow, isCircumstance, type ClaimState, type IncidentCategoryCode,
} from '@arca/contracts';

const ID = '3f0f6f0e-6f3b-4f7a-9a51-1f2f6f0e6f3b';
const AT = '2027-01-04T22:30:00.000Z';
const report = {
  awarenessDate: '2027-01-02', demand: { exists: true, kind: 'lawsuit', receivedDate: '2027-01-03' }, incidentCategory: 'work_product_harm',
  shortDescription: 'A cited case does not exist.', aiSystems: [{ vendor: 'Acme', tool: 'Drafter', version: null }],
  contact: { name: 'Ana Ruiz', email: 'ana@firm.example', phone: '305 555 0100' }, deadlines: [{ kind: 'court', date: '2027-01-20' }],
};

describe('claim states', () => {
  // Spec §1.2, written out literally so a change to the map has to change this table too.
  const EXPECTED: Record<string, ClaimState[]> = {
    Draft: ['draft'],
    'Under review': ['submitted', 'acknowledged', 'triage', 'coverage_review', 'investigation', 'decision_pending', 'reopened'],
    'Action needed': ['info_requested'],
    'Covered — in progress': ['accepted', 'partial', 'response_active', 'settlement_agreed', 'payment_pending'],
    'Not covered': ['denied'], Resolved: ['resolved'], Closed: ['closed'], Withdrawn: ['withdrawn'], Logged: ['circumstance_noted'],
  };
  it('has the nineteen states, each with exactly one label', () => {
    expect(CLAIM_STATES).toHaveLength(19);
    expect(Object.keys(EXPECTED).sort()).toEqual([...INSURED_CLAIM_LABELS].sort());
    expect(Object.values(EXPECTED).flat().sort()).toEqual([...CLAIM_STATES].sort());
    for (const [label, states] of Object.entries(EXPECTED)) for (const state of states) expect(INSURED_LABEL_OF[state]).toBe(label);
  });
});

describe('incident categories', () => {
  it('has the nine of the spec, and every one but `other` takes the party of its coverage', () => {
    expect(INCIDENT_CATEGORY_CODES).toHaveLength(9);
    for (const code of INCIDENT_CATEGORY_CODES) {
      const { coverage, party } = INCIDENT_CATEGORIES[code];
      if (code === 'other') expect({ coverage, party }).toEqual({ coverage: null, party: null });
      else expect(CLAIM_COVERAGES[coverage!].party).toBe(party);
    }
    expect(new Set(INCIDENT_CATEGORY_CODES.map(code => INCIDENT_CATEGORIES[code].coverage)).size).toBe(9);
  });

  it.each<[IncidentCategoryCode, boolean, boolean]>([
    ['work_product_harm', false, true], ['work_product_harm', true, false], ['data_exposure', false, true],
    ['fix_needed', false, false], ['compliance_cost', false, false], ['other', false, false], ['other', true, false],
  ])('%s with demand %s is a circumstance: %s', (incidentCategory, exists, expected) => {
    expect(isCircumstance({ incidentCategory, demand: { exists } })).toBe(expected);
  });
});

describe('the first report', () => {
  it('an empty draft can be saved but not sent', () => {
    expect(FnolDraft.parse(EMPTY_FNOL)).toEqual(EMPTY_FNOL);
    expect(FnolSubmission.safeParse(EMPTY_FNOL).success).toBe(false);
  });
  it('a deadline without its date can be saved but not sent', () => {
    const deadlines = [{ kind: 'court', date: null }];
    expect(FnolDraft.safeParse({ ...report, deadlines }).success).toBe(true);
    expect(FnolSubmission.safeParse({ ...report, deadlines }).success).toBe(false);
  });
  it('a complete one can be sent, and is still a valid draft', () => {
    expect(FnolSubmission.parse(report)).toEqual(report);
    expect(FnolDraft.parse(report)).toEqual(report);
  });
  it.each([
    ['no awareness date', { awarenessDate: null }], ['no answer about a demand', { demand: { exists: null, kind: null, receivedDate: null } }],
    ['a demand without its kind', { demand: { exists: true, kind: null, receivedDate: '2027-01-03' } }],
    ['details of a demand that does not exist', { demand: { exists: false, kind: 'lawsuit', receivedDate: null } }],
    ['a blank description', { shortDescription: '   ' }], ['no AI system', { aiSystems: [] }],
    ['an AI system without its tool', { aiSystems: [{ vendor: 'Acme', tool: '', version: null }] }],
    ['a contact without a phone', { contact: { ...report.contact, phone: '' } }],
  ])('refuses %s', (_name, change) => {
    expect(FnolSubmission.safeParse({ ...report, ...change }).success).toBe(false);
  });
});

describe('the two sides never mix', () => {
  const status = { access: 'status', id: ID, caseNumber: 'ARCA-CLM-2027-000001', label: 'Under review', createdAt: AT, reportedAt: AT };
  it('a viewer gets the status and nothing else', () => {
    expect(InsuredClaimView.safeParse(status).success).toBe(true);
    for (const extra of ['report', 'documents', 'revision', 'infoRequest']) {
      expect(InsuredClaimView.safeParse({ ...status, [extra]: null }).success).toBe(false);
    }
  });
  it('no field of the console exists on any shape the firm receives', () => {
    const firm = new Set([...Object.keys(InsuredClaimSummary.shape), ...InsuredClaimView.options.flatMap(option => Object.keys(option.shape))]);
    for (const internal of ['state', 'reserveCents', 'events', 'proposals', 'coverage', 'investigation', 'settlement', 'payment', 'flags',
      'clocks', 'assignedTo', 'narrative', 'commands', 'outcome', 'lossLessons', 'response']) {
      expect(firm.has(internal)).toBe(false);
      if (!['state', 'proposals'].includes(internal)) expect(internal in OpsClaimDetail.shape).toBe(true);
    }
  });
  it('a member learns that a document is there, not whose nor its name, and reads no answer', () => {
    const ask = { id: ID, kind: 'document', prompt: 'The invoice', hasDocument: true, ownDocuments: [] };
    const view = (item: object) => ({ ...status, access: 'contributor', revision: 2, actions: ['answer_info'],
      infoRequest: { id: ID, requestedAt: AT, dueDate: '2027-01-20', items: [item] } });
    expect(InsuredClaimView.safeParse(view(ask)).success).toBe(true);
    expect(InsuredClaimView.safeParse(view({ ...ask, answer: 'Privileged' })).success).toBe(false);
    expect(InsuredClaimView.safeParse(view({ ...ask, documents: [] })).success).toBe(false);
  });
  it('neither the queue nor the exposure list names the firm or what happened', () => {
    const rows = [...Object.keys(OpsClaimRow.shape), ...Object.keys(OpsClaimExposureRow.shape)];
    for (const content of ['insuredName', 'orgId', 'report', 'narrative', 'documents', 'category', 'confirmedCategory']) expect(rows).not.toContain(content);
  });
});

describe('commands', () => {
  it('has one shape per command', () => {
    expect(OpsClaimCommand.options.map(option => option.shape.type.value).sort()).toEqual([...OPS_CLAIM_COMMANDS].sort());
  });
  it('a decision needs both texts, and a retention its note', () => {
    expect(OpsClaimCommand.safeParse({ type: 'propose_decision', result: 'denied', reason: 'Prior acts', message: '' }).success).toBe(false);
    expect(OpsClaimCommand.safeParse({ type: 'compute_payable', payee: 'Firm', retentionCents: 0, retentionNote: ' ', overLimitNote: null }).success).toBe(false);
  });
  it('a request never asks for more documents than it can hold', () => {
    const ask = (count: number) => ({ type: 'request_info', dueDate: null, items: Array.from({ length: count }, () => ({ kind: 'document', prompt: 'Invoice' })) });
    expect(OpsClaimCommand.safeParse(ask(CLAIM_FILES_MAX)).success).toBe(true);
    expect(OpsClaimCommand.safeParse(ask(CLAIM_FILES_MAX + 1)).success).toBe(false);
  });
  it('notices are read one by one or all up to a moment', () => {
    expect(ReadNoticesRequest.safeParse({ ids: [ID] }).success).toBe(true);
    expect(ReadNoticesRequest.safeParse({ upTo: AT }).success).toBe(true);
    expect(ReadNoticesRequest.safeParse({ ids: [ID], upTo: AT }).success).toBe(false);
  });
  it('a document names a requested item only when it answers one', () => {
    expect(ClaimDocumentFields.safeParse({ purpose: 'demand' }).success).toBe(true);
    expect(ClaimDocumentFields.safeParse({ purpose: 'demand', itemId: ID }).success).toBe(false);
    expect(ClaimDocumentFields.safeParse({ purpose: 'info' }).success).toBe(false);
  });
});

describe('GET /me', () => {
  const me = { user: { id: ID, email: 'ana@firm.example' }, organizations: [], platformAdmin: false };
  it('reads a back without claims, and one with them', () => {
    expect(MeResponse.safeParse(me).success).toBe(true);
    expect(MeResponse.safeParse({ ...me, claimsEnabled: true, opsRoles: ['claims_handler', 'claims_lead'] }).success).toBe(true);
  });
});
