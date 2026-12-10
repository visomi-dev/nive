import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { LedgerDay } from './ledger-day';

@Component({ template: '' })
class LedgerDayHost {
  readonly today = inject(LedgerDay).today;
}

it('refreshes the local day and replaces the midnight timer on focus and visibility changes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 3, 1, 23));
  const schedule = vi.spyOn(window, 'setTimeout');
  const cancel = vi.spyOn(window, 'clearTimeout');
  const fixture = TestBed.createComponent(LedgerDayHost);
  const { today } = fixture.componentInstance;
  const hour = 60 * 60 * 1000;
  const midnightTimer = (delay: number) => {
    const index = schedule.mock.calls.findIndex(([, scheduledDelay]) => scheduledDelay === delay);

    expect(index).toBeGreaterThanOrEqual(0);

    return { callback: schedule.mock.calls[index][0], id: schedule.mock.results[index].value };
  };

  try {
    await fixture.whenStable();

    expect(today()).toBe('2026-04-01');
    const original = midnightTimer(hour);

    vi.setSystemTime(new Date(2026, 3, 2, 7));
    window.dispatchEvent(new Event('focus'));

    expect(today()).toBe('2026-04-02');
    expect(cancel).toHaveBeenCalledWith(original.id);
    const afterFocus = midnightTimer(17 * hour);

    vi.setSystemTime(new Date(2026, 3, 3, 23, 30));
    document.dispatchEvent(new Event('visibilitychange'));

    expect(today()).toBe('2026-04-03');
    expect(cancel).toHaveBeenCalledWith(afterFocus.id);
    const afterVisibility = midnightTimer(hour / 2);

    vi.setSystemTime(new Date(2026, 3, 4));
    afterVisibility.callback();

    expect(today()).toBe('2026-04-04');
    const afterMidnight = midnightTimer(24 * hour);

    TestBed.resetTestingModule();

    expect(cancel).toHaveBeenCalledWith(afterMidnight.id);
    vi.setSystemTime(new Date(2026, 3, 5));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));

    expect(today()).toBe('2026-04-04');
  } finally {
    TestBed.resetTestingModule();
    schedule.mockRestore();
    cancel.mockRestore();
    vi.useRealTimers();
  }
});
