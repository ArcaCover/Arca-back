import type { ClaimNoticeKind } from '@arca/contracts';
import type { EmailMessage } from '../webapp/mailer.js';

type Copy = { subject: (caseNumber: string) => string; news: (caseNumber: string) => string };
/**
 * What each email says. It never leaves ARCA's hands with anything of the case, and a decision does not say which: an inbox is read by
 * more people than the claim is. Null is for ARCA alone, in the app: writing one of those to a firm is a mistake, and is refused.
 */
const COPY: Readonly<Record<ClaimNoticeKind, Copy | null>> = {
  claim_received: { subject: id => `We received your report ${id}`,
    news: id => `ARCA received your report. Its case number is ${id}, and it is now under review.` },
  circumstance_logged: { subject: id => `We logged your report ${id}`,
    news: id => `ARCA logged your report. Its case number is ${id}. If anything changes, tell us from its page.` },
  info_requested: { subject: id => `We need information for claim ${id}`, news: id => `ARCA asked your firm for information about claim ${id}.` },
  info_reminder: { subject: id => `Reminder: we need information for claim ${id}`,
    news: id => `ARCA is still waiting for the information it asked your firm for about claim ${id}.` },
  decision_available: { subject: id => `There is a decision on claim ${id}`,
    news: id => `ARCA made a decision on claim ${id}. You can read it on its page.` },
  claim_resolved: { subject: id => `Claim ${id} is resolved`, news: id => `ARCA marked claim ${id} as resolved.` },
  claim_closed: { subject: id => `Claim ${id} is closed`, news: id => `Claim ${id} is now closed.` },
  claim_queued: null, info_provided: null, claim_on_hold: null, urgent_circumstance: null, review_requested: null, target_missed: null,
};
const SIGN_IN = "The link asks you to sign in to your firm's ARCA account. This email leaves out the details of the case to keep them confidential.";
const longDate = (day: string) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

/** An email about a claim, in the form of invitationEmail. All of it is our own text, a number, a day and our own address: nothing to escape. */
export function claimEmail(input: { id: string; to: string; from: string; kind: ClaimNoticeKind; caseNumber: string; dueDate: string | null;
  claimUrl: string }): EmailMessage {
  const copy = COPY[input.kind];
  if (!copy) throw new Error(`No email says ${input.kind}`);
  const news = copy.news(input.caseNumber), due = input.dueDate ? [`The due date is ${longDate(input.dueDate)}.`] : [];
  return { from: input.from, to: input.to, subject: copy.subject(input.caseNumber),
    text: [news, ...due, '', 'Open the claim:', input.claimUrl, '', SIGN_IN].join('\n'),
    html: [`<p>${[news, ...due].join(' ')}</p>`, `<p><a href="${input.claimUrl}">Open the claim</a></p>`, `<p>${SIGN_IN}</p>`].join('\n'),
    // The email, not the attempt: Resend sends it once however many times it is tried.
    idempotencyKey: `claim-${input.id}` };
}
