export function suggestedPaymentDate(paymentDay: number, now: Date, timeZone: string, localTime = '09:00'): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const date = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  // Work in calendar days in the selected zone, using UTC to avoid the host's clock transitions.
  const today = new Date(`${date['year']}-${date['month']}-${date['day']}T00:00:00Z`);
  const due = new Date(today);
  const lastDay = (month: Date) => new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate();

  due.setUTCDate(Math.min(paymentDay, lastDay(due)));

  if (due < today) {
    due.setUTCMonth(due.getUTCMonth() + 1, 1);
    due.setUTCDate(Math.min(paymentDay, lastDay(due)));
  }

  due.setUTCDate(due.getUTCDate() - 2);

  if (`${date['hour']}:${date['minute']}` >= localTime) {
    today.setUTCDate(today.getUTCDate() + 1);
  }

  return (due < today ? today : due).toISOString().slice(0, 10);
}
