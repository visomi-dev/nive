import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import { Session, localVaultOwner } from '@nive/web-angular/auth/session/session';
import {
  VaultError,
  keyDomainId,
  wrappingAad,
  vaultWireProductSchema,
  nonLegacyVaultProduct,
  type WrappedKey,
  type WrappingContext,
  type VaultPasskeyUse,
  type VaultWorkspaceTarget,
} from '@visomi-stack/shared-db';
import { PinUnlock, WebCryptoCipher, deviceCustodyContext, isVaultPin } from '@visomi-stack/web-frontend-db';

import { vaultLocalKey } from '../../db/vault-contracts';
import { ClientDatabase } from '../../shared/db/database';
import { vaultStorageKey } from '../../shared/storage/local-data';
import { alternateGenerationIsCurrent } from '../../shared/vault/local-alternate';
import { VaultSession } from '../../shared/vault/vault-session';
import { evaluatedVaultUnlock } from '../../shared/passkey/combined-prf';
import type { CombinedEvaluation } from '../../shared/passkey/combined-webauthn';

export type Scope = VaultWorkspaceTarget & { kind: 'personal' | 'family' | null; objectId: string | null };
export type ReplacementVault = Scope & { generation: number; words: boolean };
type WireScope = Omit<ReplacementVault, 'product'> & { product?: unknown };
export type ReplacementChecklist = { vaults: WireScope[]; expiresAt: string };

export function replacementScopes(vaults: WireScope[]): ReplacementVault[] {
  return vaults.map((scope) => ({ ...scope, product: vaultWireProductSchema.parse(scope.product) }));
}

export function replacementPinScopes(
  scopes: (VaultWorkspaceTarget & { generation?: number })[],
  pins: ReadonlyMap<string, Uint8Array>,
) {
  return scopes.flatMap(({ tenantId, scopeId, product, generation }) =>
    generation && pins.has(scopeId) ? [{ tenantId, scopeId, product: nonLegacyVaultProduct(product), generation }] : [],
  );
}

function replacementStorageKey(ownerId: string | undefined) {
  return vaultStorageKey(`nive:replace-passkey:${ownerId}`);
}

export function pendingReplacementScopes(view: Window | null, ownerId: string | undefined, credentialId: string) {
  try {
    const saved = view?.localStorage.getItem(replacementStorageKey(ownerId));
    const [id, ...scopes] = saved?.split(' ') ?? [];

    return id === credentialId ? scopes : [];
  } catch {
    return [];
  }
}

export function rememberPendingReplacement(
  view: Window | null,
  ownerId: string | undefined,
  credentialId: string,
  entries: { scopeId: string }[],
): void {
  try {
    const key = replacementStorageKey(ownerId);

    if (entries.length) {
      view?.localStorage.setItem(key, [credentialId, ...entries.map(({ scopeId }) => scopeId)].join(' '));
    } else {
      view?.localStorage.removeItem(key);
    }
  } catch {
    // Stale passkey wrappers also reveal unfinished work when storage is unavailable.
  }
}

type Pair = { resource: WrappedKey; custody: WrappedKey };
type Rewrap = { use: VaultPasskeyUse; id: string; evaluation: CombinedEvaluation };

@Service({ autoProvided: false })
export class ReplacementLocal {
  private readonly database = inject(ClientDatabase);
  private readonly vault = inject(VaultSession);
  private readonly session = inject(Session);
  private readonly view = inject(DOCUMENT).defaultView;

  binding(scope: Scope) {
    return this.vault.localLatestBinding(vaultLocalKey(scope));
  }

  alternate(binding: WrappingContext) {
    return this.vault.localAlternate(binding);
  }

  async localScopes(signal: AbortSignal, activeId: string): Promise<Scope[]> {
    const ownerId = localVaultOwner(this.session, false);

    if (!ownerId) {
      return [];
    }

    const storage = await this.database.vault(ownerId, signal);

    try {
      const scopes: Scope[] = [];

      const bindings = await storage.latestBindings(ownerId);

      for (const binding of bindings) {
        const {
          key: { domain, scope, product },
        } = binding;

        if (domain !== 'private-resources' || scope.kind !== 'resource') {
          continue;
        }

        const alternate = await this.alternate(binding);
        const passkey = binding.method === 'passkey-prf' ? binding : alternate;

        if (passkey?.methodId === activeId) {
          scopes.push({
            tenantId: scope.tenantId,
            scopeId: scope.resourceId,
            product,
            objectId: null,
            kind: passkey.use === 'household' ? 'family' : 'personal',
          });
        }
      }

      return scopes;
    } finally {
      storage.close();
    }
  }

