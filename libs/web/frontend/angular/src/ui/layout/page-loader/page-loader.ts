import { ChangeDetectionStrategy, Component, booleanAttribute, computed, input } from '@angular/core';

import { delayedLoading } from '../../feedback/delayed-loading';

@Component({
  selector: 'app-page-loader',
  templateUrl: './page-loader.html',
  styleUrl: './page-loader.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
})
export class PageLoader {
  readonly active = input(false, { transform: booleanAttribute });
  readonly delayed = input(false, { transform: booleanAttribute });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly fromDocumentStart = input(false, { alias: 'from-document-start' });

  private readonly elapsed = delayedLoading(
    computed(() => this.active() && this.delayed()),
    undefined,
    this.fromDocumentStart,
  );

  protected readonly visible = computed(() => this.active() && (!this.delayed() || this.elapsed()));
}
