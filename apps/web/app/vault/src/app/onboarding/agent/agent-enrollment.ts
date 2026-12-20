import { Service, inject } from '@angular/core';

import { DatabaseHttp } from '../../shared/db/http';

@Service({ autoProvided: false })
export class AgentEnrollment {
  private readonly database = inject(DatabaseHttp);

  async signedIn(signal: AbortSignal): Promise<boolean> {
    const result = await this.database.vault('/agent/status', undefined, signal);

    return (result as { signedIn: boolean }).signedIn;
  }
}
