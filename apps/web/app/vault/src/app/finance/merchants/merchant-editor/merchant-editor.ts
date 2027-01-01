import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  merchantIdentification,
  merchantInput,
  type Merchant,
  type MerchantChange,
  type MerchantIdentification,
} from '@nive/finance';
import { Button, Field, Heading, Input, LinkButton, Select } from '@nive/web-angular/ui';

const blankId: MerchantIdentification = { country: 'MX', type: 'RFC', number: '' };
const maxFields = 8;

@Component({
  selector: 'app-merchant-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Field, Heading, Input, LinkButton, RouterLink, Select],
  templateUrl: './merchant-editor.html',
})
export class MerchantEditor {
  private readonly locale = inject(LOCALE_ID);

  readonly merchant = input<Merchant>();
  protected readonly draft = linkedSignal(() => {
    const merchant = this.merchant();

    return {
      name: merchant?.name ?? '',
      aliases: [...(merchant?.aliases ?? [])],
      identifications: [...(merchant?.identifications ?? [])],
    };
  });
  protected readonly error = signal('');

  protected readonly countries = computed(() => {
    const regions = new Intl.DisplayNames([this.locale], { type: 'region' });
    const countries = [{ code: 'MX', label: regions.of('MX') ?? 'MX' }];

    for (const first of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      for (const second of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
        const code = first + second;

        if (merchantIdentification.safeParse({ country: code, type: 'ID', number: '1' }).success) {
          countries.push({ code, label: regions.of(code) ?? code });
        }
      }
    }

    return countries.sort((a, b) => a.label.localeCompare(b.label, this.locale));
  });

  protected readonly maxFields = maxFields;

  readonly busy = input(false);
  readonly disabled = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly cancelPath = input.required<string>({ alias: 'cancel-path' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly cancelFragment = input<string>('', { alias: 'cancel-fragment' });
  readonly changed = output<MerchantChange>();

  protected rename(name: string): void {
    this.draft.update((draft) => ({ ...draft, name }));
  }

  protected alias(index: number, value: string): void {
    this.draft.update((draft) => ({
      ...draft,
      aliases: draft.aliases.map((alias, i) => (i === index ? value : alias)),
    }));
  }

  protected addAlias(): void {
    this.draft.update((draft) => ({ ...draft, aliases: [...draft.aliases, ''] }));
  }

  protected removeAlias(index: number): void {
    this.draft.update((draft) => ({ ...draft, aliases: draft.aliases.filter((_, i) => index !== i) }));
  }

  protected addIdentification(): void {
    this.draft.update((draft) => ({ ...draft, identifications: [...draft.identifications, blankId] }));
  }

  protected removeIdentification(index: number): void {
    this.draft.update((draft) => ({ ...draft, identifications: draft.identifications.filter((_, i) => index !== i) }));
  }

  protected identification(index: number, change: Partial<MerchantIdentification>): void {
    this.draft.update((draft) => ({
      ...draft,
      identifications: draft.identifications.map((id, i) => (i === index ? { ...id, ...change } : id)),
    }));
  }

  protected submit(event: Event): void {
    event.preventDefault();

    if (this.busy() || this.disabled()) {
      return;
    }

    const draft = this.draft();
    const parsed = merchantInput.safeParse({ ...draft, aliases: draft.aliases.filter((alias) => alias.trim()) });

    if (!parsed.success) {
      const invalidRfc = draft.identifications.some(
        (id) => id.country === 'MX' && !merchantIdentification.safeParse(id).success,
      );

      this.error.set(
        invalidRfc
          ? $localize`:@@merchantInvalidRfc:Enter a valid RFC.`
          : $localize`:@@merchantInvalid:Check the name and identification details.`,
      );

      return;
    }

    this.error.set('');
    const merchant = this.merchant();
    const { name, aliases, identifications } = parsed.data;

    this.changed.emit(
      merchant
        ? { kind: 'edit', merchantId: merchant.id, changes: { name, aliases, identifications } }
        : {
            kind: 'add',
            value: { name, ...(aliases?.length && { aliases }), ...(identifications?.length && { identifications }) },
          },
    );
  }
}
