import {
  ChangeDetectionStrategy,
  Component,
  afterRenderEffect,
  computed,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
  viewChildren,
  type ElementRef,
} from '@angular/core';
import { FormField, applyEach, form, required, type SchemaFn } from '@angular/forms/signals';
import { accountProfile, formatMoney, parseMoney, type AccountProfile, type Currency } from '@nive/finance';
import { Button, Field, Input, Select, Text } from '@nive/web-angular/ui';

const accountTypes = ['ordinary', 'credit_card', 'fixed_loan', 'savings', 'investment'] as const;

type AccountType = (typeof accountTypes)[number];
type DebtSubtype = Extract<AccountProfile, { kind: 'debt' }>['subtype'];

export function accountType(profile: AccountProfile | undefined): AccountType {
  return profile?.kind === 'debt' ? profile.subtype : (profile?.kind ?? 'ordinary');
}

export function accountTypeLabel(type: AccountType): string {
  switch (type) {
    case 'ordinary':
      return $localize`:@@personalStandardAccount:Standard account`;
    case 'credit_card':
      return $localize`:@@personalCreditCard:Credit card`;
    case 'fixed_loan':
      return $localize`:@@personalFixedLoan:Fixed-payment loan`;
    case 'savings':
      return $localize`:@@personalSavingsAccount:Savings`;
    case 'investment':
      return $localize`:@@personalInvestmentAccount:Investment`;
  }
}

export function ratePercent(rateBps: number): string {
  const digits = String(rateBps).padStart(3, '0');

  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

type InstallmentDraft = {
  key: number;
  totalMinor: string;
  months: string;
  installmentMinor: string;
  firstDueMonth: string;
};

function profileDraft(profile: AccountProfile | undefined, currency: () => Currency, subtype?: DebtSubtype) {
  const installments: InstallmentDraft[] = [];
  const draft = {
    type: subtype ?? accountType(profile),
    annualRateBps: '',
    paymentMinor: '',
    paymentDay: '',
    statementCutDay: '',
    termMonths: '',
    installments,
  };

  if (profile?.kind !== 'debt') {
    return draft;
  }

  const code = untracked(currency);

  draft.annualRateBps = ratePercent(profile.annualRateBps);
  draft.paymentDay = String(profile.paymentDay);

  if (profile.subtype === 'fixed_loan') {
    draft.paymentMinor = formatMoney(profile.fixedPaymentMinor, code);
    draft.termMonths = profile.termMonths?.toString() ?? '';

    return draft;
  }

  draft.paymentMinor = formatMoney(profile.minimumPaymentMinor, code);
  draft.statementCutDay = String(profile.statementCutDay);
  draft.installments = (profile.installments ?? []).map((entry, key) => ({
    key,
    totalMinor: formatMoney(entry.totalMinor, code),
    months: String(entry.months),
    installmentMinor: formatMoney(entry.installmentMinor, code),
    firstDueMonth: entry.firstDueMonth,
  }));

  return draft;
}

const installmentForm: SchemaFn<InstallmentDraft> = (entry) => {
  required(entry.totalMinor);
  required(entry.months);
  required(entry.installmentMinor);
  required(entry.firstDueMonth);
};

const profileForm: SchemaFn<ReturnType<typeof profileDraft>> = (path) => {
  required(path.annualRateBps, { when: ({ valueOf }) => ['credit_card', 'fixed_loan'].includes(valueOf(path.type)) });
  required(path.paymentMinor, { when: ({ valueOf }) => ['credit_card', 'fixed_loan'].includes(valueOf(path.type)) });
  required(path.paymentDay, { when: ({ valueOf }) => ['credit_card', 'fixed_loan'].includes(valueOf(path.type)) });
  required(path.statementCutDay, { when: ({ valueOf }) => valueOf(path.type) === 'credit_card' });
  applyEach(path.installments, installmentForm);
};

function wholeNumber(value: string): number {
  return /^\d+$/.test(value.trim()) ? Number(value) : NaN;
}

function basisPoints(value: string): number {
  const percent = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());

  return percent ? Number(percent[1] + (percent[2] ?? '').padEnd(2, '0')) : NaN;
}

