import type { FixtureHost, ProtocolBrowser } from './browser-server';

export function stageBrowserWrite(member: ProtocolBrowser, objectId: string, text?: string) {
  return member.page.evaluate(
    async ({ objectId: targetObjectId, text: content }) => {
      const {
        client,
        modules: { api, contracts },
      } = globalThis as FixtureHost;
      const replica = client.replica!;
      const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);
      const pin = await client.storage.pin(id);
      const unit = await client.storage.unit(id, targetObjectId);
      const pending = await client.storage.pending(id);

      if (pending && pending.writes.length > 1) {
        throw new Error('Expected a one-object outbox');
      }

      if (
        content === undefined ? pending?.writes[0]?.envelope.context.objectId !== targetObjectId : pending !== undefined
      ) {
        throw new Error('synthetic_pending_write_mismatch');
      }

      let clear: Uint8Array;

      if (pending) {
        const decrypted = await client.vault.decrypt(pending.writes[0].envelope.context, pending.writes[0].envelope);

        clear = decrypted;
      } else {
        clear = new TextEncoder().encode(content);
      }

      const revision = (unit?.context.revision ?? 0) + 1;
      const head = { cursor: pin.cursor, checkpoint: pin.checkpoint };

      try {
        const envelope = await client.vault.encrypt(
          {
            key: client.binding.key,
            target: client.binding.key.scope,
            objectId: targetObjectId,
            schemaVersion: 1,
            revision,
            kind: 'record',
            previousCheckpoint: pin.checkpoint,
          },
          clear,
        );
        const operationId = contracts.createOperationId(crypto);
        const body = {
          protocol: 2 as const,
          operationId,
          writes: [{ expectedRevision: revision - 1, envelope }],
          head,
        };
        const bodyHash = await api.webCryptoDigest(crypto)(JSON.stringify(contracts.syncBatchBody(body)));
        const authorization = await client.custody.sign({
          key: client.binding.key,
          target: envelope.context.target,
          deviceId: client.binding.deviceId,
          operationId,
          epoch: pin.epoch,
          action: 'sync',
          bodyHash,
        });
        const value = contracts.syncBatchSchema.parse({ ...body, authorization });

        if (pending) {
          await replica.resolve(pending.operationId, value);
        } else {
          await replica.enqueue(value);
        }

        return value;
      } finally {
        clear.fill(0);
      }
    },
    { objectId, text },
  );
}
