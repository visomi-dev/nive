import { DOCUMENT, Location } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { DocumentNavigation } from '../../../shared/document-navigation';
import { SurfaceLinks } from '../../../shared/surface-links';
import { Alert, Button, CenteredLoader, Heading, LinkButton } from '../../../ui';
import { safeReturnTo } from '../../session/navigation';
import { rememberWorkspaceFragment } from '../../session/workspace-return';
import { Session } from '../../session/session';

@Component({
  selector: 'app-sign-in-required',
  imports: [Alert, Button, CenteredLoader, Heading, LinkButton],
  templateUrl: './sign-in-required.html',
})
export class SignInRequired {
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly links = inject(SurfaceLinks);
  private readonly location = inject(Location);
  private readonly router = inject(Router);

  protected readonly departing = inject(DocumentNavigation).pending;

  protected readonly retrying = signal(false);

  protected readonly signedOut = computed(() => this.session.signInRequired?.() === 'signed-out');

  protected readonly status = this.session.status;
  protected readonly connectionIssue = computed(() =>
    ['no-connection', 'offline', 'unavailable'].includes(this.status()),
  );
  protected readonly signIn = computed(() => {
    const route = this.router.lastSuccessfulNavigation()?.finalUrl;
    const requested: unknown = route?.queryParams['returnTo'];
    const url = this.router.url;
    const base = this.location.prepareExternalUrl('/');
    const returnTo = url.startsWith('/auth/')
      ? safeReturnTo(typeof requested === 'string' ? requested : null, base)
      : (safeReturnTo(url, base) ?? safeReturnTo(url.split(/[?#]/, 1)[0], base));
    const query = new URLSearchParams(returnTo ? { returnTo } : {});

    return this.links.href('auth', `/auth/sign-in${query.size ? `?${query}` : ''}`);
  });

  protected async retry(): Promise<void> {
    if (this.retrying()) {
      return;
    }

    this.retrying.set(true);

    try {
      await this.session.load(true);
    } finally {
      this.retrying.set(false);
    }
  }

  protected keepReturnFragment(): void {
    rememberWorkspaceFragment(this.document.defaultView, this.router.url);
  }
}
