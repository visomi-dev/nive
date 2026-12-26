import { renameSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const errorNames = new Set([
  'AbortError',
  'AccountHttpError',
  'Error',
  'RangeError',
  'RetryablePushError',
  'SyntaxError',
  'TimeoutError',
  'TypeError',
  'VaultError',
  'VaultHttpError',
  'ZodError',
]);
const errorCodes = new Set([
  'ABORT_ERR',
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'ECONNREFUSED',
  'ECONNRESET',
  'EEXIST',
  'EIO',
  'EMFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'scope_access_denied',
]);
const errorMessages = new Set([
  'account_request_failed',
  'agent_unavailable',
  'busy',
  'corrupt',
  'fetch failed',
  'invalid',
  'locked',
  'login_required',
  'not_enrolled',
  'private_directory_required',
  'private_file_required',
  'private_path_timeout',
  'private_socket_required',
  'revoked',
  'sync_conflict',
  'sync_push_deferred',
  'unavailable',
  'vault_missing',
  'vault_request_failed',
]);

function allowed(value: unknown, values: ReadonlySet<string>) {
  return typeof value === 'string' && values.has(value) ? value : 'other';
}

function describeError(value: unknown) {
  const error = value instanceof Error ? (value as NodeJS.ErrnoException) : undefined;
  const name = error?.name === 'Error' ? error.constructor.name : error?.name;

  return `class=${allowed(name, errorNames)} code=${allowed(error?.code, errorCodes)} message=${allowed(error?.message, errorMessages)}`;
}

function describeWithCause(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;

  return describeError(error) + (cause === undefined ? '' : ` cause[${describeError(cause)}]`);
}

const scopedVaultRoutes = new Map([
  ['/devices', 'roster'],
  ['/sync/checkpoint', 'sync-checkpoint'],
  ['/sync/pull', 'sync-pull'],
  ['/sync/push', 'sync-push'],
]);

function vaultRoute(pathname: string) {
  if (pathname === '/api/auth/session') {
    return 'session';
  }

  const scoped = /^\/api\/vault\/tenants\/[^/]+\/scopes\/[^/]+\/domains\/private-resources(\/.*)$/.exec(pathname);

  return scopedVaultRoutes.get(scoped?.[1] ?? '');
}

export function captureRevokeDiagnostics(directory: string, agent: boolean) {
  const path = join(directory, `revoke-diagnostics-${process.pid}`);
  const recent: string[] = [];
  let probeStatus = 'missing';
  const save = () => {
    try {
      writeFileSync(`${path}.tmp`, [`error-probe=${probeStatus}`, ...recent].join('\n'), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    } catch {
      // A diagnostic write must never affect a runtime request.
    }
  };
  const record = (line: string) => {
    if (recent.at(-1) === line) {
      return;
    }

    recent.push(line);

    if (recent.length > 12) {
      recent.shift();
    }

    save();
  };
  const mapper = agent ? 'safeError' : 'financeFailure';
  const signature = `function ${mapper}(error) {`;
  const relay = 'throw new Error(result.error);';
  const agentReplies = new WeakSet<Error>();
  const probe = '__niveE2eObserveRevokeError';

  Object.assign(globalThis, {
    [probe]: (error: unknown, fromAgent = false) => {
      try {
        if (fromAgent && error instanceof Error) {
          agentReplies.add(error);
        } else {
          const source = error instanceof Error && agentReplies.has(error) ? 'agent-reply' : mapper;

          record(`${source} ${describeWithCause(error)}`);
        }
      } catch {
        // Error inspection is best effort, including when an error has a throwing accessor.
      }

      return error;
    },
  });

  // Rolldown puts both mappers in the shared vault-socket chunk. Observe their original arguments in memory.
  const bundle = new URL('.', pathToFileURL(process.argv[1])).href;

  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);

      if (!url.startsWith(bundle) || !/^vault-socket-[\w-]+\.mjs$/.test(url.slice(bundle.length)) || !loaded.source) {
        return loaded;
      }

      const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);

      if (!source.includes(signature) || (!agent && !source.includes(relay))) {
        return loaded;
      }

      const observed = source.replace(signature, `${signature} globalThis.${probe}(error);`);

      probeStatus = 'installed';
      save();

      return {
        ...loaded,
        source: agent ? observed : observed.replace(relay, `throw globalThis.${probe}(new Error(result.error), true);`),
      };
    },
  });
  save();

  return (pathname: string, response: Promise<Response>) => {
    const route = vaultRoute(pathname);

    if (!route) {
      return;
    }

    // Observe the fetch separately so errors here cannot change its result.
    void response
      .then(
        (result) => record(`http ${route} status=${result.status}`),
        (error: unknown) => {
          let outcome = 'failed';

          if (error instanceof Error && error.name === 'TimeoutError') {
            outcome = 'timed-out';
          } else if (error instanceof Error && error.name === 'AbortError') {
            outcome = 'aborted';
          }

          record(`http ${route} ${outcome} ${describeWithCause(error)}`);
        },
      )
      .catch(() => undefined);
  };
}
