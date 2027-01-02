import { createHash } from 'node:crypto';

import { canonicalFinanceInput, sha256 } from '@nive/finance';
import { scopeTuple, syncWriteMembers, VaultError, type DataEnvelope } from '@visomi-stack/shared-db';
import type { PendingWrite } from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import { changeChunkBytes, maxSavedChanges, type SavedChange } from './vault-change-file';
import { retainedCommand, type RetainedCommand } from './vault-change-protocol';
import { invoiceLinkDescription } from './invoice-link-protocol';
import type { RuntimeCustody } from './vault-custody';
import type { BatchNotice } from './vault-outbox';
import type { FileVaultStorage } from './vault-storage';

const headerSchema = z.strictObject({
  state: z.enum(['to_review', 'unknown', 'discarding']),
  count: z.int().positive(),
  operations: z.array(z.uuid()),
  invoiceParts: z.strictObject({ next: z.int().nonnegative(), total: z.int().positive() }).optional(),
  publish: z
    .strictObject({
      objectId: z.uuid(),
      nonce: z.string(),
      revision: z.int().positive(),
      generation: z.int().positive(),
    })
    .optional(),
});

type ChangeHeader = z.output<typeof headerSchema>;

const entryGuard = z.strictObject({
  collection: z.string(),
  id: z.uuid(),
  before: z.record(z.string(), z.unknown()),
  proposed: z.record(z.string(), z.unknown()).nullable(),
});
const payloadSchema = z.strictObject({
  command: retainedCommand,
  guards: z.array(entryGuard),
  description: z.string(),
  generatedIds: z.array(z.uuid()),
  invoiceTargets: z.record(z.uuid(), z.hash('sha256')).optional(),
});

export type ChangePayload = z.output<typeof payloadSchema>;
export type ChangeGuard = z.output<typeof entryGuard>;
export type ChangeIntent = { command: RetainedCommand; id?: string; generatedIds?: string[]; guards?: ChangeGuard[] };
type OpenChange = { row: SavedChange; header?: ChangeHeader };

export class VaultChanges {
  constructor(
    private readonly storage: FileVaultStorage,
    private readonly custody?: RuntimeCustody,
  ) {}

  async requireRoom() {
    const rows = await this.storage.changeFile.read();

    if (rows.length >= maxSavedChanges) {
      throw new Error('changes_full');
    }
  }

  async start(payload: ChangePayload, id: string = crypto.randomUUID()) {
    const rows = await this.rows();
    const existing = rows.find(({ row }) => row.id === id);

    if (existing) {
      if (existing.header?.state !== 'to_review') {
        throw new Error('change_unknown');
      }

      return id;
    }

    if (rows.length >= maxSavedChanges) {
      throw new Error('changes_full');
    }

    const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
    const parts: DataEnvelope[] = [];

    try {
      for (let offset = 0; offset < payloadBytes.length; offset += changeChunkBytes) {
        const part = await this.seal(id, parts.length, payloadBytes.subarray(offset, offset + changeChunkBytes));

        parts.push(part);
      }
    } finally {
      payloadBytes.fill(0);
    }

    const row = { id, parts, header: parts[0] };

    await this.saveHeader(row, {
      state: 'to_review',
      count: parts.length,
      operations: [],
      ...(payload.command.kind === 'link-invoices' && {
        invoiceParts: { next: 0, total: payload.command.parts.length },
      }),
    });

    await this.storage.changeFile.write([...rows.map(({ row: saved }) => saved), row]);

    return id;
  }

  async link(id: string, pending: PendingWrite, root?: string) {
    const rows = await this.rows();
    const entry = rows.find(({ row }) => row.id === id);
    const { row, header } = entry ?? {};

    if (!row || !header) {
      throw new Error('change_unavailable');
    }

    const envelope =
      root && syncWriteMembers(pending).find((member) => member.envelope.context.objectId === root)?.envelope;
    const publish = envelope
      ? {
          objectId: envelope.context.objectId,
          revision: envelope.context.revision,
          generation: envelope.context.key.generation,
          nonce: envelope.nonce,
        }
      : undefined;

    await this.saveHeader(row, {
      ...header,
      state: 'unknown',
      operations: [...header.operations, pending.operationId],
      publish,
    });

    await this.storage.changeFile.write(rows.map(({ row: saved }) => saved));
  }

  async tracks(operationId: string) {
    const rows = await this.rows().catch(() => undefined);

    return !rows || rows.some(({ header }) => !header || header.operations.at(-1) === operationId);
  }

