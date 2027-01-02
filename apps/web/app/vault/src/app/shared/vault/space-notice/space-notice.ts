import { Session } from '@nive/web-angular/auth/session/session';
import { Component, afterRenderEffect, computed, inject, untracked } from '@angular/core';

import { VaultSpaceNotices } from '../../../db/vault-space-notices';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { VaultSyncStatus } from '../vault-sync-status';

@Component({
  selector: 'app-vault-space-notice',
  host: { class: 'contents' },
  templateUrl: './space-notice.html',
})
export class VaultSpaceNotice {
  private readonly session = inject(Session);
  private readonly workspace = inject(VaultWorkspace);
  private readonly notices = inject(VaultSpaceNotices);
  private readonly sync = inject(VaultSyncStatus);

  private readonly eligible = computed(
    () =>
      this.sync.networkOnline() && this.workspace.vaultReady() && Boolean(this.workspace.privateResource.membership()),
  );

  protected readonly percent = computed(() => {
    const target = this.workspace.target();

    return target && this.eligible() ? this.notices.percent(target) : undefined;
  });

  protected dismiss() {
    const target = this.workspace.target();

    if (target) {
      this.notices.dismiss(target);
    }
  }

  private readonly checkAfterRender = afterRenderEffect(() => {
    const target = this.workspace.target();

    if (target && this.eligible() && !this.session.cancellation().aborted) {
      untracked(() => this.workspace.checkSpaceUsage(target));
    }
  });
}
