import { Directive, effect, inject, signal, untracked } from '@angular/core';

import { PersonalActivityState } from './personal-activity-state';

@Directive({
  selector: 'details[appPersonalActivity]',
  host: { '(toggle)': 'toggle($event)' },
})
export class PersonalActivityDisclosure {
  private readonly activity = inject(PersonalActivityState);

  private readonly open = signal(false);

  protected toggle(event: Event): void {
    this.open.set((event.currentTarget as HTMLDetailsElement).open);
  }

  private readonly watchOpen = effect((onCleanup) => {
    if (this.open()) {
      onCleanup(untracked(() => this.activity.watch()));
    }
  });
}
