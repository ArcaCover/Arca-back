import { CLAIM_FILE_MAX_BYTES, CLAIM_FILES_MAX } from '@arca/contracts';

/**
 * Every adjustable number of insurance claims (DN-15 §6), apart from the underwriting config, which policies already issued freeze.
 * A version never changes once a claim was opened with it: a new number is a new version, and each claim keeps its own.
 */
export type ClaimsConfig = {
  readonly version: string;
  /** More calendar days than this between knowing and reporting flags `late_notice`. It never denies. */
  readonly lateNoticeDays: number;
  /** After the policy ends. A report from this day on is `out_of_period`: accepted, and flagged. */
  readonly extendedReportingDays: number;
  /** The calendar days a firm has to ask for the review of a denial, which then closes. */
  readonly reviewWindowDays: number;
  /** The calendar days a resolved claim stays before it closes. */
  readonly closeAfterDays: number;
  readonly humanContactBusinessDays: number;
  readonly coverageBusinessDays: number;
  /** With a court or regulator deadline, in clock hours. */
  readonly urgentCoverageHours: number;
  readonly statusUpdateBusinessDays: number;
  /** What the console proposes when it asks the firm for information. */
  readonly infoDueBusinessDays: number;
  /** Calendar days around the due date. The day after the last one, the claim is on hold. */
  readonly reminderDays: readonly number[];
  /** New York hours: when a day's reminders go out, and when a target counted in business days ends. */
  readonly reminderHour: number;
  readonly businessDayEndsHour: number;
  readonly documentsMax: number;
  readonly documentMaxBytes: number;
  readonly documentLinkSeconds: number;
  /** Per organization, over 24 hours: each report takes a case number for good and mails whatever address it names. */
  readonly draftsPerDay: number;
  readonly reportsPerDay: number;
};

const VERSIONS: Readonly<Record<string, ClaimsConfig>> = Object.freeze({
  '1.0.0': Object.freeze({
    version: '1.0.0', lateNoticeDays: 30, extendedReportingDays: 60, reviewWindowDays: 30, closeAfterDays: 30,
    humanContactBusinessDays: 1, coverageBusinessDays: 5, urgentCoverageHours: 24, statusUpdateBusinessDays: 10, infoDueBusinessDays: 10,
    reminderDays: Object.freeze([-2, 0, 3]), reminderHour: 9, businessDayEndsHour: 17,
    documentsMax: CLAIM_FILES_MAX, documentMaxBytes: CLAIM_FILE_MAX_BYTES, documentLinkSeconds: 300,
    draftsPerDay: 30, reportsPerDay: 30,
  }),
});
/** The one new claims are opened with. */
export const CLAIMS_CONFIG: ClaimsConfig = VERSIONS['1.0.0']!;
export function claimsConfig(version: string): ClaimsConfig {
  const config = VERSIONS[version];
  if (!config) throw new Error(`Unknown claims config ${version}`);
  return config;
}
