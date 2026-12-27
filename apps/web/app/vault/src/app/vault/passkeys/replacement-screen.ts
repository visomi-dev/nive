import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  DestroyRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session } from '@nive/web-angular/auth/session/session';
import { Button, Field, Heading, Link, PinInput, Text } from '@nive/web-angular/ui';
import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';
import type { VaultPrfUses } from '@visomi-stack/web-frontend-db';

import { VaultWorkspaces } from '../../db/vault-workspaces';
import {
  createCombinedCredential,
  getCombinedCredential,
  type CombinedEvaluation,
} from '../../shared/passkey/combined-webauthn';
import { vaultErrorCode, vaultMessage } from '../../shared/vault/vault-messages';
import { VaultSession } from '../../shared/vault/vault-session';
import { CombinedPasskey } from '../../shared/passkey/combined-passkey';
import { evaluateVaultPasskey } from '../../shared/vault/unlock-passkeys';
import { vaultSelectionFragment } from '../vault-selection';
import { vaultStorageKey } from '../../shared/storage/local-data';

import { replacementErrorCode, restartReplacementCode, retryReplacementCode } from './replacement-code';
import { ReplacementLocal, type ReplacementVault, type Scope } from './replacement-local';

type Options<T> = { challengeId: string; options: T };
type Assertion = Options<PublicKeyCredentialRequestOptionsJSON> & { expiresAt: string };
type Operation = { id: string; expiresAt: string; version: number; codeAttempts: number; assertion?: Assertion };
type Proof = 'passkey' | 'email' | 'totp';
type Entry = Scope & { words?: boolean; generation?: number; binding?: WrappingContext; pin: boolean };

const useFor = (scope: Scope) => (scope.kind === 'family' ? 'household' : 'personal');

@Component({
  selector: 'app-passkey-replacement',
  imports: [AuthFeedback, Button, CodeEntry, Field, Heading, Link, PinInput, RouterLink, Text],
  providers: [Action, AuthHttp, CombinedPasskey, ReplacementLocal, VaultWorkspaces],
  templateUrl: './replacement-screen.html',
})
export class ReplacementScreen {
  private readonly passkeys = inject(CombinedPasskey);
  private readonly local = inject(ReplacementLocal);
  private readonly directory = inject(VaultWorkspaces);
  private readonly session = inject(Session);
  private readonly vault = inject(VaultSession);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly lifetime = new AbortController();
  private readonly cleanup = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  private readonly ownerId = computed(() => this.session.user()?.id);

  private readonly rewrapAfterRender = signal<(() => void) | null>(null);
  private readonly pins = new Map<string, Uint8Array>();

  private operation: Operation | undefined;
  private candidate: Assertion | undefined;
  private pinTimer: number | undefined;

  protected readonly action = inject(Action);

  protected readonly step = signal<'idle' | 'choose' | 'code' | 'check' | 'confirm' | 'assert' | 'done'>('idle');
  protected readonly codeKind = signal<'email' | 'totp'>('email');
  protected readonly proofs = signal({ email: false, totp: false });
  protected readonly entries = signal<Entry[]>([]);
  protected readonly pending = signal<Entry[]>([]);
  protected readonly checked = signal<string[]>([]);
  protected readonly blocked = signal<Scope | null>(null);
  protected readonly pinError = signal<string | null>(null);

  protected readonly pinDrafts = signal<Record<string, string>>({});

  readonly credential = input.required<string>();
  readonly changed = output<void>();

  readonly replacing = computed(() => this.step() !== 'idle' && this.step() !== 'done');

  protected pinDraft(scopeId: string, value: string): void {
    this.pinDrafts.update((drafts) => ({ ...drafts, [scopeId]: value }));
  }

  protected name(scope: Scope) {
    return scope.kind === 'family'
      ? $localize`:@@replaceHousehold:Household vault`
      : $localize`:@@replacePersonal:Personal vault`;
  }

