import { parseLedger } from '@nive/finance';
import { VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import type { DeviceCustody, PendingWrite, SyncReplica } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';
import { z } from 'zod';

import { personalLedgerObjectId } from './vault-contracts';

const draftSchema = z.strictObject({
  id: z.uuid(),
  scope: z.string(),
  baseRevision: z.number().int().nonnegative(),
  text: z.string(),
});

type Draft = Omit<z.infer<typeof draftSchema>, 'scope'> & { envelope: DataEnvelope };

export class PersonalVaultDraft {
  readonly key: string;

  constructor(
    private readonly storage: Pick<IndexedDbReplicaStorage, 'localDraft' | 'saveLocalDraft' | 'enqueue'>,
    private readonly device: Pick<DeviceCustody, 'encryptLocalDraft' | 'decryptLocalDraft'>,
    private readonly replicaId: string,
    binding: WrappingContext,
    private readonly lifetime: { crypto: Crypto; current: () => void },
  ) {
    this.key = JSON.stringify([replicaId, binding.deviceId, personalLedgerObjectId]);
  }

  async read(): Promise<Draft | undefined> {
    const envelope = await this.storage.localDraft(this.key);

    this.lifetime.current();

    if (!envelope) {
      return;
    }

    const bytes = await this.device.decryptLocalDraft(personalLedgerObjectId, envelope);

    try {
      this.lifetime.current();

      const { scope, ...draft } = draftSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      );

      if (scope !== this.key) {
        throw new VaultError('corrupt');
      }

      return { ...draft, envelope };
    } catch (error) {
      if (error instanceof VaultError) {
        throw error;
      }

      throw new VaultError('corrupt');
    } finally {
      bytes.fill(0);
    }
  }

  async save(text: string, revision: number, previous?: Draft, authorize = this.lifetime.current): Promise<Draft> {
    const draft = { text, id: this.lifetime.crypto.randomUUID(), baseRevision: previous?.baseRevision ?? revision };
    const bytes = new TextEncoder().encode(JSON.stringify({ ...draft, scope: this.key }));

    try {
      const envelope = await this.device.encryptLocalDraft(personalLedgerObjectId, bytes);

      await this.storage.saveLocalDraft(this.key, previous?.envelope, envelope, authorize, this.replicaId);

      return { ...draft, envelope };
    } finally {
      bytes.fill(0);
    }
  }

  async promote(
    draft: Draft,
    replica: Pick<SyncReplica, 'requireWriter'>,
    prepare: (draft: Draft) => Promise<PendingWrite>,
  ): Promise<void> {
    const pin = await replica.requireWriter();
    const text = JSON.stringify(parseLedger(JSON.parse(draft.text)));
    const write = await prepare({ ...draft, text });

    await this.storage.enqueue(this.replicaId, write, pin, {
      current: this.lifetime.current,
      localDraft: { key: this.key, envelope: draft.envelope },
    });
  }

  async discard(draft: Draft): Promise<void> {
    await this.storage.saveLocalDraft(this.key, draft.envelope, undefined, this.lifetime.current, this.replicaId);
  }
}
