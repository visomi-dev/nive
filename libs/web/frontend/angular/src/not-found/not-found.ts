import { Component, computed, inject, RESPONSE_INIT, type OnInit } from '@angular/core';

import { NavigationHeading } from '../shared/navigation-heading';
import { Session } from '../auth/session/session';
import { SurfaceLinks } from '../shared/surface-links';
import { Heading, Text, LinkButton } from '../ui';
import { NotFoundLayout } from '../layouts/not-found-layout/not-found-layout';

@Component({
  selector: 'app-not-found',
  imports: [NavigationHeading, Heading, Text, LinkButton, NotFoundLayout],
  templateUrl: './not-found.html',
})
export class NotFound implements OnInit {
  private readonly response = inject(RESPONSE_INIT, { optional: true });
  private readonly session = inject(Session);
  private readonly links = inject(SurfaceLinks);

  readonly target = computed(() =>
    this.session.full() ? this.links.href('app', '/account') : this.links.href('auth', '/auth/sign-in'),
  );

  ngOnInit(): void {
    if (this.response) {
      this.response.status = 404;
    }
  }
}
