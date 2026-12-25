import { Directive, effect, inject, signal, untracked } from '@angular/core';

import { PersonalActivityState } from './personal-activity-state';

@Directive({
  selector: 'details[appPersonalActivity]',
  host: { '(toggle)': 'toggle($event)' },
})
export class PersonalActivityDisclosure {
  private readonly activity = inject(PersonalActivityState, { optional: true });

  private readonly open = signal(false);

  protected toggle(event: Event): void {
    this.open.set((event.currentTarget as HTMLDetailsElement).open);
  }

  private readonly watchOpen = effect((onCleanup) => {
    const activity = this.activity;

    if (activity && this.open()) {
      onCleanup(untracked(() => activity.watch()));
    }
  });
}
