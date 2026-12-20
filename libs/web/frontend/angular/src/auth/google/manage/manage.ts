import { DOCUMENT } from '@angular/common';
import { Component, afterNextRender, inject, signal } from '@angular/core';

import { SurfaceLinks } from '../../../shared/surface-links';
import { webSurface } from '../../../shared/web-surface';
import { NavigationHeading } from '../../../shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Card, Alert } from '../../../ui';
import { AuthHttp } from '../../shared/http';
import { Action } from '../../shared/action';
import { AuthFeedback } from '../../shared/feedback/feedback';
import { AuthNavigation } from '../../shared/navigation';
import { Methods, type MethodsView } from '../../session/methods';
import { Session } from '../../session/session';
import type { Pending, SessionView } from '../../session/models';
import { CodeEntry } from '../../shared/code-entry/code-entry';
import { Google } from '../google';
import { GoogleProgress } from '../google-progress/google-progress';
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
    GoogleProgress,
    CodeEntry,
    Alert,
  ],
  providers: [Action, AuthHttp, Google, Methods],
  templateUrl: './manage.html',
})
export class ManageGoogle {
  private readonly document = inject(DOCUMENT);
  private readonly google = inject(Google);
  private readonly api = inject(Methods);
  private readonly navigation = inject(AuthNavigation);

  protected readonly links = inject(SurfaceLinks);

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

  linked(result: SessionView | (Pending & { factor: 'email' })): void {
    if ('access' in result) {
      void this.action.run(() => this.reload(), { name: 'load' });
    } else {
      this.pending.set(result);
    }
  }

  verify(code: string): void {
    const pending = this.pending();

    if (pending) {
      void this.action.run(
        async () => {
          await this.google.verify(pending.flowId, code);

          this.pending.set(null);

          await this.reload();
        },
        { name: 'verify' },
      );
    }
  }

  unlink(id: string): void {
    void this.action.run(
      async () => {
        const result = await this.google.unlink(id);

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

  protected readonly canLinkHere = () =>
    webSurface(this.document) !== 'app' && !this.document.location?.pathname.includes('/security/google');

  protected cancelUnlink(trigger: HTMLButtonElement): void {
    this.confirm.set(null);
    trigger.focus();
  }

  protected toggleUnlinkConfirmation(id: string): void {
    this.confirm.update((current) => (current === id ? null : id));
  }

  private readonly initialize = afterNextRender(() => void this.action.run(() => this.reload(), { name: 'load' }));
}
