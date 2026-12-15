import { ChangeDetectionStrategy, Component, input } from '@angular/core';

export type WelcomeArtKind =
  | 'spend'
  | 'debt'
  | 'credit-card'
  | 'loan'
  | 'saving'
  | 'web'
  | 'agent'
  | 'import'
  | '6000'
  | '12000'
  | '18000'
  | 'horizon-3'
  | 'horizon-6'
  | 'horizon-12'
  | 'passkey'
  | 'pin'
  | 'achievement';

@Component({
  selector: 'app-welcome-art',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true' },
  templateUrl: './welcome-art.html',
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    svg {
      display: block;
      width: 100%;
      height: auto;
      overflow: visible;
    }
    .scene {
      animation: settle 520ms ease-out both;
      transform-origin: center;
    }
    @keyframes settle {
      from {
        transform: translateY(4px) scale(0.96);
        opacity: 0.65;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .scene {
        animation: none;
      }
    }
  `,
})
export class WelcomeArt {
  readonly kind = input.required<WelcomeArtKind>();
}