function minorUnits(value: string, currency: Currency): string | null {
  try {
    return parseMoney(value.trim(), currency);
  } catch {
    return null;
  }
}

@Component({
  selector: 'app-account-profile-fields',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Field, FormField, Input, Select, Text],
  host: { class: 'grid min-w-0 gap-3' },
  templateUrl: './account-profile-fields.html',
})
export class AccountProfileFields {
  readonly subtype = input<DebtSubtype>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly debtOnly = input(false, { alias: 'debt-only' });
  private readonly startingSubtype = computed(() => this.subtype() ?? (this.debtOnly() ? 'credit_card' : undefined));

  readonly currency = input.required<Currency>();
  readonly profile = input<AccountProfile>();
  private readonly draft = linkedSignal(() => profileDraft(this.profile(), this.currency, this.startingSubtype()));
  private readonly focus = signal<string | null>(null);

  private readonly typeSelect = viewChild<ElementRef<HTMLSelectElement>>('typeSelect');
  private readonly controls = viewChildren<ElementRef<HTMLElement>>('profileControl');

  protected readonly fields = form(this.draft, profileForm);

  protected readonly card = computed(() => this.draft().type === 'credit_card');
  protected readonly termFields = computed(() => {
    const card = this.card();

    return [
      {
        key: 'annualRateBps',
        label: $localize`:@@personalAnnualRate:Annual rate (%)`,
        description: $localize`:@@personalAnnualRateHelp:Used only for payoff estimates.`,
        mode: 'decimal',
      },
      {
        key: 'paymentMinor',
        label: card
          ? $localize`:@@personalMinimumPayment:Minimum monthly payment`
          : $localize`:@@personalFixedPayment:Fixed monthly payment`,
        description: '',
        mode: 'decimal',
      },
      {
        key: 'paymentDay',
        label: $localize`:@@personalPaymentDay:Payment day of month`,
        description: '',
        mode: 'numeric',
      },
      {
        key: card ? ('statementCutDay' as const) : ('termMonths' as const),
        label: card
          ? $localize`:@@personalStatementDay:Statement cut day of month`
          : $localize`:@@personalLoanTerm:Loan term in months (optional)`,
        description: '',
        mode: 'numeric',
      },
    ] as const;
  });
  protected readonly accountTypes = computed(() =>
    this.debtOnly() ? accountTypes.filter((type) => type === 'credit_card' || type === 'fixed_loan') : accountTypes,
  );

  protected readonly errors = signal<Record<string, string>>({});
  protected readonly accountTypeLabel = accountTypeLabel;
  protected readonly installmentFields = [
    { key: 'totalMinor', label: $localize`:@@personalInstallmentTotal:Purchase total`, mode: 'decimal' },
    { key: 'months', label: $localize`:@@personalInstallmentMonths:Number of months`, mode: 'numeric' },
    { key: 'installmentMinor', label: $localize`:@@personalInstallmentAmount:Amount per installment`, mode: 'decimal' },
    { key: 'firstDueMonth', label: $localize`:@@personalFirstDueMonth:First due month (YYYY-MM)`, mode: 'text' },
  ] as const;

  readonly prefix = input.required<string>();

  readonly debt = computed(() => this.card() || this.draft().type === 'fixed_loan');

  focusType(): void {
    this.typeSelect()?.nativeElement.focus();
  }

  reset(): void {
    this.fields().reset(profileDraft(undefined, this.currency, this.startingSubtype()));
    this.errors.set({});
  }

