const dayMs = 24 * 60 * 60 * 1000;

export function paymentZone(zone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

export function validPaymentZone(zone: string): boolean {
  if (!/^[a-z][a-z0-9_+.-]*(\/[a-z0-9_+.-]+)*$/i.test(zone)) {
    return false;
  }

  try {
    paymentZone(zone);

    return true;
  } catch {
    return false;
  }
}

function wallTime(zone: Intl.DateTimeFormat, instant: number): string {
  const parts = Object.fromEntries(zone.formatToParts(instant).map(({ type, value }) => [type, value]));

  return `${parts['year'].padStart(4, '0')}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}`;
}

export function paymentLocalDate(zone: Intl.DateTimeFormat, instant: Date): string {
  return wallTime(zone, instant.getTime()).slice(0, 10);
}

export function paymentInstant(date: string, time: string, zone: Intl.DateTimeFormat): Date {
  const wall = Date.parse(`${date}T${time.slice(0, 5)}:00Z`);
  const candidates = [
    ...new Set(
      [wall - dayMs, wall, wall + dayMs].map((sample) => {
        const offset = Date.parse(`${wallTime(zone, sample)}Z`) - sample;

        return wall - offset;
      }),
    ),
  ].sort((left, right) => left - right);

  // Earlier instant in an overlap. In a gap, shift forward by the transition's offset change.
  return new Date(
    candidates.find((candidate) => Date.parse(`${wallTime(zone, candidate)}Z`) >= wall) ?? candidates.at(-1)!,
  );
}

export function paymentTomorrow(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + dayMs).toISOString().slice(0, 10);
}

function clampedDate(month: string, day: number): string {
  const last = new Date(`${month}-01T00:00:00Z`);

  last.setUTCMonth(last.getUTCMonth() + 1, 0);

  return `${month}-${String(Math.min(day, last.getUTCDate())).padStart(2, '0')}`;
}

export function nextMonthlyPayment(
  reminder: { localDate: string; localTime: string; originalDay: number },
  now: Date,
  zone: Intl.DateTimeFormat,
) {
  const currentMonth = paymentLocalDate(zone, now).slice(0, 7);
  const plannedMonth = reminder.localDate.slice(0, 7);
  let month = plannedMonth < currentMonth ? currentMonth : plannedMonth;
  let localDate = clampedDate(month, reminder.originalDay);
  let nextSendAt = paymentInstant(localDate, reminder.localTime, zone);

  if (nextSendAt <= now) {
    const next = new Date(`${month}-01T00:00:00Z`);

    next.setUTCMonth(next.getUTCMonth() + 1);
    month = next.toISOString().slice(0, 7);
    localDate = clampedDate(month, reminder.originalDay);
    nextSendAt = paymentInstant(localDate, reminder.localTime, zone);
  }

  return { localDate, nextSendAt };
}

export function withinPaymentWindow(due: Date, now: Date): boolean {
  return due.getTime() >= now.getTime() - dayMs;
}

export function monthlyPaymentWithinWindow(
  reminder: { localDate: string; localTime: string; originalDay: number },
  now: Date,
  zone: Intl.DateTimeFormat,
): boolean {
  const justBeforeWindow = new Date(now.getTime() - dayMs - 1);

  return nextMonthlyPayment(reminder, justBeforeWindow, zone).nextSendAt <= now;
}
