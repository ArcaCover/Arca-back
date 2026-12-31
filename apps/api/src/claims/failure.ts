import type { ClaimErrorCode } from '@arca/contracts';
import { WebappFailure, type FailureCode } from '../webapp/failure.js';

const KIND: Readonly<Record<ClaimErrorCode, FailureCode>> = { claim_no_policy: 'conflict', claim_changed: 'conflict',
  claim_move_refused: 'conflict', claim_incomplete: 'unprocessable', claim_file_too_large: 'too_large', claim_file_type: 'unsupported_type',
  claim_file_limit: 'conflict' };

/** A refusal with one of the contract's own codes, which is what the answer's `error` says. */
export class ClaimFailure extends WebappFailure {
  constructor(readonly claimCode: ClaimErrorCode, message: string) {
    super(KIND[claimCode], message);
    this.name = 'ClaimFailure';
  }
}
export const refuse = (code: ClaimErrorCode, message: string) => new ClaimFailure(code, message);
export const claimChanged = () => refuse('claim_changed', 'This claim changed since you opened it; reload it and try again');
