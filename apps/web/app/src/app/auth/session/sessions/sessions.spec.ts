import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { Methods, type SessionEntry } from '@nive/web-angular/auth/session/methods';
import { Action } from '@nive/web-angular/auth/shared/action';

import { Sessions } from './sessions';

it.each(['short', 'long', 'failure'] as const)('handles a %s session list request', async (outcome) => {
  let resolve!: (value: { sessions: SessionEntry[] }) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<{ sessions: SessionEntry[] }>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  const sessions = vi.fn().mockReturnValue(result);

  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: {} }],
  }).overrideComponent(Sessions, {
    set: { providers: [Action, { provide: Methods, useValue: { sessions } }] },
  });

  document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    const fixture = TestBed.createComponent(Sessions);

    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;

    expect(sessions).toHaveBeenCalledOnce();
    expect(host.querySelector('h1')?.textContent?.trim()).toBe('Sessions');
    vi.advanceTimersByTime(outcome === 'long' ? 2199 : 100);
    fixture.detectChanges();
    expect(host.querySelector('[data-loading-skeleton]')).toBeNull();

    if (outcome === 'long') {
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(host.querySelector('[data-loading-skeleton] [role=status]')?.textContent).toContain('Loading…');
    }

    if (outcome === 'failure') {
      reject(new HttpErrorResponse({ status: 503 }));
    } else {
      resolve({
        sessions: [
          {
            id: 'synthetic-session',
            createdAt: '2026-12-20T00:00:00Z',
            expiresAt: '2026-12-30T00:00:00Z',
            current: true,
          },
        ],
      });
    }

    await vi.advanceTimersByTimeAsync(0);

    fixture.detectChanges();

    expect(host.querySelector('app-loading-skeleton')).toBeNull();

    if (outcome === 'failure') {
      expect(host.querySelector('[role=alert]')?.textContent).toContain('Try again later.');
    } else {
      expect(host.querySelector('h2')?.textContent).toBe('Current session');
    }
  } finally {
    vi.useRealTimers();
    document.documentElement.style.removeProperty('--ui-loading-delay-ms');
  }
});
