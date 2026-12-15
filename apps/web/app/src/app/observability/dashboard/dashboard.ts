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

import {
  isAgentActivityKey,
  isHouseholdOperationKey,
  type ObservabilitySnapshot,
  type TelemetryKind,
} from '@visomi-stack/web-shared-observability';

function dashboardSection(key: string): 'summary' | 'household' | 'product' | 'usage' | 'agent' {
  if (isAgentActivityKey(key)) {
    return 'agent';
  }

  if (isHouseholdOperationKey(key)) {
    return 'household';
  }

  if (key.startsWith('product_flow ')) {
    return 'product';
  }

  if (key.startsWith('usage ')) {
    return 'usage';
  }

  return 'summary';
}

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
  protected readonly sections = computed(() => {
    const snapshot = this.snapshot();

    if (snapshot?.state !== 'ready') {
      return [];
    }

    return [
      {
        id: 'observability-summary',
        title: $localize`:@@observabilitySummary:Operations and flows`,
        failuresTitle: $localize`:@@observabilityFailures:Recent failures`,
        emptyMessage: $localize`:@@observabilityEmpty:No matching traces in the last 24 hours.`,
        type: 'summary',
      },
      {
        id: 'observability-household',
        title: $localize`:@@observabilityHousehold:Household operations`,
        failuresTitle: $localize`:@@observabilityHouseholdFailures:Recent household failures`,
        emptyMessage: $localize`:@@observabilityHouseholdEmpty:No household operations in the returned traces.`,
        type: 'household',
      },
      {
        id: 'observability-product-flows',
        title: $localize`:@@observabilityProductFlows:Nive browser flows`,
        failuresTitle: $localize`:@@observabilityProductFailures:Recent Nive browser flow failures`,
        emptyMessage: $localize`:@@observabilityProductEmpty:No Nive browser flows in the returned traces.`,
        type: 'product',
      },
      {
        id: 'observability-agent',
        title: $localize`:@@observabilityAgent:Agent`,
        failuresTitle: $localize`:@@observabilityAgentFailures:Recent agent failures`,
        emptyMessage: $localize`:@@observabilityAgentEmpty:No runtime or MCP activity in the returned traces.`,
        type: 'agent',
      },
    ].map((section) => ({
      ...section,
      groups: snapshot.groups.filter(({ key }) => dashboardSection(key) === section.type),
      failures: snapshot.failures.filter(({ key }) => dashboardSection(key) === section.type),
    }));
  });
  protected readonly usage = computed(() => {
    const snapshot = this.snapshot();

    return snapshot?.state === 'ready' ? snapshot.groups.filter(({ kind }) => kind === 'usage') : [];
  });

  protected readonly failureRateLabel = $localize`:@@observabilityFailureRate:Failure rate`;
  protected readonly cancelledLabel = $localize`:@@observabilityCancelled:Cancelled`;
  protected readonly countLabel = $localize`:@@observabilityCount:Count`;
  protected readonly p50Label = $localize`:@@observabilityP50:p50 (ms)`;
  protected readonly p95Label = $localize`:@@observabilityP95:p95 (ms)`;
  protected readonly kindLabels = {
    operation: $localize`:@@observabilityOperation:Operation`,
    flow: $localize`:@@observabilityFlow:Browser flow`,
    phase: $localize`:@@observabilityPhase:Vault phase`,
    product_flow: $localize`:@@observabilityProductPhase:Nive flow phase`,
    usage: $localize`:@@observabilityUsage:Product usage`,
    agent: $localize`:@@observabilityAgentActivity:Runtime or MCP activity`,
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
