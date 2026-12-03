import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, effect, inject, signal } from '@angular/core';
import {
  bearer,
  capabilities,
  enrollmentLifetime,
  importDigest,
  localWebOrigin,
  movementDigest,
  postMovement,
  proposalLifetime,
  runtimeUrl,
  runtimeWork,
  sameMovement,
  summarize,
  validateMovement,
  type Capability,
  type ImportBatch,
  type Ledger,
  type MovementInput,
  type RuntimeCall,
  type RuntimeResult,
} from '@nive/finance';
import { z } from 'zod';

import { Session } from '../../auth/session/session';

import { LedgerStore } from './ledger-store';

type Link = {
  token: string;
  ownerId: string;
  sessionVersion: number;
  expiresAt: number;
  grants: readonly Capability[];
  cancellation: AbortController;
};
type Proposal = {
  id: string;
  movement: MovementInput;
  digest: string;
  expiresAt: number;
};
export type ImportProposal = { id: string; batch: ImportBatch; digest: string; expiresAt: number };
type Receipt = { original: string; status: 'pending' | 'rejected' | 'applied' | 'expired' };
type ReviewedProposal = { proposal: Proposal; movement: MovementInput };
const next = z.strictObject({ work: runtimeWork.nullable(), expiresAt: z.number().int().positive() });

@Service({ autoProvided: false })
export class LocalAgent {
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly session = inject(Session);
  private readonly store = inject(LedgerStore);

  private readonly connection = signal<Link | null>(null);
  private readonly pending = signal<Proposal | ImportProposal | null>(null);

  private readonly receipts = new Map<string, Receipt>();
  private readonly cleanup = this.destroyRef.onDestroy(() => this.revoke());

  private timer: ReturnType<typeof setTimeout> | undefined;

  readonly connected = computed(() => this.connection() !== null);
  readonly grants = computed(() => this.connection()?.grants ?? []);
  readonly proposal = computed(() => {
    const value = this.pending();

    return value && 'movement' in value ? value : null;
  });
  readonly importProposal = computed(() => {
    const value = this.pending();

    return value && 'batch' in value ? value : null;
  });

