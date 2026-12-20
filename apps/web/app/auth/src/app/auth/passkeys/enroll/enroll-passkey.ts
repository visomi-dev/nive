import { Component, inject } from '@angular/core';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Button, Heading, Text } from '@nive/web-angular/ui';
import { Passkeys } from '@nive/web-angular/auth/passkeys/passkeys';

@Component({
  selector: 'app-enroll-passkey',
  imports: [AuthFeedback, Button, Heading, Text],
  providers: [Action, AuthHttp, Passkeys],
  templateUrl: './enroll-passkey.html',
})
export class EnrollPasskey {
  private readonly passkeys = inject(Passkeys);
  private readonly navigation = inject(AuthNavigation);

  protected readonly action = inject(Action);

  protected enroll(): void {
    void this.action.run(
      async () => {
        await this.passkeys.register();

        await this.navigation.complete();
      },
      { name: 'enroll' },
    );
  }
}
