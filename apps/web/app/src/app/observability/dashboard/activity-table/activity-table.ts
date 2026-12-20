import { DecimalPipe, PercentPipe } from '@angular/common';
import { Component, computed, input } from '@angular/core';
import { Code, Table, Text } from '@nive/web-angular/ui';

import type { TelemetryFeature, TelemetryGroup, TelemetryKind } from '@visomi-stack/web-shared-observability';

@Component({
  selector: 'app-observability-activity-table',
  imports: [Code, DecimalPipe, PercentPipe, Table, Text],
  templateUrl: './activity-table.html',
  host: { class: 'block min-w-0' },
})
export class ActivityTable {
  readonly groups = input.required<readonly TelemetryGroup[]>();

  protected readonly showNotFound = computed(() => this.groups().some(({ kind }) => kind === 'operation'));

  protected readonly kindLabels = {
    operation: $localize`:@@observabilityOperation:Operation`,
    usage: $localize`:@@observabilityUsage:Product usage`,
    product_flow: $localize`:@@observabilityProductPhase:Nive flow phase`,
    agent: $localize`:@@observabilityAgentActivity:Runtime or MCP activity`,
    flow: $localize`:@@observabilityFlow:Browser flow`,
    phase: $localize`:@@observabilityPhase:Vault phase`,
    signal: $localize`:@@observabilitySignal:Signal`,
  } satisfies Record<TelemetryKind, string>;

  readonly heading = input.required<string>();

  readonly labels = input.required<Readonly<Record<TelemetryFeature, string>>>();
}