  protected params({ tenantId, scopeId, objectId, kind }: Scope) {
    return { tenantId, scopeId, objectId: objectId ?? scopeId, ...(kind === 'family' && { kind }) };
  }

  protected fragment(scope: Scope) {
    return vaultSelectionFragment({ ...scope, objectId: scope.objectId ?? scope.scopeId });
  }

  protected open(): void {
    void this.run(async () => {
      this.proofs.set({ email: false, totp: false });
      this.step.set('choose');

      const proofs = await this.passkeys.replacementProofs(this.lifetime.signal);

      this.proofs.set(proofs);
    });
  }

  protected start(proof: Proof): void {
    void this.run(async () => {
      this.blocked.set(null);

      try {
        if (proof !== 'passkey' || !this.operation?.assertion) {
          const version = this.session.operationVersion();
          const { operationId, expiresAt, assertion } = await this.post<{
            operationId: string;
            expiresAt: string;
            assertion?: Assertion;
          }>('start', { proof });

          this.operation = { id: operationId, expiresAt, version, assertion, codeAttempts: 0 };
        }

        if (proof !== 'passkey') {
          this.codeKind.set(proof);
          this.step.set('code');

          return;
        }

        const { assertion } = this.requireOperation();

        if (!assertion) {
          throw new Error('passkey_unavailable');
        }

        const credential = await this.prompt(assertion.expiresAt, (abortSignal) =>
          getCombinedCredential(this.view!, assertion.options, abortSignal),
        );

        if (credential) {
          credential.evaluation.discard();

          await this.prove({ kind: proof, challengeId: assertion.challengeId, response: credential.response });
        }
      } catch (error) {
        await this.failed(error);
      }
    });
  }

  protected verifyCode(code: string): void {
    void this.run(async () => {
      this.requireOperation().codeAttempts++;

      await this.prove({ kind: this.codeKind(), code });
    }, 'verify');
  }

  protected verifyPin(entry: Entry): void {
    void this.run(async () => {
      this.requireOperation();

      const abort = AbortSignal.any([this.lifetime.signal, this.session.cancellation(), this.vault.cancellation()]);
      const bytes = await this.withPin(entry, async (pin) => {
        await this.local.usePin(entry.binding!, pin, abort);

        abort.throwIfAborted();
      });

      this.pins.get(entry.scopeId)?.fill(0);
      this.pins.set(entry.scopeId, bytes);
      this.checked.set([...this.pins.keys()]);
      this.pinTimer ??= this.view?.setTimeout(() => this.clearPins(), 5 * 60_000);
    });
  }

  protected prepare(): void {
    void this.run(async () => {
      this.requireOperation();

      const missing = this.entries().find(({ words, scopeId }) => !words && !this.pins.has(scopeId));

      this.blocked.set(missing ?? null);
      this.step.set(missing ? 'check' : 'confirm');
    });
  }

  protected create(): void {
    void this.run(async () => {
      try {
        const { id: operationId, expiresAt } = this.requireOperation();
        const missing = this.entries().find(({ words, scopeId }) => !words && !this.pins.has(scopeId));

        if (missing) {
          this.step.set('check');

          return;
        }

        const pinScopes = this.entries().flatMap(({ tenantId, scopeId, generation }) =>
          generation && this.pins.has(scopeId) ? [{ tenantId, scopeId, generation }] : [],
        );
        const creation = await this.post<Options<PublicKeyCredentialCreationOptionsJSON>>('registration/options', {
          operationId,
          pinScopes,
        });
        const registration = await this.prompt(
          expiresAt,
          (abortSignal) => createCombinedCredential(this.view!, creation.options, abortSignal),
          true,
        );

        if (!registration) {
          return;
        }

        registration.evaluation.discard();

        const candidate = await this.post<Assertion>('registration/verify', {
          operationId,
          challengeId: creation.challengeId,
          response: registration.response,
        });

        this.candidate = candidate;
        this.step.set('assert');
      } catch (error) {
        await this.failed(error);
      }
    });
  }

