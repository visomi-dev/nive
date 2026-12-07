import { Service, inject } from '@angular/core';

import { BrowserTelemetry, measureFlow } from '../../observability/browser-telemetry';
import { AuthHttp } from '../shared/http';
import type { Pending, Factor, FactorPending, SessionResult } from '../session/models';

@Service({ autoProvided: false })
export class Recovery {
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });
  private readonly http = inject(AuthHttp);

  request(email: string): Promise<Pending> {
    return measureFlow(
      this.telemetry,
      'recovery',
      () => this.http.request('POST', '/recovery/request', { email }),
      () => true,
    );
  }

  verify(flowId: string, code: string, factor?: Factor): Promise<SessionResult> {
    return measureFlow(
      this.telemetry,
      'recovery',
      () =>
        this.http.request<SessionResult>('POST', '/recovery/verify', { flowId, code, ...(factor ? { factor } : {}) }),
      (result) => result.access !== 'full',
    );
  }

  password(password: string): Promise<FactorPending> {
    return measureFlow(
      this.telemetry,
      'recovery',
      () => this.http.request('POST', '/recovery/password', { password }),
      () => true,
    );
  }

  completePassword(flowId: string, password: string, factor: Factor): Promise<SessionResult> {
    return measureFlow(this.telemetry, 'recovery', () =>
      this.http.request('POST', '/recovery/password/complete', { flowId, password, factor }),
    );
  }
}
