import { DatePipe, DecimalPipe, PercentPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { afterNextRender, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import { isAdminSession, Session } from '../../auth/session/session';
import { NavigationHeading } from '../../shared/navigation-heading';
import { Alert, Button, Card, Code, Heading, Loader, Table, Text } from '../../ui';
import { BrowserTelemetry, measureFlow } from '../browser-telemetry';

import { ObservabilityDashboardApi } from './dashboard-api';

import type { ObservabilitySnapshot, TelemetryKind } from '@visomi-stack/web-shared-observability';

@Component({
  selector: 'app-observability-dashboard',
  imports: [
    Alert,
    Button,
    Card,
    Code,
    Heading,
    Loader,
    Table,
    Text,
    NavigationHeading,
    DatePipe,
    DecimalPipe,
    PercentPipe,
  ],
  templateUrl: './dashboard.html',
})
export class ObservabilityDashboard {
  private readonly api = inject(ObservabilityDashboardApi);
  private readonly destroy = inject(DestroyRef);
  private readonly session = inject(Session);
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });

  private readonly result = signal<ObservabilitySnapshot | { state: 'denied' } | null>(null);

  protected readonly example = signal<'idle' | 'running' | 'done' | 'error'>('idle');

  protected readonly snapshot = computed(() =>
    isAdminSession(this.session) ? this.result() : { state: 'denied' as const },
  );

  protected readonly failureRateLabel = $localize`:@@observabilityFailureRate:Failure rate`;
  protected readonly cancelledLabel = $localize`:@@observabilityCancelled:Cancelled`;
  protected readonly kindLabels = {
    operation: $localize`:@@observabilityOperation:Operation`,
    flow: $localize`:@@observabilityFlow:Browser flow`,
    phase: $localize`:@@observabilityPhase:Vault phase`,
    signal: $localize`:@@observabilitySignal:Signal`,
  } satisfies Record<TelemetryKind, string>;
  protected readonly outcomeLabels = {
    error: $localize`:@@observabilityFailed:Error`,
    rejected: $localize`:@@observabilityRejected:Rejected`,
  };

  protected async refresh(): Promise<void> {
    this.result.set(null);

    try {
      const result = await firstValueFrom(this.api.snapshot().pipe(takeUntilDestroyed(this.destroy)));

      this.result.set(result);
    } catch (error) {
      if (error instanceof HttpErrorResponse && (error.status === 401 || error.status === 403)) {
        this.result.set({ state: 'denied' });
        void this.session.load(true);
      } else {
        this.result.set({ state: 'query_error' });
      }
    }
  }

  protected async runExample(): Promise<void> {
    this.example.set('running');

    try {
      await measureFlow(this.telemetry, 'telemetry_example', async () => {
        const result = await firstValueFrom(this.api.example().pipe(takeUntilDestroyed(this.destroy)), {
          defaultValue: undefined,
        });

        if (!result) {
          throw new DOMException('Navigation cancelled', 'AbortError');
        }
      });

      this.example.set('done');
    } catch {
      this.example.set('error');
    }
  }

  private readonly loadSnapshot = afterNextRender(() => void this.refresh());
}
