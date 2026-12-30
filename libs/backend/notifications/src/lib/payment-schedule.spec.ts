import { describe, expect, it } from 'vitest';

import {
  monthlyPaymentWithinWindow,
  nextMonthlyPayment,
  paymentInstant,
  paymentLocalDate,
  paymentTomorrow,
  paymentZone,
  validPaymentZone,
  withinPaymentWindow,
} from './payment-schedule';

describe('payment reminder schedules', () => {
  it.each([
    ['2027-01-31', '2027-02-28'],
    ['2028-01-31', '2028-02-29'],
    ['2028-02-29', '2028-03-31'],
    ['2028-03-31', '2028-04-30'],
    ['2028-04-30', '2028-05-31'],
    ['2028-12-31', '2029-01-31'],
  ])('keeps day 31 from %s to %s', (localDate, expected) => {
    const zone = paymentZone('UTC');
    const now = paymentInstant(localDate, '09:00', zone);

    expect(nextMonthlyPayment({ localDate, localTime: '09:00', originalDay: 31 }, now, zone)).toEqual({
      localDate: expected,
      nextSendAt: new Date(`${expected}T09:00:00Z`),
    });
  });

  it('fast-forwards missed months to the first future occurrence', () => {
    const zone = paymentZone('America/Mexico_City');
    const reminder = { localDate: '2023-01-31', localTime: '09:00', originalDay: 31 };

    expect(nextMonthlyPayment(reminder, new Date('2027-04-30T14:59:00Z'), zone)).toEqual({
      localDate: '2027-04-30',
      nextSendAt: new Date('2027-04-30T15:00:00Z'),
    });
    expect(nextMonthlyPayment(reminder, new Date('2027-04-30T15:00:00Z'), zone).localDate).toBe('2027-05-31');
  });

  it.each([
    ['2027-03-14', '02:30', 'America/New_York', '2027-03-14T07:30:00Z'],
    ['2027-11-07', '01:30', 'America/New_York', '2027-11-07T05:30:00Z'],
    ['2027-10-03', '02:15', 'Australia/Lord_Howe', '2027-10-02T15:45:00Z'],
    ['2027-01-15', '09:00', 'Asia/Kathmandu', '2027-01-15T03:15:00Z'],
    ['2027-01-15', '09:00', 'Etc/GMT+5', '2027-01-15T14:00:00Z'],
  ])('resolves %s %s in %s', (date, time, zone, expected) => {
    expect(validPaymentZone(zone)).toBe(true);
    expect(paymentInstant(date, time, paymentZone(zone))).toEqual(new Date(expected));
  });

  it('uses the local calendar for tomorrow and rejects fixed offsets and unknown zones', () => {
    const zone = paymentZone('Pacific/Auckland');

    expect(paymentTomorrow(paymentLocalDate(zone, new Date('2027-12-31T18:00:00Z')))).toBe('2028-01-02');
    expect(validPaymentZone('+06:00')).toBe(false);
    expect(validPaymentZone('Invalid/Test')).toBe(false);
  });

  it('accepts a late occurrence up to 24 hours after its instant', () => {
    const due = new Date('2027-03-13T14:00:00Z');

    expect(withinPaymentWindow(due, new Date('2027-03-14T14:00:00Z'))).toBe(true);
    expect(withinPaymentWindow(due, new Date('2027-03-14T14:00:00.001Z'))).toBe(false);
  });

  it('finds a recent monthly occurrence even when the saved date is several months old', () => {
    const zone = paymentZone('UTC');
    const reminder = { localDate: '2027-01-31', localTime: '09:00', originalDay: 31 };

    expect(monthlyPaymentWithinWindow(reminder, new Date('2027-05-01T09:00:00Z'), zone)).toBe(true);
    expect(monthlyPaymentWithinWindow(reminder, new Date('2027-05-01T09:00:00.001Z'), zone)).toBe(false);
  });
});
