import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal } from '@angular/core';
import { emptyLedger, ledgerSchema, type Ledger } from '@nive/finance';
import {
  dataAad,
  vaultUnitId,
  VaultError,
  type DataContext,
  type KeyDomain,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { createPinMethodId, createPrfCredential } from '@visomi-stack/web-frontend-db';

import { Session } from '../../auth/session/session';
import { ClientDatabase } from '../../shared/db/database';
import { VaultSession } from '../../shared/vault/vault-session';

const ledgerId = '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1';

function ledgerKey(ownerId: string): KeyDomain {
  return { product: 'nive', domain: 'personal-ledger', scope: { kind: 'tenant', tenantId: ownerId }, generation: 1 };
}

function context(key: KeyDomain, revision: number): DataContext {
  return {
    key,
    target: key.scope,
    objectId: ledgerId,
    schemaVersion: 1,
    revision,
    kind: 'snapshot',
    previousCheckpoint: null,
  };
}

@Service({ autoProvided: false })
export class LedgerStore {
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly database = inject(ClientDatabase);
  private readonly vault = inject(VaultSession);
  private readonly destroyRef = inject(DestroyRef);

  private readonly binding = signal<WrappingContext | null>(null);
  private readonly contents = signal<{ ledger: Ledger; revision: number } | null>(null);
  private readonly detectedMethod = signal<WrappingContext['method'] | null | undefined>(undefined);

  private readonly lifetime = new AbortController();
  private readonly cleanup = this.destroyRef.onDestroy(() => {
    this.lifetime.abort();
    this.lock();
  });

  private opening: AbortController | undefined;

  readonly unlockMethod = this.detectedMethod.asReadonly();
  readonly configured = computed(() => {
    const method = this.unlockMethod();

    return method === undefined ? null : method !== null;
  });
  readonly ready = computed(() => this.isReady());
  readonly ledger = computed(() => (this.ready() ? (this.contents()?.ledger ?? null) : null));

  async detect(): Promise<void> {
    const ownerId = this.session.user()?.id;

    if (!ownerId || !this.session.full() || this.lifetime.signal.aborted) {
      return;
    }

    const abortSignal = AbortSignal.any([this.lifetime.signal, this.session.cancellation()]);
    const key = ledgerKey(ownerId);
    const binding = await this.vault.localBinding(key);

    abortSignal.throwIfAborted();

    if (!binding) {
      await this.requireEmptyVault(ownerId, key, abortSignal);
    }

    abortSignal.throwIfAborted();
    this.detectedMethod.set(binding?.method ?? null);
  }

  async open(pin?: Uint8Array): Promise<void> {
    const ownerId = this.session.user()?.id;
    const view = this.document.defaultView;

    if (!ownerId || !view?.isSecureContext || !this.session.full() || this.opening || this.lifetime.signal.aborted) {
      throw new VaultError('unavailable');
    }

    const opening = new AbortController();

    this.opening = opening;
    const abortSignal = AbortSignal.any([opening.signal, this.lifetime.signal, this.session.cancellation()]);
    const key = ledgerKey(ownerId);
    const method = pin ? 'pin-argon2id' : 'passkey-prf';
    let selected: WrappingContext | undefined;

    try {
      const existing = await this.vault.localBinding(key);

      abortSignal.throwIfAborted();

      if (existing) {
        this.detectedMethod.set(existing.method);

        if (existing.method !== method) {
          const code = existing.method === 'pin-argon2id' ? 'pin-invalid' : 'unavailable';

          throw new VaultError(code);
        }

        selected = existing;
      } else {
        const created = await this.createBinding(ownerId, key, view, method, abortSignal);

        selected = created;
      }

      abortSignal.throwIfAborted();
      this.binding.set(selected);

      await this.vault.connect(selected, view.location.hostname, !existing, { pin });

      abortSignal.throwIfAborted();
      this.detectedMethod.set(selected.method);

      await this.refresh();
    } catch (error) {
      if (selected) {
        this.vault.lockContext(selected);
      }

      throw error;
    } finally {
      this.opening = undefined;
    }
  }

  lock(): void {
    this.opening?.abort();
    const binding = this.binding();

    if (binding) {
      this.vault.lockContext(binding);
    }

    this.binding.set(null);
    this.contents.set(null);
  }

  isReady(): boolean {
    const binding = this.binding();

    return Boolean(binding && this.vault.isSelected(binding) && this.vault.isOpen(binding));
  }

  requireReady(): void {
    this.active();
  }

  guardReady(): () => boolean {
    const binding = this.active();

    return () => this.binding() === binding && this.isReady() && !this.lifetime.signal.aborted;
  }

  async refresh(): Promise<Ledger> {
    const binding = this.active();
    const storage = await this.database.vault(binding.ownerId, this.lifetime.signal);

    try {
      const snapshot = await this.read(binding, storage);

      this.publish(snapshot);

      return snapshot.ledger;
    } finally {
      storage.close();
    }
  }

  async runtimeSnapshot(): Promise<{ ledger: Ledger; revision: number }> {
    await this.refresh();

    this.requireReady();
    const snapshot = this.contents();

    if (!snapshot) {
      throw new VaultError('locked');
    }

    return snapshot;
  }

  async update(transform: (ledger: Ledger) => Ledger, authorized = () => true): Promise<void> {
    const binding = this.active();
    const storage = await this.database.vault(binding.ownerId, this.lifetime.signal);
    const allowed = () => {
      this.current(binding);

      if (!authorized()) {
        throw new VaultError('stale-operation');
      }
    };

    try {
      const snapshot = await this.read(binding, storage);
      const { ledger, revision } = snapshot;

      allowed();
      // A rejected review must be able to compare its draft against the latest saved ledger.
      this.publish(snapshot);
      const updated = transform(ledger);
      const savedRevision = updated === ledger ? revision : revision + 1;

      if (updated !== ledger) {
        const next = context(binding.key, savedRevision);
        const encrypted = await this.vault.prepare(next, JSON.stringify(updated));

        allowed();

        await storage
          .putUnit(vaultUnitId(binding.ownerId, next), revision, encrypted, allowed)
          .catch(async (error: unknown) => {
            if (error instanceof VaultError && error.code === 'revision-conflict') {
              const latest = await this.read(binding, storage);

              allowed();
              this.publish(latest);
            }

            throw error;
          });
      }

      this.current(binding);
      this.publish({ ledger: updated, revision: savedRevision });
    } finally {
      storage.close();
    }
  }

  private async createBinding(
    ownerId: string,
    key: KeyDomain,
    view: Window,
    method: 'passkey-prf' | 'pin-argon2id',
    abortSignal: AbortSignal,
  ): Promise<WrappingContext> {
    await this.requireEmptyVault(ownerId, key, abortSignal);

    abortSignal.throwIfAborted();

    const origin = view.location.origin;
    const base = { key, ownerId, origin, deviceId: view.crypto.randomUUID(), method };

    if (method === 'pin-argon2id') {
      return { ...base, methodId: createPinMethodId(view.crypto) };
    }

    const methodId = await createPrfCredential(
      { origin, rpId: view.location.hostname, credentials: view.navigator.credentials, crypto: view.crypto },
      abortSignal,
    );

    return { ...base, methodId };
  }

  private async requireEmptyVault(ownerId: string, key: KeyDomain, abortSignal: AbortSignal): Promise<void> {
    const storage = await this.database.vault(ownerId, abortSignal);

    try {
      const unit = await storage.getUnit(vaultUnitId(ownerId, context(key, 1)));

      if (unit) {
        throw new VaultError('recovery-required');
      }
    } finally {
      storage.close();
    }
  }

  private active(): WrappingContext {
    const binding = this.binding();

    if (!binding || !this.isReady() || this.lifetime.signal.aborted) {
      throw new VaultError('locked');
    }

    return binding;
  }

  private current(binding: WrappingContext): void {
    if (this.active() !== binding) {
      throw new VaultError('stale-operation');
    }
  }

  private publish(snapshot: { ledger: Ledger; revision: number }): void {
    if ((this.contents()?.revision ?? -1) <= snapshot.revision) {
      this.contents.set(snapshot);
    }
  }

  private async read(binding: WrappingContext, storage: Awaited<ReturnType<ClientDatabase['vault']>>) {
    const envelope = await storage.getUnit(vaultUnitId(binding.ownerId, context(binding.key, 1)));

    this.current(binding);

    if (!envelope) {
      return { ledger: emptyLedger(), revision: 0 };
    }

    const revision = envelope.context.revision;

    if (dataAad(envelope.context) !== dataAad(context(binding.key, revision))) {
      throw new VaultError('corrupt');
    }

    const text = await this.vault.readTextEnvelope(envelope);

    this.current(binding);

    return { ledger: ledgerSchema.parse(JSON.parse(text) as unknown), revision };
  }

  private readonly clearLocked = effect(() => {
    if (!this.ready()) {
      this.contents.set(null);
    }
  });
}
