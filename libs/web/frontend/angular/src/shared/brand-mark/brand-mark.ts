import { Location } from '@angular/common';
import { Component, inject, input } from '@angular/core';

@Component({
  selector: 'app-brand-mark',
  template: `
    @for (mark of marks; track mark.isotype) {
      <picture [class]="mark.themeClass">
        @if (compact() !== true) {
          <source
            [attr.media]="compact() === false ? null : '(min-width: 640px)'"
            [srcset]="mark.logotype"
            width="247"
            height="85"
          />
        }

        <img [src]="mark.isotype" alt="Nive" width="72" height="72" class="block h-9 w-auto object-contain" />
      </picture>
    }
  `,
})
export class BrandMark {
  private readonly location = inject(Location);

  protected readonly marks = [
    {
      isotype: this.location.prepareExternalUrl('/brand/isotype.svg'),
      logotype: this.location.prepareExternalUrl('/brand/logotype.svg'),
      themeClass: 'block dark:hidden',
    },
    {
      isotype: this.location.prepareExternalUrl('/brand/isotype-dark.svg'),
      logotype: this.location.prepareExternalUrl('/brand/logotype-dark.svg'),
      themeClass: 'hidden dark:block',
    },
  ];

  readonly compact = input<boolean>();
}
