import { DOCUMENT } from '@angular/common';
import { Component, afterNextRender, inject, signal } from '@angular/core';

import { SurfaceLinks } from '../../../shared/surface-links';
import { webSurface } from '../../../shared/web-surface';
import { NavigationHeading } from '../../../shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Card, Alert } from '../../../ui';
import { AuthHttp } from '../../shared/http';
import { ChangeConfirmation } from '../../shared/change-proof/confirmation';
import {
  ChangeProof,
  changeProofError,
  confirmationExpired,
  type ChangeProofRef,
  type ConfirmedChange,
} from '../../shared/change-proof/change-proof';
import { Action, errorMessage } from '../../shared/action';
import { AuthFeedback } from '../../shared/feedback/feedback';
import { AuthNavigation } from '../../shared/navigation';
import { Methods, type MethodsView } from '../../session/methods';
import { Session } from '../../session/session';
import type { Pending } from '../../session/models';
import { CodeEntry } from '../../shared/code-entry/code-entry';
import { Google, type GoogleResult } from '../google';
import { GoogleButton } from '../google-button/google-button';

@Component({
  selector: 'app-manage-google',
  imports: [
    LoadingSkeleton,
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    Card,
    AuthFeedback,
    GoogleButton,
    CodeEntry,
    Alert,
    ChangeConfirmation,
  ],
  providers: [Action, AuthHttp, Google, Methods, ChangeProof],
  templateUrl: './manage.html',
})
export class ManageGoogle {
  private readonly document = inject(DOCUMENT);
  private readonly google = inject(Google);
  private readonly api = inject(Methods);
  private readonly navigation = inject(AuthNavigation);

  protected readonly links = inject(SurfaceLinks);
  protected readonly proof = inject(ChangeProof);

  protected readonly authorized = signal<ChangeProofRef | undefined>(undefined);
  protected readonly linkFocus = signal(false);
  protected readonly linkedHere = signal(false);

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly methods = signal<MethodsView | null>(null);
  readonly pending = signal<Pending | null>(null);
  readonly confirm = signal<string | null>(null);

  async reload(): Promise<void> {
    const methods = await this.api.list();

    this.methods.set(methods);

    await this.session.loadProviders();
  }

  linked(result: GoogleResult): void {
    this.authorized.set(undefined);

    if ('access' in result) {
      this.linkedHere.set(true);
      void this.action.run(() => this.reload(), { name: 'load' });
    } else if (result.factor === 'email') {
      this.pending.set(result);
    }
  }

  verify(code: string): void {
    const pending = this.pending();

    if (pending) {
      void this.action.run(
        async () => {
          try {
            await this.google.verify(pending.flowId, code);
          } catch (error) {
            if (changeProofError(error, 'change_proof_required') || Date.parse(pending.expiresAt) <= Date.now()) {
              this.pending.set(null);
              this.linkFailed(error);

              return;
            }

            throw error;
          }

          this.linkedHere.set(true);

          this.pending.set(null);

          await this.reload();
        },
        { name: 'verify' },
      );
    }
  }

  unlink(id: string): void {
    this.action.reset();
    this.confirm.set(null);
    this.proof.begin({ action: 'unlink-google', target: id });
  }

  protected link(): void {
    this.linkedHere.set(false);
    this.action.reset();
    this.proof.begin({ action: 'link-google' });
  }

  protected linkFailed(error: unknown): void {
    this.authorized.set(undefined);
    this.action.setError(
      changeProofError(error, 'change_proof_required') ? confirmationExpired : errorMessage(error),
      true,
    );
  }

  protected confirmed({ intent, proof }: ConfirmedChange): void {
    this.linkFocus.set(true);

    if (intent.action === 'link-google') {
      this.authorized.set(proof);

      return;
    }

    if (intent.action === 'unlink-google') {
      this.removeLink(intent.target, proof);
    }
  }

  protected readonly canLinkHere = () =>
    webSurface(this.document) !== 'app' && !this.document.location?.pathname.includes('/security/google');

  protected cancelUnlink(trigger: HTMLButtonElement): void {
    this.confirm.set(null);
    trigger.focus();
  }

  protected toggleUnlinkConfirmation(id: string): void {
    this.confirm.update((current) => (current === id ? null : id));
  }

  private removeLink(id: string, proof: ChangeProofRef): void {
    void this.action.run(
      async () => {
        const result = await this.google.unlink(id, proof);

        await this.session.load(true);

        if (this.session.full()) {
          this.confirm.set(null);

          await this.reload();

          if (result?.notificationSent === false) {
            this.action.setNotice($localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`);
          }
        } else {
          await this.navigation.complete(result ?? undefined);
        }
      },
      { name: `unlink:${id}` },
    );
  }

  private readonly initialize = afterNextRender(() => void this.action.run(() => this.reload(), { name: 'load' }));
}
