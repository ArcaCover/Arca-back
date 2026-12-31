import { addDays, newYorkDay } from '../assessment/repository.js';

export { addDays, newYorkDay };

const DAY_MS = 86_400_000;
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
const weekday = (day: string) => utc(day).getUTCDay();
const pad = (value: number) => String(value).padStart(2, '0');

/** The nth given weekday of a month (n = -1: the last one). */
function nthWeekday(year: number, month: number, day: number, n: number): string {
  if (n > 0) {
    const first = `${year}-${pad(month)}-01`;
    return addDays(first, (day - weekday(first) + 7) % 7 + (n - 1) * 7);
  }
  const last = addDays(month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01`, -1);
  return addDays(last, -((weekday(last) - day + 7) % 7));
}
/** A holiday with a fixed date is observed on the Friday before a Saturday, or on the Monday after a Sunday. */
function observed(day: string): string {
  const on = weekday(day);
  return on === 6 ? addDays(day, -1) : on === 0 ? addDays(day, 1) : day;
}

/** The eleven US federal holidays of a year, on the day they are observed (5 U.S.C. 6103). */
export function federalHolidays(year: number): string[] {
  return [observed(`${year}-01-01`), nthWeekday(year, 1, 1, 3), nthWeekday(year, 2, 1, 3), nthWeekday(year, 5, 1, -1),
    observed(`${year}-06-19`), observed(`${year}-07-04`), nthWeekday(year, 9, 1, 1), nthWeekday(year, 10, 1, 2),
    observed(`${year}-11-11`), nthWeekday(year, 11, 4, 4), observed(`${year}-12-25`)];
}

/** Monday to Friday, minus the federal holidays (DN-15 §6). */
export function isBusinessDay(day: string): boolean {
  const on = weekday(day);
  if (on === 0 || on === 6) return false;
  const year = Number(day.slice(0, 4));
  // New Year's Day on a Saturday is observed on December 31 of the year before.
  return !federalHolidays(year).includes(day) && !federalHolidays(year + 1).includes(day);
}
/** The nth business day after this one, which never counts itself. */
export function addBusinessDays(day: string, count: number): string {
  let current = day;
  for (let left = count; left > 0;) {
    current = addDays(current, 1);
    if (isBusinessDay(current)) left -= 1;
  }
  return current;
}
/** The business days after one day, through another: what is left of a count that ends on it. None when it is not later. */
export function businessDaysBetween(from: string, to: string): number {
  let count = 0;
  for (let day = addDays(from, 1); day <= to; day = addDays(day, 1)) if (isBusinessDay(day)) count += 1;
  return count;
}
/** Calendar days from one day to another; negative when the second comes first. */
export const daysBetween = (from: string, to: string) => Math.round((utc(to).getTime() - utc(from).getTime()) / DAY_MS);

const OFFSET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric',
  day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
function newYorkOffsetMs(instant: number): number {
  const parts = Object.fromEntries(OFFSET.formatToParts(new Date(instant)).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!) - Math.floor(instant / 1000) * 1000;
}
/** The instant of an hour of a day in New York, in milliseconds. The hours used here are never the ones a clock change skips. */
export function newYorkInstant(day: string, hour: number): number {
  const asUtc = utc(day).getTime() + hour * 3_600_000;
  return asUtc - newYorkOffsetMs(asUtc - newYorkOffsetMs(asUtc));
}
