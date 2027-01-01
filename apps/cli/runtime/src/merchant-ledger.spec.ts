import type * as finance from '@nive/finance';
import { addAccount, changePersonalMerchants, emptyLedger, maxMerchantRequests, postMovement } from '@nive/finance';
import { changeHouseholdLedger, changeHouseholdMerchants, createHouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseMerchantArgs } from './merchant-cli';
import { runMerchantLedger } from './merchant-ledger';
import { merchantToolDefinitions } from './merchant-mcp';

const { enabled } = vi.hoisted(() => ({ enabled: { value: false } }));

vi.mock('@nive/finance', async (load) => {
  const actual = await load<typeof finance>();

  return {
    ...actual,
    requireMerchantWrites: () => {
      if (!enabled.value) {
        actual.requireMerchantWrites();
      }
    },
  };
});

const id = () => crypto.randomUUID();
const signal = new AbortController().signal;
const merchantId = id();
const expenseId = id();
const name = 'Synthetic merchant';
const number = 'ABC010101AB1';
const merchant = { name, identifications: [{ country: 'MX', type: 'RFC', number }] };
const accountId = id();
const participant = { id: id(), name: 'Synthetic participant' };
const personal = postMovement(
  changePersonalMerchants(
    addAccount(emptyLedger(), accountId, {
      name: 'Synthetic account',
      currency: 'MXN',
      openingMinor: '0',
    }),
    { kind: 'add', value: merchant },
    merchantId,
  ),
  expenseId,
  { kind: 'expense', accountId, date: '2026-01-01', amountMinor: '55', note: name, merchantId },
);
const household = changeHouseholdLedger(
  changeHouseholdMerchants(createHouseholdLedger('MXN', participant), { kind: 'add', value: merchant }, merchantId),
  {
    kind: 'add-expense',
    value: {
      id: expenseId,
      amountMinor: '55',
      date: '2026-01-01',
      description: name,
      payerId: participant.id,
      merchantId,
    },
  },
);

it.each([personal, household])('shares redacted read behavior across spaces', async (ledger) => {
  const save = vi.fn<(updated: typeof personal | typeof household) => Promise<void>>();
  const list = await runMerchantLedger(
    { kind: 'merchant-read', read: { query: 'list' } },
    { ledger, revision: 1, save },
    signal,
  );

  expect(list).toMatchObject({
    status: 'merchants',
    merchants: [
      {
        name,
        totals: [{ amountMinor: '55', currency: 'MXN' }],
        identifications: [{ country: 'MX', type: 'RFC' }],
      },
    ],
  });
  expect(JSON.stringify(list)).not.toContain(number);
  const show = { query: 'show', merchantId } as const;
  const ordinary = await runMerchantLedger(
    { kind: 'merchant-read', read: show },
    { ledger, revision: 1, save },
    signal,
  );

  expect(JSON.stringify(ordinary)).not.toContain(number);
  const explicit = await runMerchantLedger(
    {
      kind: 'merchant-read',
      read: { ...show, includeIdentificationNumbers: true },
    },
    { ledger, revision: 1, save },
    signal,
  );

  expect(explicit).toMatchObject({ merchant: { identifications: [{ number }] } });
  expect(explicit).toMatchObject({ expenses: [{ id: expenseId, amountMinor: '55' }] });
  expect(save).not.toHaveBeenCalled();
});

it('keeps the runtime and command-line writers closed for the reader release', async () => {
  expect(merchantToolDefinitions.map((tool) => tool.name)).toEqual([
    'nive_list_merchants',
    'nive_get_merchant',
    'nive_review_merchant_matches',
  ]);
  expect(parseMerchantArgs(['show', '--id', merchantId, '--show-identification']).command).toMatchObject({
    kind: 'merchant-read',
    read: { merchantId, includeIdentificationNumbers: true },
  });
  expect(() => parseMerchantArgs(['archive', '--id', merchantId])).toThrow('merchant_write_unavailable');
  const save = vi.fn<(updated: typeof personal | typeof household) => Promise<void>>();

  await expect(
    runMerchantLedger(
      {
        kind: 'merchant-write',
        requestId: id(),
        change: { kind: 'archive', merchantId },
      },
      { ledger: personal, revision: 1, save },
      signal,
    ),
  ).rejects.toThrow('merchant_write_unavailable');

  expect(save).not.toHaveBeenCalled();
});

it.each([personal, household])(
  'checks approval, revision-bound review and idempotency before persisting',
  async (ledger) => {
    enabled.value = true;

    try {
      const command = { kind: 'merchant-write', requestId: id(), change: { kind: 'archive', merchantId } } as const;
      const save = vi.fn<(updated: typeof personal | typeof household) => Promise<void>>();
      const deny = vi.fn(async () => undefined);

      const declined = await runMerchantLedger(command, { ledger, revision: 1, save }, signal, deny);

      expect(declined).toEqual({ status: 'merchant_declined' });
      expect(save).not.toHaveBeenCalled();

      const approve = vi.fn(async (digest: string) => digest);
      const applied = await runMerchantLedger(command, { ledger, revision: 1, save }, signal, approve);

      expect(applied).toEqual({ status: 'merchant_saved', merchantId });
      expect(approve).toHaveBeenCalledWith(
        expect.stringMatching(/^[a-f0-9]{64}$/),
        signal,
        undefined,
        expect.any(Array),
      );
      expect(JSON.stringify(approve.mock.calls)).not.toContain(number);
      expect(save).toHaveBeenCalledTimes(1);
      const saved = save.mock.calls[0][0];

      const replay = await runMerchantLedger(command, { ledger: saved, revision: 2, save }, signal, approve);

      expect(replay).toMatchObject({
        status: 'merchant_already_applied',
      });

      await expect(
        runMerchantLedger(
          { ...command, change: { kind: 'restore', merchantId } },
          { ledger: saved, revision: 2, save },
          signal,
        ),
      ).rejects.toThrow('merchant_conflict');

      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      enabled.value = false;
    }
  },
);

it.each([personal, household])('keeps accepting changes after the retry history is full', async (ledger) => {
  enabled.value = true;

  try {
    const merchantRequests = Array.from({ length: maxMerchantRequests }, () => ({
      requestId: id(),
      digest: 'a'.repeat(64),
    }));
    const requestId = id();
    const save = vi.fn<(updated: typeof personal | typeof household) => Promise<void>>();

    const applied = await runMerchantLedger(
      { kind: 'merchant-write', requestId, change: { kind: 'edit', merchantId, changes: { name: 'Renamed' } } },
      { ledger: { ...ledger, merchantRequests }, revision: 1, save },
      signal,
    );

    expect(applied).toEqual({ status: 'merchant_saved', merchantId });
    const saved = save.mock.calls[0][0].merchantRequests;

    expect(saved).toHaveLength(maxMerchantRequests);
    expect(saved?.at(-1)?.requestId).toBe(requestId);
    expect(saved?.at(0)).toEqual(merchantRequests[1]);
  } finally {
    enabled.value = false;
  }
});
