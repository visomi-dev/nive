import { DatePipe } from '@angular/common';
import { Component, afterNextRender, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Card } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Methods, type SessionEntry } from '@nive/web-angular/auth/session/methods';
import { Session } from '@nive/web-angular/auth/session/session';

@Component({
  selector: 'app-sessions',
  imports: [LoadingSkeleton, NavigationHeading, Button, Heading, Text, Link, Card, RouterLink, AuthFeedback, DatePipe],
  providers: [Action, AuthHttp, Methods],
  templateUrl: './sessions.html',
})
export class Sessions {
  private readonly api = inject(Methods);
  private readonly session = inject(Session);
  private readonly navigation = inject(AuthNavigation);

  private readonly loaded = signal(false);

  readonly action = inject(Action);
  protected readonly loadFailed = computed(() => !this.loaded() && Boolean(this.action.error()));

  readonly entries = signal<SessionEntry[]>([]);
  readonly confirm = signal<string | null>(null);

  readonly currentLabel = $localize`:@@authCurrentSession:Current session`;
  readonly otherLabel = $localize`:@@authOtherSession:Other session`;
  readonly unknownLabel = $localize`:@@authUnknownMethod:Not available`;

  methodLabel(value: string | undefined): string {
    switch (value) {
      case 'passkey':
        return $localize`:@@authMethodPasskey:Passkey`;
      case 'password':
        return $localize`:@@authPassword:Password`;
      case 'google':
        return 'Google';
      case 'recovery':
        return $localize`:@@authMethodRecovery:Recovery`;
      case 'device':
        return $localize`:@@authMethodDevice:Device approval`;
      case 'local-agent':
        return $localize`:@@authMethodLocalAgent:Nive local runtime`;
      default:
        return this.unknownLabel;
    }
  }

  async reload(): Promise<void> {
    const result = await this.api.sessions();

    this.entries.set(result.sessions);
    this.loaded.set(true);
  }

  revoke(id: string): void {
    void this.action.run(
      async () => {
        await this.api.revoke(id);

        this.confirm.set(null);

        await this.session.load(true);

        if (this.session.full()) {
          await this.reload();
        } else {
          await this.navigation.complete();
        }
      },
      { name: `revoke:${id}` },
    );
  }

  revokeOthers(): void {
    void this.action.run(
      async () => {
        await this.api.revokeOthers();

        this.confirm.set(null);

        await this.reload();
      },
      { name: 'revokeOthers' },
    );
  }

  protected cancelRevocation(trigger: HTMLButtonElement): void {
    this.confirm.set(null);
    trigger.focus();
  }

  protected toggleRevocationConfirmation(id: string): void {
    this.confirm.update((current) => (current === id ? null : id));
  }

  protected loadSessions(): Promise<void> {
    return this.action.run(() => this.reload(), { name: 'load' });
  }

  private readonly initialize = afterNextRender(() => void this.loadSessions());
}
