import { Directive, booleanAttribute, computed, input } from '@angular/core';

@Directive({
  selector: 'a[appPersonalActionRow], button[appPersonalActionRow]',
  host: { '[class]': 'classes()' },
})
export class PersonalActionRow {
  readonly enabled = input(true, { alias: 'appPersonalActionRow', transform: booleanAttribute });

  protected readonly classes = computed(() =>
    this.enabled() ? 'workspace-row ui-quiet-action rounded-none! border-t-0! no-underline!' : '',
  );
}
