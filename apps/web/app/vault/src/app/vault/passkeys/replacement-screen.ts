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

import { ReplacementLocal, type ReplacementVault, type Scope } from './replacement-local';

type Options<T> = { challengeId: string; options: T };
type Assertion = Options<PublicKeyCredentialRequestOptionsJSON>;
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

  private operationId: string | undefined;
  private candidate: Assertion | undefined;
  private pinTimer: number | undefined;

  protected readonly action = inject(Action);

  protected readonly step = signal<'idle' | 'choose' | 'code' | 'check' | 'confirm' | 'assert' | 'done'>('idle');
  protected readonly codeKind = signal<'email' | 'totp'>('email');
  protected readonly entries = signal<Entry[]>([]);
  protected readonly pending = signal<Entry[]>([]);
  protected readonly checked = signal<string[]>([]);
  protected readonly blocked = signal<Scope | null>(null);
  protected readonly pinError = signal<string | null>(null);

  protected readonly pinDrafts = signal<Record<string, string>>({});

  readonly credential = input.required<string>();
  readonly changed = output<void>();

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

  protected start(proof: Proof): void {
    void this.run(async () => {
      this.blocked.set(null);
      const view = this.view!;
      const { operationId, assertion } = await this.post<{ operationId: string; assertion?: Assertion }>('start', {
        proof,
      });

      this.operationId = operationId;

      if (proof !== 'passkey') {
        this.codeKind.set(proof);
        this.step.set('code');

        return;
      }

      if (!assertion) {
        throw new Error('passkey_unavailable');
      }

      const { response, evaluation } = await getCombinedCredential(view, assertion.options, this.lifetime.signal);

      evaluation.discard();

      await this.prove({ kind: proof, challengeId: assertion.challengeId, response });
    });
  }

  protected verifyCode(code: string): void {
    void this.run(() => this.prove({ kind: this.codeKind(), code }), 'verify');
  }

  protected verifyPin(entry: Entry): void {
    void this.run(async () => {
      const bytes = await this.withPin(entry, (pin) => this.local.usePin(entry.binding!, pin, this.lifetime.signal));

      this.pins.get(entry.scopeId)?.fill(0);
      this.pins.set(entry.scopeId, bytes);
      this.checked.set([...this.pins.keys()]);
      this.view?.clearTimeout(this.pinTimer);
      this.pinTimer = this.view?.setTimeout(() => this.clearPins(), 5 * 60_000);
    });
  }

  protected async prepare(): Promise<void> {
    await this.run(async () => {
      const missing = this.entries().find(({ words, scopeId }) => !words && !this.pins.has(scopeId));

      if (missing) {
        this.blocked.set(missing);

        return;
      }

      this.blocked.set(null);
      this.step.set('confirm');
    });
  }

  protected create(): void {
    void this.run(async () => {
      const abortSignal = this.lifetime.signal;
      const operationId = this.operationId;
      const pinScopes = this.entries().flatMap(({ tenantId, scopeId, generation }) =>
        generation && this.pins.has(scopeId) ? [{ tenantId, scopeId, generation }] : [],
      );

      try {
        const create = await this.post<Options<PublicKeyCredentialCreationOptionsJSON>>('registration/options', {
          operationId,
          pinScopes,
        });
        const registration = await createCombinedCredential(this.view!, create.options, abortSignal);

        registration.evaluation.discard();

        const candidate = await this.post<Assertion>('registration/verify', {
          operationId,
          challengeId: create.challengeId,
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
        const affected = this.entries().filter(({ binding }) => binding);
        const uses = this.pinUses(affected);
        const { response, evaluation } = await getCombinedCredential(
          this.view!,
          assertion.options,
          this.lifetime.signal,
          uses,
        );

        try {
          this.rememberPending(response.id, affected);

          await this.post('commit', { operationId: this.operationId, challengeId: assertion.challengeId, response });

          this.operationId = undefined;
          this.candidate = undefined;
          this.step.set('done');
          this.pending.set(affected);
          this.changed.emit();

          await this.finishVerified(affected, response.id, evaluation);
        } finally {
          evaluation.discard();
        }
      } catch (error) {
        await this.failed(error);
      } finally {
        this.clearPins();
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

  private async failed(error: unknown) {
    this.clearPins();

    await this.cancelOperation().catch(() => undefined);

    this.step.set('choose');

    if (error instanceof HttpErrorResponse && error.error?.error === 'vault_backup_required') {
      this.blocked.set(error.error.body as Scope);

      return;
    }

    throw error;
  }

  private async prove(proof: object) {
    const { vaults } = await this.post<{ vaults: ReplacementVault[] }>('proof', {
      operationId: this.operationId,
      proof,
    });

    const local = await this.local.localScopes(this.lifetime.signal, this.credential());
    const scopes = [...vaults, ...local.filter(({ scopeId }) => vaults.every((scope) => !(scope.scopeId === scopeId)))];

    const entries = await Promise.all(scopes.map((scope) => this.inspect(scope)));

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
    let alternate: WrappingContext | undefined;

    if (binding) {
      const stored = await this.local.alternate(binding);

      alternate = stored;
    }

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
      const key = `nive:replace-passkey:${this.session.user()?.id}`;
      const saved = this.view?.localStorage.getItem(key);
      const [id, ...scopes] = saved?.split(' ') ?? [];

      return id === credentialId ? scopes : [];
    } catch {
      return [];
    }
  }

  private rememberPending(credentialId: string, entries: Entry[]): void {
    try {
      const key = `nive:replace-passkey:${this.session.user()?.id}`;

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
    const operationId = this.operationId;

    this.operationId = undefined;
    this.candidate = undefined;

    if (operationId) {
      await this.post('cancel', { operationId });
    }
  }

  private post<T>(step: string, body: object): Promise<T> {
    return this.passkeys.replace<T>(step, body, this.lifetime.signal);
  }

  private clearPins() {
    this.view?.clearTimeout(this.pinTimer);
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
          let code: unknown;

          if (error instanceof HttpErrorResponse) {
            code = error.error?.error;
          } else if (error instanceof VaultError) {
            code = error.code;
          }

          if (code === 'replacement_totp_unavailable') {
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
