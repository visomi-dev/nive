import { Component, DestroyRef, inject, signal } from '@angular/core';
import { Button } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../../db/vault-workspace';

@Component({
  selector: 'app-pin-recovery-review',
  imports: [Button],
  templateUrl: './pin-recovery-review.html',
})
export class PinRecoveryReview {
  private readonly workspace = inject(VaultWorkspace);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly failed = signal(false);

  protected readonly review =
    signal<Awaited<ReturnType<VaultWorkspace['privateResource']['reviewPinRecoveryWrite']>>>(undefined);

  protected async showReview(): Promise<void> {
    const target = this.workspace.target();

    if (!target) {
      return;
    }

    this.failed.set(false);

    try {
      const review = await this.workspace.privateResource.reviewPinRecoveryWrite(target);

      if (!this.destroyRef.destroyed) {
        this.review.set(review);
      }
    } catch {
      if (!this.destroyRef.destroyed) {
        this.failed.set(true);
      }
    }
  }
}
