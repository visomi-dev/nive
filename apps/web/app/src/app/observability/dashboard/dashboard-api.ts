import { HttpClient } from '@angular/common/http';
import { inject, Service } from '@angular/core';

import type { ObservabilitySnapshot } from '@visomi-stack/web-shared-observability';

const path = '/api/admin/observability';

@Service()
export class ObservabilityDashboardApi {
  private readonly http = inject(HttpClient);

  snapshot() {
    return this.http.get<ObservabilitySnapshot>(path, { transferCache: false });
  }

  example() {
    return this.http.get<void>(`${path}/example`, { transferCache: false, observe: 'response' });
  }
}