  protected replace(): void {
    void this.run(async () => {
      const assertion = this.candidate;

      if (!assertion) {
        return;
      }

      try {
        const { id: operationId } = this.requireOperation(assertion.expiresAt);
        const affected = this.entries().filter(({ binding }) => binding);
        const uses = this.pinUses(affected);
        const credential = await this.prompt(assertion.expiresAt, (abortSignal) =>
          getCombinedCredential(this.view!, assertion.options, abortSignal, uses),
        );

        if (!credential) {
          return;
        }

        const { response, evaluation } = credential;

        try {
          this.rememberPending(response.id, affected);

          await this.post('commit', { operationId, challengeId: assertion.challengeId, response });

          this.operation = undefined;
          this.candidate = undefined;
          this.step.set('done');
          this.pending.set(affected);
          this.changed.emit();

          await this.finishVerified(affected, response.id, evaluation);
        } finally {
          evaluation.discard();
          this.clearPins();
        }
      } catch (error) {
        await this.failed(error);
      }
    });
  }

  protected retry(entry: Entry): void {
    void this.run(async () => {
      const id = this.credential();
      const use = useFor(entry);
      const bytes = await this.withPin(entry, async (pin) => {
        await this.local.usePin(entry.binding!, pin, this.lifetime.signal);

        const evaluation = await evaluateVaultPasskey(this.view!, id, [use], this.lifetime.signal, () => undefined);

        try {
          await this.finish(entry, pin, id, evaluation);
        } finally {
          evaluation.discard();
        }
      });

      bytes.fill(0);
    });
  }

  protected cancel(): void {
    void this.run(async () => {
      this.clearPins();
      this.step.set('idle');
      this.blocked.set(null);

      await this.cancelOperation();
    });
  }

  private async finishVerified(entries: Entry[], credentialId: string, evaluation: CombinedEvaluation) {
    const abortSignal = this.lifetime.signal;

    abortSignal.throwIfAborted();

    // Wait for the vault session to dispose the old SID's open bindings before rewrapping.
    await new Promise<void>((resolve) => {
      const ready = () => {
        abortSignal.removeEventListener('abort', ready);
        this.rewrapAfterRender.set(null);
        resolve();
      };

      abortSignal.addEventListener('abort', ready, { once: true });
      this.rewrapAfterRender.set(ready);
    });

    if (abortSignal.aborted) {
      return;
    }

    for (const entry of entries) {
      const pin = this.pins.get(entry.scopeId);

      if (pin) {
        await this.finish(entry, pin, credentialId, evaluation).catch((error: unknown) => {
          const code = vaultErrorCode(error);

          if (code !== 'unsupported-prf') {
            this.action.setError(vaultMessage(code));
          }
        });
      }
    }
  }

  private pinUses(entries: Entry[]): VaultPrfUses | undefined {
    const uses = new Set(entries.filter(({ scopeId }) => this.pins.has(scopeId)).map(useFor));

    if (uses.has('personal')) {
      return uses.has('household') ? ['personal', 'household'] : ['personal'];
    }

    return uses.has('household') ? ['household'] : undefined;
  }

  private async resetOperation() {
    this.clearPins();

    await this.cancelOperation().catch(() => undefined);

    this.step.set('choose');
  }

  private async failed(error: unknown) {
    await this.resetOperation();

    if (error instanceof HttpErrorResponse && error.error?.error === 'vault_backup_required') {
      this.blocked.set(error.error.body as Scope);

      return;
    }

    throw error;
  }

  private async prove(proof: object) {
    const operation = this.requireOperation();
    const { vaults, expiresAt } = await this.post<{ vaults: ReplacementVault[]; expiresAt: string }>('proof', {
      operationId: operation.id,
      proof,
    });

    this.operation = { id: operation.id, version: operation.version, expiresAt, codeAttempts: 0 };

    const local = await this.local.localScopes(this.lifetime.signal, this.credential());
    const scopes = [...vaults, ...local.filter(({ scopeId }) => vaults.every((scope) => !(scope.scopeId === scopeId)))];

    const entries = await Promise.all(scopes.map((scope) => this.inspect(scope)));

    this.requireOperation();
    this.entries.set(entries);
    this.step.set('check');
  }