  // The current snapshot already contains the proof. Persist the review decision before removing its outbox.
  async settle(operationId: string, outcome: 'saved' | 'unpublished' | 'unknown') {
    const rows = await this.rows().catch(() => undefined);
    const entry = rows?.find(({ header }) => header?.operations.at(-1) === operationId);

    if (entry?.header?.state !== 'unknown' || !rows || outcome === 'unknown') {
      return;
    }

    const { invoiceParts, publish } = entry.header;

    if (outcome === 'saved' && publish && invoiceParts && invoiceParts.next + 1 < invoiceParts.total) {
      await this.saveHeader(entry.row, {
        ...entry.header,
        state: 'to_review',
        publish: undefined,
        invoiceParts: { ...invoiceParts, next: invoiceParts.next + 1 },
      });

      await this.storage.changeFile.write(rows.map(({ row }) => row));
    } else if (outcome === 'saved' && publish) {
      await this.storage.changeFile.write(rows.filter((value) => value !== entry).map(({ row }) => row));
    } else {
      await this.saveHeader(entry.row, { ...entry.header, state: 'to_review', publish: undefined });

      await this.storage.changeFile.write(rows.map(({ row }) => row));
    }
  }

  async recover(id: string) {
    const rows = await this.rows().catch(() => []);
    const pending = await this.storage.pending(id);

    for (const { row, header } of rows) {
      const operationId = header?.operations.at(-1);

      if (header?.state === 'discarding') {
        await this.finishDiscard(row.id, operationId);

        continue;
      }

      if (!header || !operationId || header.state !== 'unknown' || pending?.operationId === operationId) {
        continue;
      }

      if (!header.publish) {
        // This attempt never prepared the index for publication.
        await this.settle(operationId, 'unpublished');

        continue;
      }

      const outcome = await this.publishedOutcome(id, header.publish);

      if (outcome) {
        await this.settle(operationId, outcome);
      }
    }
  }

  async list() {
    const rows = await this.rows();

    const changes = [];

    for (const { row, header } of rows) {
      if (header?.state === 'discarding') {
        continue;
      }

      const item = await this.listedChange(row, header);

      changes.push(item);
    }

    return { status: 'changes' as const, changes };
  }

  async describeNotices(notices: readonly BatchNotice[]) {
    if (!notices.length) {
      return notices;
    }

    const rows = await this.rows().catch(() => []);
    const generic = 'A change needs review. Unlock your vault to see it.';

    return Promise.all(
      notices.map(async (notice) => {
        const entry = rows.find(({ header }) => header?.operations.includes(notice.operationId));

        if (!entry) {
          return !this.custody && rows.length && notice.code === 'sync_batch_discarded'
            ? { ...notice, message: generic }
            : notice;
        }

        const description = await this.openPayload(entry.row)
          .then((payload) => this.description(payload, entry.header))
          .catch(() => undefined);
        const rejection = description ? `Not saved: ${description}. Another change was saved first.` : generic;
        const message =
          notice.code === 'sync_batch_discarded'
            ? rejection
            : `We don’t know whether this change was saved${description ? `: ${description}` : ''}. The available sync history may be incomplete.`;

        return { ...notice, message };
      }),
    );
  }

  async get(id: string) {
    const rows = await this.rows();
    const entry = rows.find(({ row }) => row.id === id);

    if (!entry) {
      throw new Error('change_missing');
    }

    if (!entry.header) {
      throw new Error('change_unavailable');
    }

    const payload = await this.openPayload(entry.row);

    return { header: entry.header, payload };
  }

  async discard(id: string) {
    const rows = await this.rows();
    const entry = rows.find(({ row }) => row.id === id);

    if (!entry) {
      return;
    }

    const { row, header } = entry;
    const operationId = header?.operations.at(-1);

    if (header && operationId && this.storage.pendingOperationId === operationId) {
      // Record approval before removing the write so a restart can finish the discard without retrying it.
      await this.saveHeader(row, { ...header, state: 'discarding' });

      await this.storage.changeFile.write(rows.map(({ row: retained }) => retained));
    }

    await this.finishDiscard(id, operationId);
  }

  description(payload: ChangePayload, header?: ChangeHeader) {
    return payload.command.kind === 'link-invoices'
      ? invoiceLinkDescription(payload.command, header?.invoiceParts?.next)
      : payload.description;
  }

