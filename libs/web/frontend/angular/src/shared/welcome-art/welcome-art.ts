import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

const budgetStacks = { '6000': [0], '12000': [-27, 27], '18000': [-55, 0, 55] };
const horizonPages = { 'horizon-3': [], 'horizon-6': [8], 'horizon-12': [16, 8] };

export type WelcomeArtKind =
  | 'mail'
  | 'words'
  | 'weekly'
  | 'biweekly'
  | 'monthly'
  | 'spend'
  | 'debt'
  | 'credit-card'
  | 'loan'
  | 'saving'
  | 'web'
  | 'agent'
  | 'import'
  | keyof typeof budgetStacks
  | keyof typeof horizonPages
  | 'passkey'
  | 'pin'
  | 'account'
  | 'movement'
  | 'achievement';

@Component({
  selector: 'app-welcome-art',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet],
  host: { 'aria-hidden': 'true' },
  templateUrl: './welcome-art.html',
  styleUrl: './welcome-art.css',
})
export class WelcomeArt {
  readonly prefix = input('');
  protected readonly walletGradient = computed(() => `${this.prefix()}-wallet-color`);

  readonly kind = input.required<WelcomeArtKind>();
  protected readonly budgetStacks = computed(() => budgetStacks[this.kind() as keyof typeof budgetStacks]);
  protected readonly horizonPages = computed(() => horizonPages[this.kind() as keyof typeof horizonPages]);
}