  private async discoverPending(): Promise<void> {
    const abortSignal = this.lifetime.signal;
    let after: string | undefined;

    do {
      await this.directory.load(abortSignal, after);

      after = this.directory.page()?.next ?? undefined;
    } while (after && !this.directory.loadFailure());

    const scopes = this.directory.page()?.items ?? [];
    const entries = await Promise.all(
      scopes.map((scope) => this.inspect({ ...scope, kind: scope.kind ?? null, objectId: scope.objectId ?? null })),
    );

    const saved = this.savedScopes(this.credential());

    this.pending.set(
      entries.filter(
        ({ binding, alternate, scopeId }) =>
          binding &&
          (saved.includes(scopeId) || binding.method === 'passkey-prf' || alternate?.method === 'passkey-prf') &&
          binding.methodId !== this.credential() &&
          alternate?.methodId !== this.credential(),
      ),
    );
  }

  private async inspect(scope: Scope): Promise<Entry & { alternate?: WrappingContext }> {
    const binding = await this.local.binding(scope);
    const alternate = await (binding && this.local.alternate(binding));
    const pin = binding?.method === 'pin-argon2id' || alternate?.method === 'pin-argon2id';

    return { ...scope, binding, alternate, pin };
  }

  private async withPin(entry: Entry, work: (pin: Uint8Array) => Promise<void>) {
    const bytes = new TextEncoder().encode(this.pinDrafts()[entry.scopeId] ?? '');

    this.pinDraft(entry.scopeId, '');

    try {
      if (!entry.binding || (entry.generation && entry.binding.key.generation !== entry.generation)) {
        throw new VaultError('primary-required');
      }

      await work(bytes);

      return bytes;
    } catch (error) {
      bytes.fill(0);

      throw error;
    }
  }

  private async finish(entry: Entry, pin: Uint8Array, id: string, evaluation: CombinedEvaluation) {
    await this.local.usePin(entry.binding!, pin, this.lifetime.signal, { id, use: useFor(entry), evaluation });

    this.pending.update((entries) => entries.filter(({ scopeId }) => scopeId !== entry.scopeId));
    this.rememberPending(id, this.pending());
  }

  private savedScopes(credentialId: string): string[] {
    try {
      const saved = this.view?.localStorage.getItem(vaultStorageKey(`nive:replace-passkey:${this.session.user()?.id}`));
      const [id, ...scopes] = saved?.split(' ') ?? [];

      return id === credentialId ? scopes : [];
    } catch {
      return [];
    }
  }

  private rememberPending(credentialId: string, entries: Entry[]): void {
    try {
      const key = vaultStorageKey(`nive:replace-passkey:${this.session.user()?.id}`);

      if (entries.length) {
        this.view?.localStorage.setItem(key, [credentialId, ...entries.map(({ scopeId }) => scopeId)].join(' '));
      } else {
        this.view?.localStorage.removeItem(key);
      }
    } catch {
      // Stale passkey wrappers also reveal unfinished work when storage is unavailable.
    }
  }

  private async cancelOperation() {
    const operation = this.operation;

    this.operation = undefined;
    this.candidate = undefined;

    if (operation?.version === this.session.operationVersion()) {
      await this.post('cancel', { operationId: operation.id });
    }
  }

  private requireOperation(expiresAt = this.operation?.expiresAt): Operation {
    if (!this.operationIsCurrent(expiresAt)) {
      throw new Error('replacement_expired');
    }

    return this.operation!;
  }

  private operationIsCurrent(expiresAt: string | undefined): boolean {
    return Date.parse(expiresAt ?? '') > Date.now() && this.operation?.version === this.session.operationVersion();
  }

