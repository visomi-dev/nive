import { exampleWorkspaceTargetSchema, type SyncHead } from '@visomi-stack/shared-db';
import { expect } from 'vitest';

import { fixture } from './persistence';
import { boot, identity, membershipHead, push, pushHead, signedState, vaultBase } from './vault';

export function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}

export async function historyScope() {
  const { owner } = await fixture();
  const response = await owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(response.body);
  const path = vaultBase(target);
  const signer = identity();
  const first = await boot({ owner, target }, signer);
  const initial = push(signer, first);
  const publish = async (batch: ReturnType<typeof push>) => {
    const saved = await owner.call(`${path}/sync/push`, 'POST', batch);

    expect(saved.status).toBe(200);

    return pushHead(saved.body);
  };
  const initialHead = await publish(initial);
  const revised = push(signer, first, {
    head: initialHead,
    revision: 2,
    id: initial.writes[0].envelope.context.objectId,
  });
  const head = await publish(revised);
  const checkpoint = async (position: SyncHead = head, batch = revised) => {
    const membership = await membershipHead(owner, target);
    const certificate = await signedState(signer, membership, position, [batch.writes[0].envelope]);

    await expect(owner.call(`${path}/sync/checkpoint`, 'POST', certificate)).resolves.toMatchObject({ status: 200 });
  };

  return { owner, target, path, signer, first, head, initialHead, initial, revised, checkpoint, publish };
}
