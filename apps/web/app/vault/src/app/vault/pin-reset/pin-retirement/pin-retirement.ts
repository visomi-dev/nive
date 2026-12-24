import { Component, computed, inject } from '@angular/core';
import { Alert, Button } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../../db/vault-workspace';

@Component({
  selector: 'app-pin-retirement',
  imports: [Alert, Button],
  templateUrl: './pin-retirement.html',
})
export class PinRetirement {
  protected readonly workspace = inject(VaultWorkspace);

  protected readonly retirement = computed(() => this.workspace.privateResource.pinRetirement?.());
}
