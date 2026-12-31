import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryClaimsRepository } from '../../src/claims/in-memory.js';
import { InMemoryWebappRepository } from '../../src/webapp/in-memory.js';
import { DEFAULT_PLANS } from '../../src/webapp/plans.js';
import { describeClaimsRepository, draftOf, sealOf } from '../conformance/claims-repository.js';

const firmOf = () => ({ orgId: randomUUID(), policyId: randomUUID(), policyNumber: 'ARCA-FL-2026-000001' });

describeClaimsRepository('in memory', async () => {
  const audit = new InMemoryWebappRepository(DEFAULT_PLANS);
  return { repository: new InMemoryClaimsRepository(audit), audit, firm: async () => firmOf() };
});

describe('InMemoryClaimsRepository', () => {
  const sent = async (repository: InMemoryClaimsRepository) => {
    const firm = firmOf(), claim = await repository.create(draftOf(firm.orgId));
    return repository.apply({ claimId: claim.id, revision: 1, at: '2027-01-15T15:00:00.000Z', actor: { type: 'insured', userId: randomUUID() },
      moves: [{ to: 'submitted', by: 'actor', note: null }], patch: sealOf(firm) });
  };
  it('forgets everything when it is cleared, and numbers from 1 again', async () => {
    const repository = new InMemoryClaimsRepository();
    expect((await sent(repository)).case_number).toBe('ARCA-CLM-2027-000001');
    expect((await sent(repository)).case_number).toBe('ARCA-CLM-2027-000002');
    repository.clear();
    expect(await repository.openClaims()).toEqual([]);
    expect((await sent(repository)).case_number).toBe('ARCA-CLM-2027-000001');
  });
  it('hands out copies, so nobody changes a claim by changing what they read', async () => {
    const repository = new InMemoryClaimsRepository();
    const claim = await sent(repository);
    claim.narrative.harmDescription = 'Changed outside';
    (await repository.get(claim.id))!.report.shortDescription = 'Changed outside';
    const stored = (await repository.get(claim.id))!;
    expect([stored.narrative.harmDescription, stored.report.shortDescription]).not.toContain('Changed outside');
  });
});
