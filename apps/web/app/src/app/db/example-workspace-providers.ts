import { AuthHttp } from '../auth/shared/http';
import { DatabaseHttp } from '../shared/db/http';
import { VaultNavigation } from '../vault/vault-navigation';

import { ExamplePrivateResource } from './example-private-resource';
import { ExampleVaultProfile } from './example-vault-profile';
import { ExampleVaultWorkspaces } from './example-vault-workspaces';
import { ExampleWorkspace } from './example-workspace';

export const exampleWorkspaceProviders = [
  ExampleWorkspace,
  DatabaseHttp,
  AuthHttp,
  ExamplePrivateResource,
  ExampleVaultProfile,
  ExampleVaultWorkspaces,
  VaultNavigation,
];
