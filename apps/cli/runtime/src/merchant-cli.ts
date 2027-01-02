import { parseArgs } from 'node:util';

import { merchantWritesEnabled, requireMerchantWrites } from '@nive/finance';
import { z } from 'zod';

import { financeFailure, financeInput, InvalidFinanceInput } from './finance-errors';
import { readMerchantCommand, writeMerchantCommand, type MerchantCommand } from './merchant-protocol';
import { reviewLinesInTerminal, reviewTerminal } from './terminal';
import { reportCliBatchNotice } from './vault-cli';
import type { OnNotice } from './vault-review';
import { callMerchant } from './merchant-client';
import { merchantCopy } from './merchant-copy';

export const merchantUsage = [
  'nive merchant list|show|review [--scope <Household ID>] [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--currency <code>]',
  'nive merchant show --id <merchant ID> [--show-identification]',
  ...(merchantWritesEnabled
    ? ['nive merchant add|edit|archive|restore|merge|link|unlink|apply --request-id <UUID> [--scope <Household ID>]']
    : []),
].join('\n');

const options = {
  scope: { type: 'string' },
  id: { type: 'string' },
  into: { type: 'string' },
  expense: { type: 'string' },
  'request-id': { type: 'string' },
  'show-identification': { type: 'boolean' },
  'include-archived': { type: 'boolean' },
  from: { type: 'string' },
  to: { type: 'string' },
  currency: { type: 'string' },
  offset: { type: 'string' },
  data: { type: 'string' },
} as const;

function jsonData(value?: string): unknown {
  if (!value || Buffer.byteLength(value) > 128_000) {
    throw new InvalidFinanceInput('data');
  }

  try {
    return JSON.parse(value);
  } catch {
    throw new InvalidFinanceInput('data');
  }
}

type Values = ReturnType<typeof parseArgs<{ options: typeof options }>>['values'];

function readSelection(action: 'show' | 'list' | 'review', values: Values) {
  const filters = {
    from: values.from,
    to: values.to,
    currency: values.currency,
    offset: values.offset === undefined ? undefined : Number(values.offset),
  };

  switch (action) {
    case 'show':
      return {
        ...filters,
        query: 'show',
        merchantId: values.id,
        includeIdentificationNumbers: values['show-identification'],
      };
    case 'review':
      return { ...filters, query: 'suggestions' };
    default:
      return { ...filters, query: 'list', includeArchived: values['include-archived'] };
  }
}

export function parseMerchantArgs(args: string[]): { scopeId?: string; command: MerchantCommand } {
  const [action = 'list', ...rest] = args;
  const read = action === 'list' || action === 'show' || action === 'review';

  if (!read) {
    requireMerchantWrites();
  }

  let values: Values;

  try {
    values = parseArgs({ args: rest, options }).values;
  } catch {
    throw new InvalidFinanceInput('arguments');
  }

  const scopeId = financeInput(z.uuid().optional(), values.scope);
  const command = read
    ? financeInput(readMerchantCommand, { kind: 'merchant-read', read: readSelection(action, values) })
    : parseWrite(action, values);

  return { scopeId, command };
}

function parseWrite(action: string, values: Values) {
  const merchantId = values.id;
  let change: unknown;

  switch (action) {
    case 'add':
      change = { kind: action, value: jsonData(values.data) };
      break;
    case 'edit':
      change = { kind: action, merchantId, changes: jsonData(values.data) };
      break;
    case 'archive':
    case 'restore':
      change = { kind: action, merchantId };
      break;
    case 'merge':
      change = { kind: action, merchantId, intoMerchantId: values.into };
      break;
    case 'link':
    case 'unlink':
      change = {
        kind: 'link',
        links: [{ expenseId: values.expense, merchantId: action === 'link' ? merchantId : null }],
      };
      break;
    case 'apply':
      change = { kind: 'link', links: jsonData(values.data) };
      break;
    default:
      throw new InvalidFinanceInput('command');
  }

  return financeInput(writeMerchantCommand, {
    kind: 'merchant-write',
    requestId: values['request-id'],
    change,
    ...(action === 'apply' && { requireApproval: true }),
  });
}

export async function runMerchantCommand(args: string[], directory: string, signal: AbortSignal, household = false) {
  try {
    const { scopeId, command } = parseMerchantArgs(args);
    const approve: OnNotice = (notice, lifetime) => {
      if (!('approvalDigest' in notice) || !notice.financeReview) {
        throw new Error('plan_changed');
      }

      return reviewLinesInTerminal(
        merchantCopy.approval,
        notice.approvalDigest,
        notice.financeReview,
        reviewTerminal(lifetime, process.stderr),
      );
    };
    const report = reportCliBatchNotice(true);
    const result = await callMerchant(directory, { scopeId, command, household }, signal, approve, report);

    process.stdout.write(`${JSON.stringify(result)}\n`);

    return 0;
  } catch (error) {
    const result = financeFailure(error);

    process.stderr.write(`${result.message}\n`);

    return 1;
  }
}