  readProfile(): AccountProfile | null | undefined {
    const draft = this.draft();

    this.errors.set({});

    if (draft.type === 'ordinary') {
      return null;
    }

    if (draft.type === 'savings' || draft.type === 'investment') {
      return { kind: draft.type };
    }

    const money = (value: string) => minorUnits(value, this.currency());
    const terms = {
      kind: 'debt',
      subtype: draft.type,
      annualRateBps: basisPoints(draft.annualRateBps),
      paymentDay: wholeNumber(draft.paymentDay),
    };
    const result = accountProfile.safeParse(
      draft.type === 'credit_card'
        ? {
            ...terms,
            minimumPaymentMinor: money(draft.paymentMinor),
            statementCutDay: wholeNumber(draft.statementCutDay),
            ...(draft.installments.length && {
              installments: draft.installments.map(({ totalMinor, months, installmentMinor, firstDueMonth }) => ({
                totalMinor: money(totalMinor),
                months: wholeNumber(months),
                installmentMinor: money(installmentMinor),
                firstDueMonth: firstDueMonth.trim(),
              })),
            }),
          }
        : {
            ...terms,
            fixedPaymentMinor: money(draft.paymentMinor),
            termMonths: draft.termMonths.trim() ? wholeNumber(draft.termMonths) : undefined,
          },
    );

    if (result.success) {
      return result.data;
    }

    const errors: Record<string, string> = {};

    for (const { path, code } of result.error.issues) {
      const [field, row, entry] = path;
      const key = field === 'fixedPaymentMinor' || field === 'minimumPaymentMinor' ? 'paymentMinor' : field;
      const control =
        field === 'installments' ? `${draft.installments[Number(row)].key}-${String(entry)}` : String(key);

      errors[control] = this.errorFor(String(entry ?? field), code === 'custom');
    }

    this.errors.set(errors);
    this.focus.set(`${this.prefix()}-${Object.keys(errors)[0]}`);

    return undefined;
  }

  protected clearError(key: string): void {
    const { [key]: _error, ...remaining } = this.errors();

    this.errors.set(remaining);
  }

  protected addInstallment(): void {
    const key = (this.draft().installments.at(-1)?.key ?? -1) + 1;

    this.draft.update((draft) => ({
      ...draft,
      installments: [
        ...draft.installments,
        { key, totalMinor: '', months: '', installmentMinor: '', firstDueMonth: '' },
      ],
    }));

    this.focus.set(`${this.prefix()}-${key}-totalMinor`);
  }

  protected removeInstallment(key: number): void {
    this.draft.update((draft) => ({ ...draft, installments: draft.installments.filter((entry) => entry.key !== key) }));
    this.errors.update((errors) =>
      Object.fromEntries(Object.entries(errors).filter(([field]) => !field.startsWith(`${key}-`))),
    );

    this.focus.set(`${this.prefix()}-add-installment`);
  }

  private errorFor(field: string, scheduleError: boolean): string {
    if (field === 'installmentMinor' && scheduleError) {
      return $localize`:@@personalInstallmentScheduleInvalid:Enter a monthly amount and number of months that match the purchase total.`;
    }

    switch (field) {
      case 'annualRateBps':
        return $localize`:@@personalAnnualRateInvalid:Enter a nonnegative percentage with up to two decimal places.`;
      case 'minimumPaymentMinor':
        return $localize`:@@personalMinimumPaymentInvalid:Enter zero or a positive amount for this currency.`;
      case 'paymentDay':
      case 'statementCutDay':
        return $localize`:@@personalMonthDayInvalid:Enter a day from 1 to 31.`;
      case 'termMonths':
        return $localize`:@@personalLoanTermInvalid:Enter a whole number of months greater than zero.`;
      case 'months':
        return $localize`:@@personalInstallmentMonthsInvalid:Enter a whole number of months, starting at two.`;
      case 'firstDueMonth':
        return $localize`:@@personalFirstDueMonthInvalid:Enter a valid month in YYYY-MM format.`;
      default:
        return $localize`:@@personalPositiveDebtAmount:Enter a positive amount for this currency.`;
    }
  }

  private readonly focusAfterRender = afterRenderEffect({
    write: () => {
      const id = this.focus();

      if (!id) {
        return;
      }

      this.controls()
        .find(({ nativeElement }) => nativeElement.id === id)
        ?.nativeElement.focus();

      this.focus.set(null);
    },
  });
}