  private async prompt<T extends { evaluation: CombinedEvaluation }>(
    expiresAt: string,
    work: (signal: AbortSignal) => Promise<T>,
    creating = false,
  ): Promise<T | undefined> {
    this.requireOperation(expiresAt);

    const abortSignal = AbortSignal.any([this.lifetime.signal, this.session.cancellation()]);
    const result = await work(abortSignal).catch((error: unknown) => {
      abortSignal.throwIfAborted();
      this.requireOperation(expiresAt);

      if (error instanceof DOMException && creating && error.name === 'InvalidStateError') {
        this.action.setError($localize`:@@replaceOtherProvider:Choose another device or passkey provider.`);
      } else if (
        error instanceof DOMException &&
        ['NotAllowedError', 'AbortError', 'TimeoutError'].includes(error.name)
      ) {
        this.action.setError($localize`:@@replacePromptDismissed:Passkey prompt closed. Try again.`);
      } else {
        throw error;
      }

      return undefined;
    });

    if (abortSignal.aborted || !this.operationIsCurrent(expiresAt)) {
      result?.evaluation.discard();
      abortSignal.throwIfAborted();
      this.requireOperation(expiresAt);
    }

    return result;
  }

  private post<T>(step: string, body: object): Promise<T> {
    return this.passkeys.replace<T>(step, body, this.lifetime.signal);
  }

  private clearPins() {
    this.view?.clearTimeout(this.pinTimer);
    this.pinTimer = undefined;
    for (const bytes of this.pins.values()) {
      bytes.fill(0);
    }

    this.pins.clear();
    this.checked.set([]);
    this.pinDrafts.set({});
  }

  private run(work: () => Promise<void>, name?: string) {
    return this.action.run(
      async () => {
        this.pinError.set(null);

        try {
          await work();
        } catch (error) {
          const code = replacementErrorCode(error);
          const expiry = error instanceof Error && error.message === 'replacement_expired';
          const operation = this.operation;
          const attempts = operation && this.operationIsCurrent(operation.expiresAt) ? operation.codeAttempts : 0;

          if (expiry || (name === 'verify' && !retryReplacementCode(error, attempts))) {
            if (this.operation) {
              await this.resetOperation();
            }

            this.action.setError(
              expiry ? $localize`:@@replaceExpired:This request expired. Start again.` : restartReplacementCode,
            );
          } else if (code === 'replacement_totp_unavailable') {
            this.action.setError($localize`:@@replaceRecentFactor:Use your current passkey or a code by email.`);
          } else if (code === 'replacement_totp_required') {
            this.action.setError($localize`:@@replaceUseTotp:Use your authenticator app or current passkey.`);
          } else if (code === 'replacement_email_unavailable') {
            this.action.setError(
              $localize`:@@replaceEmailNeedsPassword:Email codes need an account password. Use your current passkey or authenticator app.`,
            );
          } else if (code === 'pin-invalid') {
            this.pinError.set($localize`:@@replacePinInvalid:That PIN didn’t open your vault. Try again.`);
          } else if (code === 'unsupported-prf') {
            this.action.setError($localize`:@@replacePinStillWorks:Use your PIN or 12 words to unlock this vault.`);
          } else {
            throw error;
          }
        }
      },
      { signal: this.lifetime.signal, name },
    );
  }

  private readonly watchLock = effect(() => {
    this.vault.explicitLockVersion();
    this.ownerId();
    untracked(() => this.clearPins());
  });

  private readonly finishAfterSessionRender = afterRenderEffect({
    write: () => this.rewrapAfterRender()?.(),
  });

  private readonly initialize = afterNextRender(() => {
    const abortSignal = this.lifetime.signal;
    const clear = () => this.clearPins();

    this.view?.addEventListener('pagehide', () => this.lifetime.abort(), { signal: abortSignal, once: true });
    this.session.cancellation().addEventListener('abort', clear, { signal: abortSignal, once: true });
    abortSignal.addEventListener('abort', clear, { once: true });

    void this.run(() => this.discoverPending(), 'load');
  });
}
