import { Component, afterNextRender, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Heading, Text, Link, Card } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Methods, type MethodsView } from '@nive/web-angular/auth/session/methods';
import { Session } from '@nive/web-angular/auth/session/session';

@Component({
  selector: 'app-security',
  imports: [LoadingSkeleton, NavigationHeading, Heading, Text, Link, Card, RouterLink, AuthFeedback],
  providers: [Action, AuthHttp, Methods],
  templateUrl: './security.html',
})
export class Security {
  private readonly api = inject(Methods);

  protected readonly links = inject(SurfaceLinks);

  readonly session = inject(Session);
  readonly action = inject(Action);

  readonly methods = signal<MethodsView | null>(null);

  readonly enabled = $localize`:@@authEnabled:Enabled`;
  readonly disabled = $localize`:@@authNotEnabled:Not enabled`;

  private readonly loadMethods = afterNextRender(() => {
    void this.action.run(
      async () => {
        const methods = await this.api.list();

        this.methods.set(methods);

        await this.session.loadProviders();
      },
      { name: 'load' },
    );
  });
}
