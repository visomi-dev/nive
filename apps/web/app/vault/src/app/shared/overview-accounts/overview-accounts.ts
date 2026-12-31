import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Heading, Link } from '@nive/web-angular/ui';

type OverviewAccount = {
  id: string;
  name: string;
  balance: string;
  archived?: boolean;
  owed?: boolean;
  withoutBalance?: boolean;
};

@Component({
  selector: 'section[app-overview-accounts]',
  imports: [NgTemplateOutlet, RouterLink, ActionRow, Heading, Link],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'grid gap-2', '[attr.aria-labelledby]': 'headingId()' },
  templateUrl: './overview-accounts.html',
})
export class OverviewAccounts {
  readonly rows = input.required<readonly OverviewAccount[]>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly headingId = input<string | null>(null, { alias: 'heading-id' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly detailLink = input.required<string>({ alias: 'detail-link' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly viewAllLink = input<string | null>(null, { alias: 'view-all-link' });
  // Null reserves the slot while writing is unavailable. Undefined omits it at capacity.
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly addLink = input<string | null | undefined>(undefined, { alias: 'add-link' });
}
