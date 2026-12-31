import { describe, expect, it } from 'vitest';
import { addBusinessDays, businessDaysBetween, daysBetween, federalHolidays, isBusinessDay, newYorkInstant } from '../../src/claims/calendar.js';

const at = (day: string, hour: number) => new Date(newYorkInstant(day, hour)).toISOString();

describe('the claims calendar', () => {
  it('knows the eleven federal holidays of a year, on the day they are observed', () => {
    expect(federalHolidays(2027)).toEqual(['2027-01-01', '2027-01-18', '2027-02-15', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06',
      '2027-10-11', '2027-11-11', '2027-11-25', '2027-12-24']);
  });
  it('does not count weekends, holidays, nor the New Year observed the year before', () => {
    expect(['2027-07-04', '2027-07-05', '2027-07-10', '2027-12-31', '2027-12-24'].map(isBusinessDay)).toEqual([false, false, false, false, false]);
    expect(['2027-07-06', '2026-12-31', '2027-12-23'].map(isBusinessDay)).toEqual([true, true, true]);
  });
  it('counts business days after the day given', () => {
    expect(addBusinessDays('2026-12-31', 1)).toBe('2027-01-04');
    expect(addBusinessDays('2027-07-02', 5)).toBe('2027-07-12');
    expect(addBusinessDays('2027-01-09', 1)).toBe('2027-01-11');
  });
  it('counts the business days left from one day through another, without the first', () => {
    expect(businessDaysBetween('2027-01-13', '2027-01-15')).toBe(2);
    // A weekend and a holiday in between; and from a day that is not one of them.
    expect(businessDaysBetween('2027-01-15', '2027-01-20')).toBe(2);
    expect(businessDaysBetween('2027-01-16', '2027-01-19')).toBe(1);
    expect(businessDaysBetween('2027-01-15', '2027-01-15')).toBe(0);
    expect(businessDaysBetween('2027-01-20', '2027-01-15')).toBe(0);
  });
  it('gives the instant of an hour in New York, in winter, in summer and around the change', () => {
    expect(at('2027-01-15', 9)).toBe('2027-01-15T14:00:00.000Z');
    expect(at('2027-03-15', 9)).toBe('2027-03-15T13:00:00.000Z');
    expect(at('2027-03-14', 9)).toBe('2027-03-14T13:00:00.000Z');
    expect(at('2027-11-07', 9)).toBe('2027-11-07T14:00:00.000Z');
    expect(at('2027-03-14', 0)).toBe('2027-03-14T05:00:00.000Z');
  });
  it('counts calendar days', () => {
    expect(daysBetween('2027-02-27', '2027-03-01')).toBe(2);
    expect(daysBetween('2027-03-01', '2027-02-27')).toBe(-2);
  });
});
