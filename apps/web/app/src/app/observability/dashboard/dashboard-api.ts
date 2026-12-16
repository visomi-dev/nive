import { HttpClient } from '@angular/common/http';
import { inject, Service } from '@angular/core';

import type { ObservabilitySnapshot, TelemetrySelection } from '@visomi-stack/web-shared-observability';

const path = '/api/admin/observability';

@Service()
export class ObservabilityDashboardApi {
  private readonly http = inject(HttpClient);

  snapshot({ window, feature, operation }: TelemetrySelection) {
    return this.http.get<ObservabilitySnapshot>(path, {
      transferCache: false,
      params: { window, ...(feature && { feature }), ...(operation && { operation }) },
    });
  }

  example() {
    return this.http.get<void>(`${path}/example`, { transferCache: false, observe: 'response' });
  }
}
