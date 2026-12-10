import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { LedgerDay } from './ledger-day';

@Component({ template: '' })
class LedgerDayHost {
  readonly today = inject(LedgerDay).today;
}

it('refreshes the local day at least once a minute and on focus and visibility changes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 3, 1, 23));
  const schedule = vi.spyOn(window, 'setTimeout');
  const cancel = vi.spyOn(window, 'clearTimeout');
  const fixture = TestBed.createComponent(LedgerDayHost);
  const { today } = fixture.componentInstance;
  const minute = 60_000;
  const scheduledRefresh = (delay: number) => {
    const index = schedule.mock.calls.map(([, scheduledDelay]) => scheduledDelay).lastIndexOf(delay);

    expect(index).toBeGreaterThanOrEqual(0);

    return { callback: schedule.mock.calls[index][0], id: schedule.mock.results[index].value };
  };

  try {
    await fixture.whenStable();

    expect(today()).toBe('2026-04-01');
    const original = scheduledRefresh(minute);

    vi.setSystemTime(new Date(2026, 3, 2, 1));
    original.callback();

    expect(today()).toBe('2026-04-02');
    const afterPeriodicCheck = scheduledRefresh(minute);

    vi.setSystemTime(new Date(2026, 3, 3, 7));
    window.dispatchEvent(new Event('focus'));

    expect(today()).toBe('2026-04-03');
    expect(cancel).toHaveBeenCalledWith(afterPeriodicCheck.id);
    const afterFocus = scheduledRefresh(minute);

    vi.setSystemTime(new Date(2026, 3, 4, 23, 59, 30));
    document.dispatchEvent(new Event('visibilitychange'));

    expect(today()).toBe('2026-04-04');
    expect(cancel).toHaveBeenCalledWith(afterFocus.id);
    const afterVisibility = scheduledRefresh(minute / 2);

    vi.setSystemTime(new Date(2026, 3, 5));
    afterVisibility.callback();

    expect(today()).toBe('2026-04-05');
    const afterMidnight = scheduledRefresh(minute);

    TestBed.resetTestingModule();

    expect(cancel).toHaveBeenCalledWith(afterMidnight.id);
    vi.setSystemTime(new Date(2026, 3, 6));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));

    expect(today()).toBe('2026-04-05');
  } finally {
    TestBed.resetTestingModule();
    schedule.mockRestore();
    cancel.mockRestore();
    vi.useRealTimers();
  }
});
