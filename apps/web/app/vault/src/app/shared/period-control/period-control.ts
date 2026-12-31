import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  input,
  linkedSignal,
  output,
  viewChild,
} from '@angular/core';

type PeriodChoice = {
  value: string;
  label: string;
  total: string;
  contribution?: string;
};

@Component({
  selector: 'app-period-control',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './period-control.html',
  styleUrl: './period-control.css',
  host: {
    '[class.period-forest]': 'forest()',
    '(keydown.escape)': 'escape($event)',
  },
})
export class PeriodControl {
  private readonly toggle = viewChild<ElementRef<HTMLButtonElement>>('toggle');

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly initiallyOpen = input(false, { alias: 'initially-open' });
  protected readonly open = linkedSignal(this.initiallyOpen);

  readonly label = input.required<string>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly accessibleLabel = input('', { alias: 'accessible-label' });
  readonly value = input('');
  readonly choices = input<readonly PeriodChoice[]>();
  readonly forest = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly controlId = input('', { alias: 'control-id' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly previousLabel = input($localize`:@@householdPreviousMonth:Previous month`, { alias: 'previous-label' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly nextLabel = input($localize`:@@householdNextMonth:Next month`, { alias: 'next-label' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly previousDisabled = input(false, { alias: 'previous-disabled' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly nextDisabled = input(false, { alias: 'next-disabled' });
  readonly stepPeriod = output<-1 | 1>();
  readonly periodSelected = output<string>();

  protected monthLabel(label: string): string {
    return label.charAt(0).toLocaleUpperCase() + label.slice(1);
  }

  protected current(value: string): 'date' | 'true' | null {
    if (this.value() !== value) {
      return null;
    }

    return value ? 'date' : 'true';
  }

  protected choose(value: string): void {
    this.close();
    this.periodSelected.emit(value);
  }

  protected escape(event: Event): void {
    if (!this.open()) {
      return;
    }

    event.stopPropagation();
    this.close();
  }

  private close(): void {
    this.open.set(false);
    this.toggle()?.nativeElement.focus();
  }
}
