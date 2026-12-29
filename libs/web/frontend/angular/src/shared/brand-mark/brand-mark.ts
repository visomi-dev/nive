import { Location } from '@angular/common';
import { Component, inject, input } from '@angular/core';

@Component({
  selector: 'app-brand-mark',
  template: `
    @for (mark of marks; track mark.isotype) {
      <span [class]="mark.themeClass">
        @if (compact() !== true) {
          <img
            [src]="mark.logotype"
            alt="Nive"
            width="247"
            height="85"
            class="h-9 w-auto object-contain"
            [class]="compact() === false ? 'block' : 'hidden sm:block'"
          />
        }

        @if (compact() !== false) {
          <img
            [src]="mark.isotype"
            alt="Nive"
            width="72"
            height="72"
            class="block h-9 w-auto object-contain"
            [class]="compact() === undefined ? 'sm:hidden' : ''"
          />
        }
      </span>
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
