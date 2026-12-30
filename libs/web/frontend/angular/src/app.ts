import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  InjectionToken,
  TransferState,
  computed,
  inject,
  makeStateKey,
  type Signal,
  type Type,
} from '@angular/core';
import { NgComponentOutlet } from '@angular/common';
import { RouterOutlet } from '@angular/router';

import { Navigation } from './shared/navigation';
import { ButtonProgress } from './ui/actions/button-progress';
import { Alert } from './ui/feedback/alert';
import { PageLoader } from './ui/layout/page-loader/page-loader';
import { ThemeHost } from './ui/theme/theme-host';

export const ACCOUNT_STARTUP_ERROR = new InjectionToken<string>('Account startup error');
export const APP_DOCUMENT_LAYER = new InjectionToken<{ component: Type<unknown>; coversNavigation: Signal<boolean> }>(
  'App document layer',
);
export const APP_NOTICE = new InjectionToken<Type<unknown>>('App notice component');
export const APP_UPDATE_NOTICE = new InjectionToken<Type<unknown>>('App update notice');
export const serverRenderedAccount = makeStateKey<boolean>('account-server-rendered');

@Component({
  selector: 'app-root',
  imports: [Alert, RouterOutlet, PageLoader, NgComponentOutlet],
  hostDirectives: [ThemeHost],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly buttonProgress = inject(ButtonProgress);
  protected readonly navigation = inject(Navigation);
  protected readonly startupError = inject(ACCOUNT_STARTUP_ERROR, { optional: true });
  protected readonly serverRendered = inject(TransferState).get(serverRenderedAccount, false);
  protected readonly notice = inject(APP_NOTICE, { optional: true });
  protected readonly documentLayer = inject(APP_DOCUMENT_LAYER, { optional: true });
  protected readonly updateNotice = inject(APP_UPDATE_NOTICE, { optional: true });

  protected readonly starting = computed(() => this.startupError !== null && !this.navigation.initialRouteReady());
  protected readonly pageLoading = computed(() =>
    this.starting()
      ? !this.navigation.initialRouteFailed()
      : this.navigation.loading() && this.documentLayer?.coversNavigation() !== true,
  );

  protected readonly updateNoticeInputs = { surface: inject<ElementRef<HTMLElement>>(ElementRef).nativeElement };
}
