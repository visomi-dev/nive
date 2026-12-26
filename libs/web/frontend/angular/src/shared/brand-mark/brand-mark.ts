import { Component, input } from '@angular/core';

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
  protected readonly marks = [
    {
      isotype: '/static/brand/isotype.svg',
      logotype: '/static/brand/logotype.svg',
      themeClass: 'block dark:hidden',
    },
    {
      isotype: '/static/brand/isotype-dark.svg',
      logotype: '/static/brand/logotype-dark.svg',
      themeClass: 'hidden dark:block',
    },
  ];

  readonly compact = input<boolean>();
}
