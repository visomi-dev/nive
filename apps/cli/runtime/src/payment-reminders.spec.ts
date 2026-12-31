import { addAccount, emptyLedger } from '@nive/finance';
import {
  runtimePaymentBody,
  runtimePaymentRequestSchema,
  runtimePaymentVersion,
  type MembershipHead,
  type RuntimePaymentCommand,
} from '@visomi-stack/shared-db';
import { encodeBytes } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';

import { InvalidFinanceInput } from './finance-errors';
import { formatPaymentReminderResult, parsePaymentReminderArgs } from './payment-reminder-cli';
import { callPaymentReminder, type CallPaymentReminder } from './payment-reminder-client';
import { paymentReminderTools, runPaymentReminderTool } from './payment-reminder-mcp';
import type { PaymentReminderReply } from './payment-reminder-protocol';
import type { RuntimeCustody } from './vault-custody';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { requestPaymentReminder, runPaymentReminder } from './vault-payment-reminders';
import { decodeVaultReply, reportsPersonalRevocation, vaultCommand } from './vault-protocol';

const accountId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const account = {
  name: 'Synthetic debt',
  currency: 'MXN',
  openingMinor: '-500',
  profile: { kind: 'debt', subtype: 'fixed_loan', annualRateBps: 0, fixedPaymentMinor: '100', paymentDay: 31 },
} as const;
const ledger = addAccount(emptyLedger(), accountId, account);
const signal = new AbortController().signal;
const defaults = { version: runtimePaymentVersion, enabled: true, hasNotifications: false, reminders: [] };
const localReply = {
  status: 'payment-reminders',
  action: 'list',
  enabled: true,
  hasNotifications: false,
  reminders: [],
  warnings: [],
} satisfies PaymentReminderReply;

it('parses CLI flags, validates the socket command and formats the reply', () => {
  const parsed = parsePaymentReminderArgs([
    'save',
    '--account',
    accountId,
    '--day',
    '2099-01-31',
    '--time',
    '09:30',
    '--time-zone',
    'America/Mexico_City',
    '--repeat',
    'once',
    '--json',
  ]);

  expect(parsed).toEqual({
    json: true,
    input: {
      kind: 'payment-reminders',
      command: {
        action: 'save',
        accountId,
        day: '2099-01-31',
        time: '09:30',
        timeZone: 'America/Mexico_City',
        repeat: 'once',
      },
    },
  });
  expect(vaultCommand.parse(parsed.input)).toEqual(parsed.input);
  expect(reportsPersonalRevocation(parsed.input.kind)).toBe(true);
  expect(parsePaymentReminderArgs([]).input.command).toEqual({ action: 'list' });
  expect(() => parsePaymentReminderArgs(['save', '--account', accountId.toUpperCase().replace('1', 'A')])).toThrow(
    InvalidFinanceInput,
  );
  expect(() => parsePaymentReminderArgs(['save', '--account', accountId, '--time-zone', '+06:00'])).toThrow(
    InvalidFinanceInput,
  );
  expect(() => parsePaymentReminderArgs(['paid', '--account', accountId, '--time', '12:00'])).toThrow(
    InvalidFinanceInput,
  );
  expect(decodeVaultReply(localReply)).toEqual(localReply);
  expect(formatPaymentReminderResult(localReply)).toBe('No payment reminders saved.');
});

it('resolves names locally, warns when delivery is off and supports removing a stale reference', async () => {
  const reminder = {
    localDate: '2099-01-31',
    localTime: '09:00',
    timeZone: 'UTC',
    repeat: 'monthly',
    originalDay: 31,
    nextSendAt: null,
    awaitingReview: true,
  } as const;
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      ...defaults,
      enabled: false,
      reminders: [
        { ...reminder, reference: accountId },
        { ...reminder, reference: otherId },
      ],
    })
    .mockResolvedValueOnce({ ...defaults, enabled: false });
  const result = await runPaymentReminder({ action: 'list' }, ledger, request);

  expect(result.reminders).toEqual([
    { ...reminder, accountId, accountName: account.name },
    { ...reminder, accountId: otherId, accountName: null },
  ]);
  expect(formatPaymentReminderResult(result)).toContain('Payment reminders are turned off on the server.');
  expect(formatPaymentReminderResult(result)).toContain('No device on your account can receive reminders.');
  expect(formatPaymentReminderResult(result)).toContain('Synthetic debt');

  await expect(runPaymentReminder({ action: 'remove', accountId: otherId }, ledger, request)).resolves.toMatchObject({
    message: 'Reminder removed.',
  });

  expect(request.mock.calls).toEqual([[{ action: 'list' }], [{ action: 'remove', reference: otherId }]]);
});

