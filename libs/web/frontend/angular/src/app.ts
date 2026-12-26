import {
  ChangeDetectionStrategy,
  Component,
  InjectionToken,
  TransferState,
  computed,
  inject,
  makeStateKey,
} from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { Navigation } from './shared/navigation';
import { ButtonProgress } from './ui/actions/button-progress';
import { Alert } from './ui/feedback/alert';
import { PageLoader } from './ui/layout/page-loader/page-loader';
import { ThemeHost } from './ui/theme/theme-host';

export const ACCOUNT_STARTUP_ERROR = new InjectionToken<string>('Account startup error');
export const serverRenderedAccount = makeStateKey<boolean>('account-server-rendered');

@Component({
  selector: 'app-root',
  imports: [Alert, RouterOutlet, PageLoader],
  hostDirectives: [ThemeHost],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly buttonProgress = inject(ButtonProgress);
  protected readonly navigation = inject(Navigation);
  protected readonly startupError = inject(ACCOUNT_STARTUP_ERROR, { optional: true });
  protected readonly serverRendered = inject(TransferState).get(serverRenderedAccount, false);

  protected readonly starting = computed(() => this.startupError !== null && !this.navigation.initialRouteReady());
  protected readonly pageLoading = computed(() =>
    this.starting() ? !this.navigation.initialRouteFailed() : this.navigation.loading(),
  );
}
