import { readFileSync } from 'node:fs';

import type { SyncEvent, SyncHead, SyncPage } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import type { PendingWrite, ReplicaPin } from '../src/lib/sync/replica';

import { browser, prepare, type FixtureWindow } from './support/browser';

type Exchange<Body> = { status: 200; body: Body } | { status: 400; body: { error: string } };
type Step = {
  enqueue?: string;
  push?: string;
  lostReceipt?: boolean;
  pulls?: string[];
  complete?: boolean;
  expected: { error: string | null; pin: string; unit: string | null; pending: string | null };
};

const { transcripts, ...fixture } = JSON.parse(
  readFileSync(new URL('../../../../shared/db/fixtures/sync-v2.json', import.meta.url), 'utf8'),
) as {
  dataKeys: Record<string, string>;
  events: Record<string, SyncEvent>;
  pins: Record<string, ReplicaPin>;
  requests: Record<string, { head: SyncHead }>;
  pulls: Record<string, { request: string; response: Exchange<Omit<SyncPage, 'events'> & { events: string[] }> }>;
  pushes: Record<string, { request: PendingWrite & { protocols: number[] }; response: Exchange<unknown> }>;
  transcripts: { id: string; steps: Step[] }[];
};

it.each(transcripts)('replays the public sync transcript $id', async ({ id, steps }) => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const observed = await page.evaluate(
      async ({ id: stream, steps: script, fixture: wire }) => {
        const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
        const { key, target, objectId } = wire.events['first'].envelope.context;
        const store = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
        const cipher = new api.WebCryptoCipher(crypto);
        const keys = new Map<number, CryptoKey>();

        for (const [generation, hex] of Object.entries(wire.dataKeys)) {
          const raw = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

          try {
            const dataKey = await cipher.importDataKey(raw);

            keys.set(Number(generation), dataKey);
          } finally {
            raw.fill(0);
          }
        }

        try {
          const states = [];

          for (const step of script) {
            let pulls = 0;
            let pushed = false;

            const replica = new api.SyncReplica(stream, key, target, {
              store,
              digest: api.webCryptoDigest(crypto),
              authenticate: async (envelope) => {
                const dataKey = keys.get(envelope.context.key.generation);

                if (!dataKey) {
                  throw new Error('missing fixture generation key');
                }

                const clear = await cipher.open(dataKey, envelope.context, envelope);

                clear.fill(0);
              },
              transport: {
                async pull(head) {
                  const pull = wire.pulls[step.pulls?.[pulls] ?? ''];

                  pulls++;
                  const request = wire.requests[pull.request];

                  if (head.cursor !== request.head.cursor || head.checkpoint !== request.head.checkpoint) {
                    throw new Error('unexpected transcript pull head');
                  }

                  if (pull.response.status !== 200) {
                    throw new Error(pull.response.body.error);
                  }

                  return {
                    ...pull.response.body,
                    events: pull.response.body.events.map((name) => wire.events[name]),
                  };
                },
                async push(value) {
                  const exchange = wire.pushes[step.push ?? ''];
                  const { protocols, ...request } = exchange.request;

                  if (
                    pushed ||
                    protocols.length !== 1 ||
                    protocols[0] !== value.protocol ||
                    JSON.stringify(value) !== JSON.stringify(contracts.syncBatchSchema.parse(request))
                  ) {
                    throw new Error('unexpected transcript push');
                  }

                  pushed = true;

                  if (step.lostReceipt) {
                    throw new Error('receipt-lost');
                  }

                  return contracts.syncPushReceiptSchema.parse(exchange.response.body);
                },
              },
            });

            if (step.enqueue) {
              const { protocols: _offer, ...write } = wire.pushes[step.enqueue].request;

              await replica.enqueue(write);
            }

            const operation = step.push ? replica.flush(step.complete) : replica.pull(step.complete);
            const error = await operation.then(
              () => null,
              (cause: unknown) => {
                if (cause instanceof contracts.CryptoContractError || cause instanceof contracts.VaultError) {
                  return cause.code;
                }

                if (cause instanceof Error) {
                  return cause.message;
                }

                throw cause;
              },
            );

            const pin = await store.pin(stream);
            const unit = await store.unit(stream, objectId);
            const pending = await store.pending(stream);

            states.push({ error, pulls, pushed, pin, unit: unit ?? null, pending: pending ?? null });
          }

          return states;
        } finally {
          store.close();
        }
      },
      { id, steps, fixture },
    );

    expect(observed).toEqual(
      steps.map(({ expected, pulls, push }) => {
        const request = expected.pending ? fixture.pushes[expected.pending].request : undefined;
        const { protocols: _offer, ...pending } = request ?? {};

        return {
          error: expected.error,
          pulls: pulls?.length ?? 0,
          pushed: Boolean(push),
          pin: fixture.pins[expected.pin],
          unit: expected.unit ? fixture.events[expected.unit].envelope : null,
          pending: request ? pending : null,
        };
      }),
    );
  } finally {
    await page.close();
  }
});
