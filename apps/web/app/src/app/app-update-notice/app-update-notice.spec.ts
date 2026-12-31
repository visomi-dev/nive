import { DestroyRef, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DocumentWork } from '@nive/web-angular/shared/document-work';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { expect, it, vi } from 'vitest';

import { AppUpdateNotice } from './app-update-notice';
import { AppUpdates } from './app-updates';

function setup() {
  const ready = signal(true);
  const failed = signal(false);
  const navigating = signal(false);
  const available = signal(false);
  const versionReady = signal(false);
  const reload = vi.fn();
  const surface = document.createElement('main');
  const field = document.createElement('input');

  surface.append(field);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Navigation, useValue: { active: navigating, initialRouteReady: ready, initialRouteFailed: failed } },
      {
        provide: AppUpdates,
        useValue: { available, canApply: available, canApplyAutomatically: versionReady, reload },
      },
    ],
  });

  const fixture = TestBed.createComponent(AppUpdateNotice);

  fixture.componentRef.setInput('surface', surface);
  fixture.detectChanges();

  const host = fixture.nativeElement as HTMLElement;
  const dialog = host.querySelector('dialog')!;

  dialog.showModal = () => {
    dialog.open = true;
  };

  dialog.close = () => {
    dialog.open = false;
    dialog.dispatchEvent(new Event('close'));
  };

  return {
    ready,
    failed,
    navigating,
    field,
    reload,
    dialog,
    work: TestBed.inject(DocumentWork),
    protect: (active: () => boolean, kind?: 'vault' | 'work') =>
      TestBed.inject(DocumentWork).protect(active, fixture.componentRef.injector.get(DestroyRef), kind),
    showUpdate: () => {
      versionReady.set(true);
      available.set(true);
      fixture.detectChanges();
    },
    showRecovery: () => {
      available.set(true);
      fixture.detectChanges();
    },
    render: () => fixture.detectChanges(),
    update: () => host.querySelector<HTMLButtonElement>('div > button')!.click(),
  };
}

it('reloads automatically after a clean entry finishes startup', () => {
  const { ready, reload, showUpdate, render } = setup();

  ready.set(false);
  showUpdate();
  expect(reload).not.toHaveBeenCalled();
  ready.set(true);
  render();
  expect(reload).toHaveBeenCalledExactlyOnceWith(true);
});

it('waits for both vaults to lock', () => {
  const { protect, reload, showUpdate, render } = setup();
  const personal = signal(true);
  const household = signal(true);

  protect(personal, 'vault');
  protect(household, 'vault');
  showUpdate();
  expect(reload).not.toHaveBeenCalled();
  personal.set(false);
  render();
  expect(reload).not.toHaveBeenCalled();
  household.set(false);
  render();
  expect(reload).toHaveBeenCalledExactlyOnceWith(true);
});

it('waits for an active operation to settle', () => {
  const { protect, reload, showUpdate, render } = setup();
  const working = signal(true);

  protect(working);
  showUpdate();
  expect(reload).not.toHaveBeenCalled();
  working.set(false);
  render();
  expect(reload).toHaveBeenCalledExactlyOnceWith(true);
});

it('defers queued sync even after the vault locks', () => {
  const { work, protect, reload, showUpdate, render } = setup();
  const unlocked = signal(true);

  protect(unlocked, 'vault');
  work.setPending('synthetic-scope', true);
  showUpdate();
  unlocked.set(false);
  render();
  expect(reload).not.toHaveBeenCalled();
  work.setPending('synthetic-scope', false);
  render();
  expect(reload).toHaveBeenCalledExactlyOnceWith(true);
});

it('requires confirmation for form content and preserves it on cancel', () => {
  const { field, dialog, reload, showUpdate, render, update } = setup();

  field.value = 'synthetic@example.test';
  showUpdate();
  expect(reload).not.toHaveBeenCalled();
  update();
  expect(dialog.open).toBe(true);
  dialog.querySelectorAll('button')[1].click();
  expect(field.value).toBe('synthetic@example.test');
  expect(reload).not.toHaveBeenCalled();
  render();
  update();
  dialog.querySelectorAll('button')[0].click();
  expect(reload).toHaveBeenCalledExactlyOnceWith(false);
});

it('applies a requested update without confirmation when the open vault has no draft', () => {
  const { protect, dialog, reload, showUpdate, update } = setup();

  protect(() => true, 'vault');
  showUpdate();
  update();
  expect(dialog.open).toBe(false);
  expect(reload).toHaveBeenCalledExactlyOnceWith(false);
});

it('waits for the person to recover from a missing initial route', () => {
  const { ready, failed, navigating, reload, showRecovery, render, update } = setup();

  ready.set(false);
  failed.set(true);
  navigating.set(true);
  showRecovery();
  update();
  navigating.set(false);
  render();
  expect(reload).not.toHaveBeenCalled();
  update();
  expect(reload).toHaveBeenCalledExactlyOnceWith(false);
});
