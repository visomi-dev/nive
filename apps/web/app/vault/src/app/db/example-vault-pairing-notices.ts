import { DOCUMENT } from '@angular/common';
import { Service, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import { PRIMARY_OUTLET, Router } from '@angular/router';
import { z } from 'zod';
import {
  exampleVaultPairingListSchema,
  pairingOriginSchema,
  syntheticHybridPolicy,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { DatabaseHttp } from '../shared/db/http';
import { waitForVaultRetry } from '../shared/db/vault-retry';
import { ClientDatabase } from '../shared/db/database';
import { BrowserRealtimeSession } from '../shared/realtime/browser-realtime-session';

import { watchVaultPairing } from './example-vault-pairing-watch';
import { vaultPrivatePath } from './vault-contracts';

type Request = z.infer<typeof exampleVaultPairingListSchema>[number];
// Every step of a code exchange sends the same hint, but the inbox changes only when a request starts or ends.
const inboxReadGap = 3000;
const originResponse = z.object({ origin: pairingOriginSchema.nullable() });

@Service({ autoProvided: false })
export class ExampleVaultPairingNotices {
  private readonly api = inject(DatabaseHttp);
  private readonly session = inject(Session);
  private readonly database = inject(ClientDatabase);
  private readonly realtime = inject(BrowserRealtimeSession, { optional: true });
  private readonly router = inject(Router);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly rendered = signal(false);
  private readonly notices = signal<Request[]>([]);
  private readonly times = signal(new Map<string, string | null>());

  private readonly reviewRequest = computed(() => {
    const url = this.router.lastSuccessfulNavigation()?.finalUrl;

    if (
      url?.root.children[PRIMARY_OUTLET]?.segments[0]?.path === 'vault' &&
      url.root.children[PRIMARY_OUTLET]?.segments[1]?.path === 'pairing' &&
      url.queryParamMap.get('sample') === 'vault-backup'
    ) {
      return url.queryParamMap.get('requestId');
    }

    return null;
  });

  private wakeNotices?: () => void;
  private nextOriginRead = 0;

  readonly pending = computed(() => {
    const review = this.reviewRequest();

    return this.notices().filter(({ requestId }) => requestId !== review);
  });

  readonly requestTimes = this.times.asReadonly();

  async readRequestTimes(requests: readonly Request[], abortSignal: AbortSignal): Promise<void> {
    for (const request of requests) {
      const { requestId } = request;

      if (this.times().has(requestId)) {
        continue;
      }

      // Leave room for the inbox and approval requests when several codes arrive at once.
      await waitForVaultRetry(Math.max(0, this.nextOriginRead - Date.now()), abortSignal);

      this.nextOriginRead = Date.now() + 3000;

      const details = await this.api
        .vault(`${vaultPrivatePath(request)}/devices/pairing/${requestId}/origin`, undefined, abortSignal)
        .catch(() => undefined);

      abortSignal.throwIfAborted();

      if (details !== undefined) {
        const response = originResponse.safeParse(details);
        const requestedAt = response.success ? (response.data.origin?.requestedAt ?? null) : null;

        this.times.update((times) => new Map(times).set(requestId, requestedAt));
      }
    }
  }

  private setNotices(requests: Request[]): void {
    const active = new Set(requests.map(({ requestId }) => requestId));

    this.times.update((times) => new Map([...times].filter(([id]) => active.has(id))));
    this.notices.set(requests);
  }

  private async load(abortSignal: AbortSignal): Promise<void> {
    try {
      const owner = this.session.user()?.id;

      if (!owner) {
        return;
      }

      const storage = await this.database.vault(owner, abortSignal);
      let scopes: Set<string>;

      try {
        const bindings = await storage.latestBindings(owner);

        scopes = reviewableScopes(bindings);
      } finally {
        storage.close();
      }
      abortSignal.throwIfAborted();

      // Only browsers with a local vault binding can review requests. Unlinked browsers need no inbox poll.
      const raw = await (scopes.size ? this.api.vault('/pairing-requests', undefined, abortSignal) : []);
      const requests = exampleVaultPairingListSchema.parse(raw);

      if (!abortSignal.aborted) {
        this.setNotices(requests.filter((request) => scopes.has(`${request.tenantId}/${request.scopeId}`)));
      }
    } catch {
      if (!abortSignal.aborted) {
        this.setNotices([]);
      }
    }
  }

  private readonly activate = afterNextRender(() => this.rendered.set(true));

  private readonly watch = effect((cleanup) => {
    this.session.operationVersion();

    if (!this.rendered() || !this.view) {
      this.setNotices([]);

      return;
    }

    const controller = new AbortController();
    const { wake, stop } = watchVaultPairing(
      this.view,
      () => this.load(controller.signal),
      () => Boolean(this.realtime?.connected()),
      inboxReadGap,
    );

    this.wakeNotices = wake;

    cleanup(() => {
      this.wakeNotices = undefined;
      stop();
      controller.abort();
    });
  });

  private readonly pairingHints = effect(() => {
    this.realtime?.connected();
    this.realtime?.vaultPairingChanges();

    untracked(() => this.wakeNotices?.());
  });
}

function reviewableScopes(bindings: readonly WrappingContext[]): Set<string> {
  const scopes = new Set<string>();

  for (const { key } of bindings) {
    if (
      key.product === syntheticHybridPolicy.product &&
      key.domain === 'private-resources' &&
      key.scope.kind === 'resource'
    ) {
      scopes.add(`${key.scope.tenantId}/${key.scope.resourceId}`);
    }
  }

  return scopes;
}
