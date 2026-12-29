import { DatePipe, DecimalPipe, PercentPipe } from '@angular/common';
import { Component, computed, input } from '@angular/core';
import { Card, Heading, LineChart, Table, Text } from '@nive/web-angular/ui';

import type { TelemetrySeries } from '@visomi-stack/web-shared-observability';

@Component({
  selector: 'app-observability-feature-charts',
  imports: [Card, DatePipe, DecimalPipe, Heading, LineChart, PercentPipe, Table, Text],
  templateUrl: './feature-charts.html',
  host: { class: 'block min-w-0' },
})
export class FeatureCharts {
  readonly series = input.required<TelemetrySeries>();
  protected readonly id = computed(() => `observability-series-${this.series().feature}`);
  protected readonly hasPartial = computed(() => this.series().buckets.some(({ coverage }) => coverage === 'partial'));
  protected readonly hasGaps = computed(() => this.series().buckets.some(({ coverage }) => coverage === 'unavailable'));
  protected readonly description = computed(() => {
    const id = this.id();
    const ids = [`${id}-table-label`];

    if (this.hasPartial()) {
      ids.push(`${id}-partial`);
    }

    if (this.hasGaps()) {
      ids.push(`${id}-gaps`);
    }

    return ids.join(' ');
  });
  protected readonly counts = computed(() => this.series().buckets.map(({ metrics }) => metrics?.count ?? null));
  protected readonly rates = computed(() =>
    this.series().buckets.map(({ metrics }) =>
      metrics && metrics.count > metrics.notFound ? metrics.failureRate : null,
    ),
  );
  protected readonly p50 = computed(() => this.series().buckets.map(({ metrics }) => metrics?.p50 ?? null));
  protected readonly p95 = computed(() => this.series().buckets.map(({ metrics }) => metrics?.p95 ?? null));
  protected readonly maxCount = computed(() => Math.max(1, ...this.counts().map((value) => value ?? 0)));
  protected readonly maxLatency = computed(() => Math.max(1, ...this.p95().map((value) => value ?? 0)));

  readonly label = input.required<string>();
}
