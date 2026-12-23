import { Component } from '@angular/core';

@Component({
  selector: 'app-brand-mark',
  template: `
    <picture>
      <source media="(min-width: 640px)" srcset="/static/brand/logotype-nive.svg" />

      <img
        src="/static/brand/isotype.svg"
        alt="Nive"
        width="175"
        height="36"
        class="h-9 w-9 object-contain sm:w-[175px] dark:invert"
      />
    </picture>
  `,
})
export class BrandMark {}