  private async finishDiscard(id: string, operationId?: string) {
    if (operationId) {
      await this.storage.discardReviewedBatch(operationId);
    }

    const rows = await this.storage.changeFile.read();
    const retained = rows.filter((row) => row.id !== id);

    if (retained.length !== rows.length) {
      await this.storage.changeFile.write(retained);
    }
  }

  private async listedChange(row: SavedChange, header?: ChangeHeader) {
    const { id } = row;

    if (!this.custody) {
      const deviceId = this.storage.enrollment?.binding.deviceId;
      const scope = row.header.context.key.scope;
      const locked = deviceId && scope.kind === 'resource' && scope.resourceId === deviceId;

      return { id, state: locked ? ('locked' as const) : ('unavailable' as const) };
    }

    if (header && header.state !== 'discarding') {
      const payload = await this.openPayload(row).catch(() => undefined);

      if (payload) {
        return { id, state: header.state, description: this.description(payload, header) };
      }
    }

    return { id, state: 'unavailable' as const };
  }

  private async publishedOutcome(
    id: string,
    { objectId, nonce, revision, generation }: NonNullable<ChangeHeader['publish']>,
  ) {
    const unit = await this.storage.unit(id, objectId);
    const currentRevision = await this.storage.revision(id, objectId);

    if (unit?.context.revision === revision && unit.context.key.generation === generation && unit.nonce === nonce) {
      return 'saved';
    }

    if (currentRevision < revision || (currentRevision === revision && unit?.context.key.generation === generation)) {
      return 'unpublished';
    }

    return undefined;
  }

  private objectId(id: string, part: number) {
    const binding = this.custody?.binding;

    if (!binding) {
      throw new Error('locked');
    }

    const { ownerId, origin, deviceId, key } = binding;
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'nive.runtime.unsaved-change.v1',
          origin,
          ownerId,
          deviceId,
          key.product,
          scopeTuple(key.scope),
          id,
          part,
        ]),
      )
      .digest('hex');

    // UUIDv8 keeps these draft object identifiers separate from random IDs and the web's ledger draft ID.
    return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  }

  private async seal(id: string, index: number, bytes: Uint8Array) {
    const objectId = this.objectId(id, index);

    return this.custody!.device.encryptLocalDraft(objectId, bytes);
  }

  private async unseal(id: string, index: number, envelope: DataEnvelope) {
    const objectId = this.objectId(id, index);

    if (envelope.context.objectId !== objectId) {
      throw new Error('change_unavailable');
    }

    const device = this.custody!.device;

    try {
      const bytes = await device.decryptLocalDraft(objectId, envelope);

      return bytes;
    } catch (error) {
      // Failed authentication clears device custody. Restore it with the already-unlocked runtime wrapping secret.
      if (error instanceof VaultError && error.code === 'corrupt') {
        await device.unlock(false).catch(() => undefined);
      }

      throw error;
    }
  }

  private async saveHeader(row: SavedChange, header: ChangeHeader) {
    const bytes = new TextEncoder().encode(JSON.stringify(header));

    try {
      const envelope = await this.seal(row.id, -1, bytes);

      row.header = envelope;
    } finally {
      bytes.fill(0);
    }
  }

  private async openHeader(row: SavedChange) {
    const bytes = await this.unseal(row.id, -1, row.header);

    try {
      const header = headerSchema.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)));

      if (header.count !== row.parts.length) {
        throw new Error('change_unavailable');
      }

      return header;
    } finally {
      bytes.fill(0);
    }
  }

  private async openPayload({ id, parts }: SavedChange): Promise<ChangePayload> {
    const decoder = new TextDecoder('utf8', { fatal: true });
    const texts: string[] = [];

    try {
      for (const [index, part] of parts.entries()) {
        const bytes = await this.unseal(id, index, part);

        try {
          texts.push(decoder.decode(bytes, { stream: true }));
        } finally {
          bytes.fill(0);
        }
      }

      texts.push(decoder.decode());

      return payloadSchema.parse(JSON.parse(texts.join('')));
    } catch {
      throw new Error('change_unavailable');
    }
  }

  private async rows() {
    const rows = await this.storage.changeFile.read();
    const opened: OpenChange[] = [];

    for (const row of rows) {
      const header = await this.openHeader(row).catch(() => undefined);

      opened.push({ row, header });
    }

    return opened;
  }
}

export function changeApprovalDigest(action: string, id: string, review: string[]) {
  return sha256(canonicalFinanceInput({ action, id, review }));
}
