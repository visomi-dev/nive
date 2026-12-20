import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { DatabaseHttp } from '../shared/db/http';
import { VaultNavigation } from '../vault/vault-navigation';

import { VaultResource } from './vault-resource';
import { VaultProfile } from './vault-profile';
import { VaultWorkspaces } from './vault-workspaces';
import { VaultWorkspace } from './vault-workspace';

export const vaultWorkspaceProviders = [
  VaultWorkspace,
  DatabaseHttp,
  AuthHttp,
  VaultResource,
  VaultProfile,
  VaultWorkspaces,
  VaultNavigation,
];
