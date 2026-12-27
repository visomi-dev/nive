import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import type { VaultPasskeyUse } from '@visomi-stack/shared-db';

import { DatabaseHttp } from '../shared/db/http';
import { VaultNavigation } from '../vault/vault-navigation';

import { VaultResource, vaultWorkspaceUse } from './vault-resource';
import { VaultProfile } from './vault-profile';
import { VaultWorkspaces } from './vault-workspaces';
import { VaultWorkspace } from './vault-workspace';

export function vaultWorkspaceProviders(use: VaultPasskeyUse) {
  return [
    VaultWorkspace,
    DatabaseHttp,
    AuthHttp,
    VaultResource,
    VaultProfile,
    VaultWorkspaces,
    VaultNavigation,
    { provide: vaultWorkspaceUse, useValue: use },
  ];
}
