import { DatePipe, DecimalPipe, PercentPipe } from '@angular/common';
import { Component, computed, input } from '@angular/core';

import { Card, Heading, LineChart, Table, Text } from '../../../ui';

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
  protected readonly counts = computed(() => this.series().buckets.map(({ count }) => count));
  protected readonly rates = computed(() =>
    this.series().buckets.map(({ count, failureRate }) => (count ? failureRate : null)),
  );
  protected readonly p50 = computed(() => this.series().buckets.map(({ p50 }) => p50));
  protected readonly p95 = computed(() => this.series().buckets.map(({ p95 }) => p95));
  protected readonly maxCount = computed(() => Math.max(1, ...this.counts()));
  protected readonly maxLatency = computed(() => Math.max(1, ...this.p95().map((value) => value ?? 0)));

  readonly label = input.required<string>();
}
