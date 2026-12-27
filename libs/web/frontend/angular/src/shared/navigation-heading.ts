import { Directive, ElementRef, afterRenderEffect, computed, inject, input, untracked } from '@angular/core';

import { Navigation } from './navigation';

@Directive({
  selector: 'h1[appNavigationHeading], h2[appNavigationHeading], h3[appNavigationHeading]',
  host: {
    '[attr.tabindex]': 'focusable() ? -1 : null',
    '[attr.data-navigation-focus]': "focusable() ? '' : null",
  },
})
export class NavigationHeading {
  private readonly navigation = inject(Navigation);
  private readonly element = inject(ElementRef<HTMLHeadingElement>);

  readonly appHeadingFocusOnRoute = input(true);

  private readonly routeHeading = computed(() =>
    this.appHeadingFocusOnRoute() && this.element.nativeElement.tagName === 'H1'
      ? this.navigation.headingFocus()
      : null,
  );

  readonly appHeadingFocusOnDocumentEntry = input(false);

  private readonly documentHeading = computed(
    () => this.appHeadingFocusOnDocumentEntry() && this.navigation.documentHeadingFocus(),
  );

  readonly appHeadingFocus = input(false);
  readonly appHeadingFragment = input('');

  protected readonly focusable = computed(
    () =>
      Boolean(this.appHeadingFragment()) ||
      this.appHeadingFocus() ||
      this.routeHeading() !== null ||
      this.documentHeading(),
  );

  private readonly focusAfterNavigation = afterRenderEffect({
    write: () => {
      const fragment = this.appHeadingFragment();
      const requested = this.appHeadingFocus();
      const heading = this.element.nativeElement;

      if (fragment) {
        if (this.navigation.fragmentFocus().fragment === fragment) {
          untracked(() => {
            heading.focus({ preventScroll: true });
            heading.scrollIntoView({ block: 'start' });
          });
        }
      } else if (
        this.routeHeading() !== null ||
        requested ||
        (this.documentHeading() && heading.ownerDocument.activeElement === heading.ownerDocument.body)
      ) {
        if (heading.ownerDocument.activeElement !== heading) {
          untracked(() => heading.focus());
        }
      }
    },
  });
}