  async connect(value: string, requested: Capability[]): Promise<void> {
    const code = bearer.parse(value.trim());
    const grants = capabilities.parse(requested);
    const view = this.document.defaultView;
    const ownerId = this.session.user()?.id;

    if (!view || !localWebOrigin(view.location.origin) || !ownerId || this.connection() || this.destroyRef.destroyed) {
      throw new Error('unavailable');
    }

    await this.session.load(true);

    if (!this.session.full() || this.session.user()?.id !== ownerId || this.destroyRef.destroyed) {
      throw new Error('permission_denied');
    }

    const token = Array.from(view.crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    const link: Link = {
      token,
      ownerId,
      sessionVersion: this.session.operationVersion(),
      expiresAt: Date.now() + enrollmentLifetime,
      grants,
      cancellation: new AbortController(),
    };
    const response = await this.request(
      '/pair',
      code,
      { channel: token, capabilities: grants },
      link.cancellation.signal,
    );

    if (response.status !== 204) {
      throw new Error('unavailable');
    }

    if (!this.sameSession(link)) {
      this.disconnect(link);

      throw new Error('permission_denied');
    }

    this.connection.set(link);
    this.schedule(link, 0);
  }

  revoke(): void {
    const link = this.connection();

    if (link) {
      this.disconnect(link);
    }
  }

  review(input: MovementInput): ReviewedProposal {
    const proposal = this.usableProposal();

    if (!('movement' in proposal)) {
      throw new Error('invalid');
    }

    return { proposal, movement: validateMovement(this.store.ledger()!, input) };
  }

  async approve(review: ReviewedProposal): Promise<void> {
    await this.save(review.proposal, 'prepare-movement', (ledger) =>
      postMovement(ledger, review.proposal.id, review.movement, review.proposal.digest),
    );
  }

  async approveImport(proposal: ImportProposal, before: Ledger, reviewed: Ledger): Promise<void> {
    await this.save(proposal, 'prepare-import', (current) => {
      if (JSON.stringify(current) !== JSON.stringify(before)) {
        throw new Error('stale_review');
      }

      return reviewed;
    });
  }

  reject(): void {
    const proposal = this.usableProposal();

    this.receipts.get(proposal.id)!.status = 'rejected';
    this.pending.set(null);
  }

  private async save(
    proposal: Proposal | ImportProposal,
    capability: Capability,
    transform: (ledger: Ledger) => Ledger,
  ): Promise<void> {
    const link = this.connection();

    if (!link || this.usableProposal() !== proposal) {
      throw new Error('expired');
    }

    await this.session.load(true);

    const authorized = () =>
      this.current(link) &&
      link.grants.includes(capability) &&
      this.store.isReady() &&
      this.pending() === proposal &&
      Date.now() < proposal.expiresAt;

    if (!authorized()) {
      throw new Error('permission_denied');
    }

    await this.store.update(transform, authorized);

    const receipt = this.receipts.get(proposal.id);

    if (receipt) {
      receipt.status = 'applied';
    }

    this.pending.set(null);
  }

  private usableProposal(): Proposal | ImportProposal {
    const link = this.connection();
    const proposal = this.pending();

    if (!link || !this.current(link) || !this.store.ledger() || !proposal || Date.now() >= proposal.expiresAt) {
      throw new Error('expired');
    }

    return proposal;
  }

  private sameSession(link: Link): boolean {
    return (
      !this.destroyRef.destroyed &&
      this.session.full() &&
      this.session.user()?.id === link.ownerId &&
      this.session.operationVersion() === link.sessionVersion &&
      !this.session.cancellation().aborted
    );
  }

  private current(link: Link): boolean {
    return (
      this.connection() === link &&
      !link.cancellation.signal.aborted &&
      Date.now() < link.expiresAt &&
      this.sameSession(link)
    );
  }

  private disconnect(link: Link): void {
    if (this.connection() === link) {
      this.connection.set(null);
      clearTimeout(this.timer);
      this.pending.set(null);
      this.receipts.clear();
    }

    link.cancellation.abort();
    void this.request('/revoke', link.token, {}, undefined).catch(() => undefined);
  }

  private schedule(link: Link, delay = 400): void {
    this.timer = setTimeout(() => void this.poll(link), delay);
  }

  private async poll(link: Link): Promise<void> {
    if (!this.current(link)) {
      this.disconnect(link);

      return;
    }

    const abortSignal = link.cancellation.signal;

    try {
      const response = await this.request('/next', link.token, {}, abortSignal);

      if (!response.ok) {
        throw new Error('unavailable');
      }

      const payload: unknown = await response.json();
      const state = next.parse(payload);

      link.expiresAt = Math.min(link.expiresAt, state.expiresAt);

      if (!this.current(link)) {
        this.disconnect(link);

        return;
      }

      this.expireProposal();

      if (state.work) {
        const result = await this.run(link, state.work.call);

        if (!this.current(link)) {
          this.disconnect(link);

          return;
        }

        // A lock between reading and returning prevents release of the projection.
        const reply = this.store.isReady() ? result : { error: 'locked' };

        await this.request('/reply', link.token, { id: state.work.id, result: reply }, abortSignal);
      }
    } catch {
      this.disconnect(link);

      return;
    }

    if (this.current(link)) {
      this.schedule(link);
    }
  }

  private canRespond(link: Link): boolean {
    return this.current(link) && this.store.isReady();
  }

  private async run(link: Link, call: RuntimeCall): Promise<RuntimeResult> {
    if (!link.grants.includes(call.capability)) {
      return { error: 'permission_denied' };
    }

    if (!this.store.isReady()) {
      return { error: 'locked' };
    }

    await this.session.load(true);

    if (!this.current(link)) {
      return { error: 'permission_denied' };
    }

    try {
      const ledger = await this.store.refresh();

      if (!this.canRespond(link)) {
        return { error: 'locked' };
      }

      if (call.capability === 'read-summary') {
        return summarize(ledger, call.input.month);
      }

      const { requestId } = call.input;
      const fingerprint =
        call.capability === 'prepare-import' ? importDigest(call.input) : movementDigest(call.input.movement);
      const original = await fingerprint;

      if (!this.canRespond(link)) {
        return { error: 'locked' };
      }

      const existing = this.existingProposal(ledger, call, requestId, original);

      if (existing) {
        return existing;
      }

      if (this.pending() || this.receipts.size >= 100) {
        return { error: 'busy' };
      }

      const expiresAt = Date.now() + proposalLifetime;

      if (call.capability === 'prepare-import') {
        this.pending.set({ id: requestId, batch: call.input, digest: original, expiresAt });
      } else {
        const movement = validateMovement(ledger, call.input.movement);

        this.pending.set({ id: requestId, movement, digest: original, expiresAt });
      }

      this.receipts.set(requestId, { original, status: 'pending' });

      return { proposalId: requestId, status: 'pending' };
    } catch {
      return { error: this.store.isReady() ? 'invalid' : 'locked' };
    }
  }

  private existingProposal(
    ledger: Ledger,
    call: Exclude<RuntimeCall, { capability: 'read-summary' }>,
    requestId: string,
    original: string,
  ): RuntimeResult | undefined {
    const receipt = this.receipts.get(requestId);

    if (receipt) {
      if (original !== receipt.original) {
        return { error: 'conflict' };
      }

      return receipt.status === 'expired' ? { error: 'expired' } : { proposalId: requestId, status: receipt.status };
    }

    const applied = ledger.imports.find((entry) => entry.id === requestId);

    if (applied) {
      return applied.digest === original ? { proposalId: requestId, status: 'applied' } : { error: 'conflict' };
    }

    if (ledger.imports.some((entry) => entry.digest === original)) {
      return { proposalId: requestId, status: 'applied' };
    }

    const duplicate = ledger.movements.find((entry) => entry.id === requestId);

    if (!duplicate) {
      return undefined;
    }

    if (call.capability !== 'prepare-movement') {
      return { error: 'conflict' };
    }

    const matches = duplicate.proposalDigest
      ? duplicate.proposalDigest === original
      : sameMovement(duplicate.movement, call.input.movement);

    return matches ? { proposalId: requestId, status: 'applied' } : { error: 'conflict' };
  }

  private expireProposal(): void {
    const proposal = this.pending();

    if (!(proposal && (!this.store.isReady() || Date.now() >= proposal.expiresAt))) {
      return;
    }

    this.receipts.get(proposal.id)!.status = 'expired';
    this.pending.set(null);
  }

  private request(
    path: '/pair' | '/next' | '/reply' | '/revoke',
    token: string,
    body: unknown,
    abortSignal?: AbortSignal,
  ) {
    const timeout = AbortSignal.timeout(3500);

    return fetch(runtimeUrl + path, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
    });
  }

  private readonly invalidate = effect(() => {
    const link = this.connection();

    if (link && !this.sameSession(link)) {
      this.disconnect(link);
    } else if (!this.store.isReady()) {
      this.expireProposal();
    }
  });
}
