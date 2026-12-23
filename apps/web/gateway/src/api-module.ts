import type { BackupObjects, Database } from '@visomi-stack/backend-db';
import type { MailTransport, RealtimePublisher, VaultWatchTarget } from '@visomi-stack/backend-shared';
import type { Observability } from '@visomi-stack/web-backend-shared';
import type { Request, RequestHandler } from 'express';
import type { Pool } from 'pg';

import type { AuthSnapshot } from './application-module';

// The gateway depends on the compiled public surface, not API source or auth internals.
export type EmbeddedAuthentication = {
  middleware: RequestHandler[];
  snapshot?: (request: Request) => AuthSnapshot;
  googleEnabled?: boolean;
  realtime?: {
    origin: string;
    requireOriginHost?: boolean;
    readSession: RequestHandler;
    readUser: (serialized: unknown) => Promise<string | null>;
    watchExpiration: (sessionId: string, requestId: string) => Promise<number>;
    watchVault?: (session: { id: string; user: unknown; csrf?: string }, proof: unknown) => Promise<VaultWatchTarget>;
  };
};
export type ApiModule = {
  vaultApiVersion?: 1;
  singlePasskeySignupMode?: () => 'off' | 'preview' | 'on';
  createBackupObjects?: (environment: NodeJS.ProcessEnv) => BackupObjects | undefined;
  createApp: (options: {
    observability?: Observability;
    basePath?: string;
    surface?: 'auth' | 'app' | 'vault';
    auth?: EmbeddedAuthentication;
    authMode: 'managed';
    errorMode: 'inherited';
    helmetMode: 'inherited';
    trustProxy?: string[] | 1;
    backupObjects?: BackupObjects;
  }) => RequestHandler;
  authConfig: (input: {
    origin: string;
    rpId: string;
    authOrigin?: string;
    appOrigin?: string;
    siteOrigin?: string;
    secret: string;
    googleClientId?: string;
    totpKey?: string;
  }) => unknown;
  createAuthentication: (input: {
    database: Database;
    pool: Pool;
    config: unknown;
    mail?: MailTransport;
    realtimePublisher?: RealtimePublisher;
  }) => EmbeddedAuthentication;
};

export function resolveApiModule(namespace: unknown): ApiModule {
  if (!namespace || typeof namespace !== 'object') {
    throw new Error('api_module_invalid');
  }

  const candidate = 'default' in namespace ? namespace.default : namespace;

  if (
    !candidate ||
    typeof candidate !== 'object' ||
    !('createApp' in candidate) ||
    typeof candidate.createApp !== 'function' ||
    !('authConfig' in candidate) ||
    typeof candidate.authConfig !== 'function' ||
    !('createAuthentication' in candidate) ||
    typeof candidate.createAuthentication !== 'function'
  ) {
    throw new Error('api_module_invalid');
  }

  return candidate as ApiModule;
}

export async function loadApi(entry: URL): Promise<ApiModule> {
  if (entry.protocol !== 'file:' || !entry.pathname.endsWith('/app.js') || entry.search || entry.hash) {
    throw new Error('api_entry_invalid');
  }

  const namespace: unknown = await import(entry.href);

  return resolveApiModule(namespace);
}
