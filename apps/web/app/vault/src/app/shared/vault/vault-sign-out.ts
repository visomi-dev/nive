import { Service, inject } from '@angular/core';
import { Logout } from '@nive/web-angular/auth/session/logout';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';

import { ClientDatabase } from '../db/database';

@Service({ autoProvided: false })
export class VaultSignOut {
  private readonly logout = inject(Logout);
  private readonly navigation = inject(AuthNavigation);
  private readonly database = inject(ClientDatabase);

  run(): Promise<void> {
    return this.logout.run({
      clearFlowState: () => {
        this.database.discardMemory();
        this.navigation.clearNotification();
      },
      checkSessionOnFailure: true,
    });
  }
}
