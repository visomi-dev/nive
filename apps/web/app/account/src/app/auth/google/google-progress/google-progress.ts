import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { CenteredLoader } from '@nive/web-angular/ui';

@Component({
  selector: 'app-google-progress',
  imports: [CenteredLoader, NgTemplateOutlet],
  templateUrl: './google-progress.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.absolute]': 'centered()', class: 'inset-x-0 top-0' },
})
export class GoogleProgress {
  readonly centered = input(true);
  readonly active = input.required<boolean>();
  readonly intent = input<'login' | 'link' | 'reauth'>('login');
}