it('suggests the date from the payment day in the chosen zone and reuses current settings when replacing', async () => {
  const request = vi.fn().mockResolvedValue(defaults);
  const now = new Date('2099-02-27T12:30:00Z');

  await runPaymentReminder({ action: 'save', accountId, timeZone: 'America/Mexico_City' }, ledger, request, now);

  expect(request).toHaveBeenLastCalledWith({
    action: 'save',
    reference: accountId,
    schedule: { localDate: '2099-02-27', localTime: '09:00', timeZone: 'America/Mexico_City', repeat: 'monthly' },
  });

  const current = {
    reference: accountId,
    localDate: '2099-03-02',
    localTime: '07:15',
    repeat: 'none',
    timeZone: 'UTC',
    nextSendAt: '2099-03-02T07:15:00.000Z',
  };

  request.mockResolvedValueOnce({ ...defaults, reminders: [current] });

  await runPaymentReminder({ action: 'save', accountId }, ledger, request, now);

  expect(request).toHaveBeenLastCalledWith({
    action: 'save',
    reference: accountId,
    schedule: {
      localDate: current.localDate,
      localTime: current.localTime,
      repeat: current.repeat,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
});

it('rejects ineligible local accounts and confirms paid without adding a movement', async () => {
  const request = vi.fn().mockResolvedValue({ ...defaults, reviewed: true });
  const archived = { ...ledger, accounts: [{ ...ledger.accounts[0], archived: true }] };

  await expect(runPaymentReminder({ action: 'save', accountId }, archived, request)).rejects.toThrow(
    'payment_reminder_ineligible',
  );

  await expect(runPaymentReminder({ action: 'tomorrow', accountId: otherId }, ledger, request)).rejects.toThrow(
    'payment_reminder_ineligible',
  );

  expect(request).not.toHaveBeenCalled();

  const paid = await runPaymentReminder({ action: 'paid', accountId }, ledger, request);

  expect(formatPaymentReminderResult(paid)).toContain('No movement was recorded.');
  expect(request).toHaveBeenCalledExactlyOnceWith({ action: 'paid', reference: accountId });
  expect(ledger.movements).toEqual([]);
});

it('dispatches all reminder tools and asks for MCP approval after imported text', async () => {
  const elicitInput = vi.fn<Parameters<typeof runPaymentReminderTool>[2]['client']['elicitInput']>();
  const client = { getClientCapabilities: () => ({ elicitation: { form: {} } }), elicitInput };
  const request = { requestId: 1, signal };
  const invoke = vi.fn<CallPaymentReminder>();
  const context = { client, directory: '/synthetic', request, invoke };
  const actions = ['list', 'save', 'remove', 'paid', 'tomorrow'] as const;

  for (const [index, action] of actions.entries()) {
    const name = paymentReminderTools[index].name as Parameters<typeof runPaymentReminderTool>[0];
    const args = action === 'list' ? {} : { accountId };

    invoke.mockResolvedValueOnce({ ...localReply, action });

    await expect(runPaymentReminderTool(name, args, context)).resolves.toMatchObject({
      action,
    });

    expect(invoke).toHaveBeenLastCalledWith(
      '/synthetic',
      { kind: 'payment-reminders', command: { action, ...args } },
      signal,
    );
  }

  expect(elicitInput).not.toHaveBeenCalled();
  invoke.mockClear();
  elicitInput.mockResolvedValueOnce({ action: 'decline' });

  await expect(
    runPaymentReminderTool(
      'nive_remove_payment_reminder',
      { accountId },
      {
        ...context,
        request: { ...request, requiresApproval: true },
      },
    ),
  ).resolves.toEqual({ status: 'decline' });

  expect(invoke).not.toHaveBeenCalled();
  expect(elicitInput).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining(accountId) }),
    expect.anything(),
  );
});

it('binds the signed request to the session, operation and schedule, and detects an older server or local agent', async () => {
  const epoch = 2;
  const scope = { kind: 'resource', tenantId: accountId, groupId: null, resourceId: otherId } as const;
  const key = { product: 'nive', domain: 'private-resources', generation: 3, scope };
  const head = { key, pin: { epoch } } as MembershipHead;
  const sign = vi.fn(async (payload: object) => ({ ...payload, signature: encodeBytes(new Uint8Array(64)) }));
  const custody = { binding: { key, deviceId: accountId }, device: { sign } } as unknown as RuntimeCustody;
  const request = vi.fn().mockResolvedValue(defaults);
  const api = { request, csrf: 'synthetic-csrf' } as unknown as VaultHttp;
  const manage = requestPaymentReminder(api, custody, head, signal);
  const command: RuntimePaymentCommand = {
    action: 'save',
    reference: accountId,
    schedule: { localDate: '2099-01-01', localTime: '10:00', timeZone: 'UTC', repeat: 'none' },
  };

  await expect(manage(command)).resolves.toEqual(defaults);

  const [path, requestSignal, body] = request.mock.calls[0];

  expect(path).toBe(`/tenants/${accountId}/scopes/${otherId}/domains/private-resources/payment-reminders`);
  expect(requestSignal).toBe(signal);
  const { authorization } = runtimePaymentRequestSchema.parse(body);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(runtimePaymentBody(1, command, api.csrf))),
  );

  expect(authorization).toMatchObject({ epoch, key, target: scope, bodyHash: encodeBytes(new Uint8Array(digest)) });
  expect(runtimePaymentRequestSchema.safeParse({ ...body, version: 2 }).success).toBe(false);
  request.mockRejectedValueOnce(new VaultHttpError(404));

  await expect(manage({ action: 'list' })).rejects.toThrow('payment_reminders_server_upgrade');

  request.mockRejectedValueOnce(new VaultHttpError(404, 'payment_reminder_missing'));

  await expect(manage({ action: 'paid', reference: accountId })).rejects.toThrow('payment_reminder_missing');

  const invoke = vi.fn<CallPaymentReminder>().mockRejectedValue(new InvalidFinanceInput('kind'));

  await expect(
    callPaymentReminder(invoke, '/synthetic', { kind: 'payment-reminders', command: { action: 'list' } }, signal),
  ).rejects.toThrow('payment_reminders_agent_upgrade');
});
