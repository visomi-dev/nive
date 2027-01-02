import {
  addAccount,
  changePersonalMerchants,
  emptyLedger,
  maxMerchantLinks,
  maxMerchantRequests,
  postMovement,
} from '@nive/finance';
import { changeHouseholdLedger, changeHouseholdMerchants, createHouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseMerchantArgs } from './merchant-cli';
import { runMerchantLedger } from './merchant-ledger';
import { runMerchantTool } from './merchant-mcp';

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

it('reads identification details only when explicitly requested by the CLI', () => {
  expect(parseMerchantArgs(['show', '--id', merchantId, '--show-identification']).command).toMatchObject({
    kind: 'merchant-read',
    read: { merchantId, includeIdentificationNumbers: true },
  });
});

it('rejects an oversized link batch before preparing a command', async () => {
  const links = Array.from({ length: maxMerchantLinks + 1 }, () => ({ expenseId: id(), merchantId }));
  const parse = () => parseMerchantArgs(['apply', '--request-id', id(), '--data', JSON.stringify(links)]);
  const client = { getClientCapabilities: vi.fn(), elicitInput: vi.fn() };

  expect(parse).toThrow('merchant_link_limit');

  await expect(
    runMerchantTool({ name: 'nive_apply_merchant_matches', arguments: { requestId: id(), links } }, client, '', {
      requestId: id(),
      signal,
    }),
  ).resolves.toEqual({ error: 'merchant_link_limit', message: 'Choose up to 100 expenses at a time.' });

  links.pop();
  expect(parse().command).toMatchObject({ kind: 'merchant-write', change: { kind: 'link', links } });
});

it.each([personal, household])(
  'checks approval, revision-bound review and idempotency before persisting',
  async (ledger) => {
    const command = { kind: 'merchant-write', requestId: id(), change: { kind: 'archive', merchantId } } as const;
    const save = vi.fn<(updated: typeof personal | typeof household) => Promise<void>>();
    const deny = vi.fn(async () => undefined);

    const declined = await runMerchantLedger(command, { ledger, revision: 1, save }, signal, deny);

    expect(declined).toEqual({ status: 'merchant_declined' });
    expect(save).not.toHaveBeenCalled();

    const approve = vi.fn(async (digest: string) => digest);
    const applied = await runMerchantLedger(command, { ledger, revision: 1, save }, signal, approve);

    expect(applied).toEqual({ status: 'merchant_saved', merchantId });
    expect(approve).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/), signal, undefined, expect.any(Array));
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
  },
);

it.each([personal, household])('keeps accepting changes after the retry history is full', async (ledger) => {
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
});
