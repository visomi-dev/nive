import { DatePipe } from '@angular/common';
import { Component, afterNextRender, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { form, FormField, required, maxLength, disabled, submit } from '@angular/forms/signals';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Field, Input, Card } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';
import { requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import { Passkeys, type Passkey } from '@nive/web-angular/auth/passkeys/passkeys';

@Component({
  selector: 'app-manage-passkeys',
  imports: [
    LoadingSkeleton,
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    Field,
    Input,
    Card,
    FormField,
    RouterLink,
    AuthFeedback,
    DatePipe,
  ],
  providers: [Action, AuthHttp, Passkeys],
  templateUrl: './manage.html',
})
export class ManagePasskeys {
  private readonly api = inject(Passkeys);
  private readonly session = inject(Session);
  private readonly navigation = inject(AuthNavigation);

  protected readonly links = inject(SurfaceLinks);

  readonly action = inject(Action);

  readonly keys = signal<Passkey[]>([]);
  readonly editing = signal<string | null>(null);
  readonly removing = signal<string | null>(null);
  readonly model = signal({ label: '' });
  readonly attempted = signal(false);

  readonly fields = form(this.model, (path) => {
    required(path.label, { message: requiredMessage });
    maxLength(path.label, 64);
    disabled(path, { when: () => this.action.busy() });
  });

  readonly nameLabel = $localize`:@@authPasskeyName:Passkey name`;
  readonly syncedLabel = $localize`:@@authPasskeySynced:Saved to your Apple or Google account`;
  readonly syncableLabel = $localize`:@@authPasskeySyncable:Saved to your Apple or Google account`;
  readonly deviceBoundLabel = $localize`:@@authPasskeyDeviceBound:Device-bound passkey`;

  displayName(key: Passkey): string {
    if (key.labelIsCustom || key.label !== 'Passkey') {
      return key.label;
    }

    return key.providerName ?? this.kind(key);
  }

  kind(key: Passkey): string {
    if (key.backupState) {
      return this.syncedLabel;
    }

    return key.backupEligible ? this.syncableLabel : this.deviceBoundLabel;
  }

  async reload(): Promise<void> {
    const result = await this.api.list();

    this.keys.set(result.credentials);
  }

  edit(key: Passkey): void {
    this.removing.set(null);
    this.fields().reset({ label: this.displayName(key) });
    this.attempted.set(false);
    this.editing.set(key.id);
  }

  rename(event: Event, id: string): void {
    event.preventDefault();
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            await this.api.rename(id, this.model().label);

            this.editing.set(null);

            await this.reload();
          },
          { name: `rename:${id}` },
        ),
      onInvalid: focusInvalid,
    });
  }

  remove(id: string): void {
    void this.action.run(
      async () => {
        await this.api.revoke(id);

        this.removing.set(null);

        await this.session.load(true);

        if (this.session.full()) {
          await this.reload();
        } else {
          await this.navigation.complete();
        }
      },
      { name: `remove:${id}` },
    );
  }

  protected cancelRemoval(trigger: HTMLButtonElement): void {
    this.removing.set(null);
    trigger.focus();
  }

  protected cancelRename(): void {
    this.editing.set(null);
  }

  protected toggleRemovalConfirmation(id: string): void {
    this.removing.update((current) => (current === id ? null : id));
  }

  private readonly initialize = afterNextRender(() => void this.action.run(() => this.reload(), { name: 'load' }));
}
