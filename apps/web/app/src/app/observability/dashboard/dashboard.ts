import { DatePipe, DecimalPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { afterNextRender, Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import { isAdminSession, Session } from '../../auth/session/session';
import { NavigationHeading } from '../../shared/navigation-heading';
import { Skeleton, LoadingSkeleton, Alert, Button, Card, Code, Heading, Label, Select, Text } from '../../ui';
import { BrowserTelemetry, measureFlow } from '../browser-telemetry';

import { ObservabilityDashboardApi } from './dashboard-api';
import { ActivityTable } from './activity-table/activity-table';
import { FeatureCharts } from './feature-charts/feature-charts';

import {
  telemetryFeatures,
  telemetryWindowHours,
  telemetryWindows,
  type ObservabilitySnapshot,
  type TelemetryFailure,
  type TelemetryFeature,
  type TelemetryGroup,
  type TelemetrySelection,
} from '@visomi-stack/web-shared-observability';

@Component({
  selector: 'app-observability-dashboard',
  imports: [
    Skeleton,
    LoadingSkeleton,
    Alert,
    Button,
    Card,
    Code,
    Heading,
    Label,
    Select,
    Text,
    NavigationHeading,
    DatePipe,
    DecimalPipe,
    FeatureCharts,
    ActivityTable,
  ],
  templateUrl: './dashboard.html',
})
export class ObservabilityDashboard {
  private readonly api = inject(ObservabilityDashboardApi);
  private readonly destroy = inject(DestroyRef);
  private readonly session = inject(Session);
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });

  private readonly result = signal<ObservabilitySnapshot | { state: 'denied' } | null>(null);

  private request = 0;

  protected readonly selection = signal<TelemetrySelection>({ window: '24h' });
  protected readonly operations = signal<string[]>([]);
  protected readonly example = signal<'idle' | 'running' | 'done' | 'error'>('idle');

  protected readonly snapshot = computed(() =>
    isAdminSession(this.session) ? this.result() : { state: 'denied' as const },
  );
  protected readonly sections = computed(() => {
    const snapshot = this.snapshot();

    if (snapshot?.state !== 'ready') {
      return [];
    }

    const general = {
      groups: [
        ...snapshot.backend.groups,
        ...snapshot.usage.groups.filter(({ kind }) => kind === 'flow' || kind === 'phase' || kind === 'signal'),
      ],
      failures: [...snapshot.backend.failures, ...snapshot.usage.failures].sort((a, b) => b.at - a.at),
    };

    return [
      {
        id: 'observability-summary',
        title: $localize`:@@observabilitySummary:Operations and flows`,
        failuresTitle: $localize`:@@observabilityFailures:Recent failures`,
        emptyMessage: $localize`:@@observabilitySummaryEmpty:No matching operations or flows in this window.`,
        data: general,
        includes: ({ feature }: TelemetryGroup) => feature !== 'household',
      },
      {
        id: 'observability-household',
        title: $localize`:@@observabilityHousehold:Household operations`,
        failuresTitle: $localize`:@@observabilityHouseholdFailures:Recent household failures`,
        emptyMessage: $localize`:@@observabilityHouseholdEmpty:No household operations in the returned traces.`,
        data: snapshot.backend,
        includes: ({ feature }: TelemetryGroup) => feature === 'household',
      },
      {
        id: 'observability-product-flows',
        title: $localize`:@@observabilityProductFlows:Nive browser flows`,
        failuresTitle: $localize`:@@observabilityProductFailures:Recent Nive browser flow failures`,
        emptyMessage: $localize`:@@observabilityProductEmpty:No Nive browser flows in the returned traces.`,
        data: snapshot.usage,
        includes: ({ kind }: TelemetryGroup) => kind === 'product_flow',
      },
      {
        id: 'observability-agent',
        title: $localize`:@@observabilityAgent:Agent`,
        failuresTitle: $localize`:@@observabilityAgentFailures:Recent agent failures`,
        emptyMessage: $localize`:@@observabilityAgentEmpty:No runtime or MCP activity in the returned traces.`,
        data: snapshot.usage,
        includes: ({ kind }: TelemetryGroup) => kind === 'agent',
      },
    ].map(({ data, includes, ...section }) => {
      const groups = data.groups.filter(includes);
      const keys = new Set(groups.map(({ key }) => key));

      return { ...section, groups, failures: data.failures.filter(({ key }) => keys.has(key)) };
    });
  });
  protected readonly usageByFeature = computed(() => {
    const result = this.snapshot();

    if (result?.state !== 'ready') {
      return [];
    }

    const events = result.usage.groups.filter(({ kind }) => kind === 'usage');

    return telemetryFeatures
      .map((feature) => ({ feature, events: events.filter((event) => event.feature === feature) }))
      .filter((group) => group.events.length);
  });

  protected readonly features = telemetryFeatures;
  protected readonly windows = telemetryWindows;
  protected readonly windowHours = telemetryWindowHours;
  protected readonly featureLabels = {
    api: $localize`:@@observabilityFeatureApi:API`,
    app: $localize`:@@observabilityFeatureApp:Application`,
    auth: $localize`:@@observabilityFeatureAuth:Authentication`,
    onboarding: $localize`:@@observabilityFeatureOnboarding:Onboarding`,
    household: $localize`:@@observabilityFeatureHousehold:Household`,
    accounts: $localize`:@@observabilityFeatureAccounts:Accounts`,
    transactions: $localize`:@@observabilityFeatureTransactions:Transactions`,
    budgets: $localize`:@@observabilityFeatureBudgets:Budgets`,
    debt_plans: $localize`:@@observabilityFeatureDebtPlans:Debt plans`,
    goals: $localize`:@@observabilityFeatureGoals:Goals`,
    imports: $localize`:@@observabilityFeatureImports:Imports`,
    shopping: $localize`:@@observabilityFeatureShopping:Shopping`,
    runtime: $localize`:@@observabilityFeatureRuntime:CLI runtime`,
    mcp: $localize`:@@observabilityFeatureMcp:MCP`,
    observability: $localize`:@@observabilityFeatureObservability:Observability`,
    realtime: $localize`:@@observabilityFeatureRealtime:Realtime`,
    site: $localize`:@@observabilityFeatureSite:Website`,
    vault: $localize`:@@observabilityFeatureVault:Vault`,
  } satisfies Record<TelemetryFeature, string>;
  protected readonly failureLabels = {
    error: $localize`:@@observabilityFailed:Error`,
    rejected: $localize`:@@observabilityRejected:Rejected`,
    unavailable: $localize`:@@observabilityFailureUnavailable:Unavailable`,
    internal: $localize`:@@observabilityFailureInternal:Internal error`,
    invalid_request: $localize`:@@observabilityFailureInvalidRequest:Invalid request`,
    unauthenticated: $localize`:@@observabilityFailureUnauthenticated:Unauthenticated`,
    forbidden: $localize`:@@observabilityFailureForbidden:Forbidden`,
    not_found: $localize`:@@observabilityNotFound:Not found`,
    conflict: $localize`:@@observabilityFailureConflict:Conflict`,
    rate_limited: $localize`:@@observabilityFailureRateLimited:Rate limited`,
  } satisfies Record<TelemetryFailure['category'], string>;

  protected changeWindow(value: string): void {
    const window = this.windows.find((candidate) => candidate === value);

    if (!window) {
      return;
    }

    this.selection.update((selection) => ({ ...selection, window }));
    void this.refresh();
  }

  protected changeFeature(value: string): void {
    const feature = this.features.find((candidate) => candidate === value);

    this.operations.set([]);
    this.selection.update(({ window }) => ({ window, feature }));
    void this.refresh();
  }

  protected changeOperation(value: string): void {
    const operation = this.operations().find((candidate) => candidate === value);

    this.selection.update((selection) => ({ ...selection, operation }));
    void this.refresh();
  }

  protected async refresh(keepContent = false): Promise<void> {
    const request = ++this.request;

    if (!keepContent) {
      this.result.set(null);
    }

    try {
      const result = await firstValueFrom(this.api.snapshot(this.selection()).pipe(takeUntilDestroyed(this.destroy)));

      if (request === this.request) {
        this.result.set(result);

        if (result.state === 'ready') {
          // Keep the selected operation available when the next window returns zero matches.
          const selected = this.selection().operation;

          this.operations.set(
            selected && !result.backend.operations.includes(selected)
              ? [...result.backend.operations, selected]
              : result.backend.operations,
          );
        }
      }
    } catch (error) {
      if (request !== this.request) {
        return;
      }

      if (error instanceof HttpErrorResponse && (error.status === 401 || error.status === 403)) {
        this.result.set({ state: 'denied' });
        this.operations.set([]);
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