  async usePin(binding: WrappingContext, pin: Uint8Array, signal: AbortSignal, next?: Rewrap): Promise<void> {
    const view = this.view;
    const ownerId = localVaultOwner(this.session, false);
    const cancel = AbortSignal.any([signal, this.session.cancellation(), this.vault.cancellation()]);

    if (binding.origin !== view?.location.origin || binding.ownerId !== ownerId || !isVaultPin(pin)) {
      throw new VaultError('pin-invalid');
    }

    const current = await alternateGenerationIsCurrent(this.database, binding, cancel);

    if (!current) {
      throw new VaultError('primary-required');
    }

    const storage = await this.database.vault(ownerId, cancel);
    const crypto = new WebCryptoCipher(view.crypto);
    const pinUnlock = new PinUnlock(async () => Uint8Array.from(pin));
    const clear = () => pinUnlock.cancel();

    cancel.addEventListener('abort', clear, { once: true });

    try {
      const { previous, pinPrimary, resource, custody } = await this.pinPair(storage, binding);

      if (!next) {
        for (const wrapped of [resource, custody]) {
          const bytes = await this.unwrap(crypto, pinUnlock, wrapped, cancel);

          bytes.fill(0);
        }

        return;
      }

      const context: WrappingContext = {
        ...resource.context,
        method: 'passkey-prf',
        methodId: next.id,
        use: next.use,
      };
      const unlock = evaluatedVaultUnlock(context, next.evaluation, cancel);

      try {
        const wrap = async (original: WrappedKey, target: WrappingContext) => {
          const secret = await unlock.secret(target);
          const bytes = await this.unwrap(crypto, pinUnlock, original, cancel);

          try {
            cancel.throwIfAborted();

            const wrapped = await crypto.wrap(secret, bytes, target);

            return wrapped;
          } finally {
            bytes.fill(0);
          }
        };
        const passkey = await wrap(resource, context);
        const device = await wrap(custody, deviceCustodyContext(context));
        const pair = {
          resource: pinPrimary ? { primary: resource, alternate: passkey } : { primary: passkey, alternate: resource },
          custody: pinPrimary ? { primary: custody, alternate: device } : { primary: device, alternate: custody },
        };

        if (previous) {
          await storage.replaceLocalPasskey(previous, pair, cancel);
        } else {
          await storage.localPasskeys!.addPair(pair, cancel);
        }

        this.vault.lockContext(binding);
      } finally {
        unlock.cancel();
      }
    } finally {
      cancel.removeEventListener('abort', clear);
      clear();
      storage.close();
    }
  }

  private async pinPair(storage: Awaited<ReturnType<ClientDatabase['vault']>>, binding: WrappingContext) {
    const previous = await storage.localPasskeys?.getPair(binding);
    const primary = await this.primaries(storage, binding);
    const pinPrimary = binding.method === 'pin-argon2id';
    const resource = pinPrimary ? primary.resource : previous?.resource.alternate;
    const custody = pinPrimary ? primary.custody : previous?.custody.alternate;

    if (resource?.context.method !== 'pin-argon2id' || custody?.context.method !== 'pin-argon2id') {
      throw new VaultError('recovery-required');
    }

    return { previous, pinPrimary, resource, custody };
  }

  private async primaries(
    storage: Awaited<ReturnType<ClientDatabase['vault']>>,
    binding: WrappingContext,
  ): Promise<Pair> {
    const device = deviceCustodyContext(binding);
    const resource = await storage.getKey(keyDomainId(binding.ownerId, binding.key));
    const custody = await storage.getKey(keyDomainId(binding.ownerId, device.key));

    if (
      !resource ||
      !custody ||
      wrappingAad(resource.context) !== wrappingAad(binding) ||
      wrappingAad(custody.context) !== wrappingAad(device)
    ) {
      throw new VaultError('recovery-required');
    }

    return { resource, custody };
  }

  private async unwrap(crypto: WebCryptoCipher, pin: PinUnlock, wrapped: WrappedKey, signal: AbortSignal) {
    const secret = await pin.secret(wrapped.context);

    try {
      signal.throwIfAborted();

      const bytes = await crypto.unwrap(secret, wrapped.context, wrapped).catch(() => {
        throw new VaultError('pin-invalid');
      });

      return bytes;
    } finally {
      secret.fill(0);
    }
  }
}
