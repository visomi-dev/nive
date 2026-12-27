import {
  Component,
  Renderer2,
  RendererStyleFlags2,
  type TemplateRef,
  ViewContainerRef,
  afterRenderEffect,
  inject,
  signal,
  viewChild,
  type EmbeddedViewRef,
} from '@angular/core';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';

import { PasskeyEntry } from '../../shared/passkey/passkey-entry/passkey-entry';

import { HomeOpening, type HomeHeader } from './home-opening';

function transform(from: DOMRect, to: DOMRect): string {
  return `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width}, ${from.height / to.height})`;
}

@Component({
  selector: 'app-home-opening-layer',
  imports: [AuthShell, PasskeyEntry],
  templateUrl: './home-opening-layer.html',
  styleUrl: './home-opening-layer.css',
})
export class HomeOpeningLayer {
  private readonly renderer = inject(Renderer2);

  private readonly stage = viewChild.required('stage', { read: ViewContainerRef });

  private readonly art = viewChild.required<TemplateRef<unknown>>('art');

  private artwork?: EmbeddedViewRef<unknown>;

  protected readonly opening = inject(HomeOpening);

  protected readonly docked = signal(false);
  protected readonly moving = signal(false);

  private dock(header: HomeHeader): void {
    const stage = this.stage();
    const index = this.artwork ? stage.indexOf(this.artwork) : -1;

    if (index < 0) {
      this.docked.set(true);
      this.moving.set(false);
      this.artwork = header.container.createEmbeddedView(this.art());

      return;
    }

    const [field, mark] = (this.artwork!.rootNodes as HTMLElement[]).filter((node) => node.nodeType === 1);
    const targetField = header.field.getBoundingClientRect();
    const targetMark = header.mark.getBoundingClientRect();

    // Keep the measured rise frame when Angular moves the same view into the header.
    this.renderer.setStyle(
      field,
      '--from',
      transform(field.getBoundingClientRect(), targetField),
      RendererStyleFlags2.DashCase,
    );

    this.renderer.setStyle(
      mark,
      '--from',
      transform(mark.getBoundingClientRect(), targetMark),
      RendererStyleFlags2.DashCase,
    );

    this.moving.set(true);
    this.docked.set(true);

    stage.detach(index);
    header.container.insert(this.artwork!);
  }

  private readonly renderArtwork = afterRenderEffect({
    write: () => {
      const header = this.opening.header();
      const slow = this.opening.slow();
      const stage = this.stage();

      if (slow && (!this.artwork || this.artwork.destroyed || this.docked())) {
        this.artwork?.destroy();
        this.docked.set(false);
        this.artwork = stage.createEmbeddedView(this.art());

        return;
      }

      if (!slow && header && (!this.artwork || this.artwork.destroyed || stage.indexOf(this.artwork) >= 0)) {
        this.dock(header);

        return;
      }

      if (!(!slow && !header)) {
        return;
      }

      this.artwork?.destroy();
      this.artwork = undefined;
    },
  });
}
