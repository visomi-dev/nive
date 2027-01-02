import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { reviewMcpChanges, reviewMcpImport } from './bootstrap-mcp';
import { batch, importFixture } from './finance-import.fixture';
import { financeReply } from './finance-protocol';
import { householdReply } from './household-protocol';
import { McpSession } from './mcp-session';
import { vaultStatusReply } from './vault-protocol';

const signal = new AbortController().signal;
const safePatterns = new Set([
  /^(0|-?[1-9][0-9]{0,17})$/.source,
  /^[1-9][0-9]{0,17}$/.source,
  /^(0|-?[1-9][0-9]{0,22})$/.source,
  /^(0|[1-9][0-9]{0,22})$/.source,
  /^(0|-?[1-9][0-9]*)$/.source,
  /^(0|[1-9][0-9]*)$/.source,
  /^[0-9]{4}-(0[1-9]|1[0-2])$/.source,
  /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/.source,
  /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.source,
  /^[0-9a-fA-F]{64}$/.source,
  /^[a-z][a-z0-9_]{0,63}$/.source,
  /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,3})?$/.source,
]);

// These strings come from constrained values or runtime formatting.
const safePaths = new Set([
  '/data/accounts/0/balanceMinor',
  // The server formats the stored expiry with toISOString and the runtime validates it with z.iso.datetime().
  '/data/invites/0/expiresAt',
  // The runtime builds the URL from a validated origin, a fixed localized route, UUIDs and a base64url secret.
  '/data/link',
  // Invitation results pick fixed runtime copy without interpolating account, ledger or request text.
  '/data/message',
  '/data/totals/contributedMinor',
  '/data/totals/members/0/contributedMinor',
  '/data/totals/members/0/paidMinor',
  '/data/totals/spentMinor',
  '/status',
  '/spaceWarning',
  '/summary',
]);

type JsonSchema = z.core.JSONSchema.JSONSchema;

function canContainText(schema: JsonSchema, path: string[]) {
  if (schema.$ref || schema.$dynamicRef || schema.patternProperties || schema.additionalProperties === true) {
    throw new Error(`Classify strings in the open schema at /${path.join('/')}`);
  }

  return (
    schema.type === 'string' &&
    !schema.enum &&
    schema.const === undefined &&
    schema.format !== 'uuid' &&
    schema.format !== 'date' &&
    !safePatterns.has(schema.pattern ?? '')
  );
}

function stringPaths(schema: JsonSchema, path: string[] = [], status?: unknown): { path: string[]; status: unknown }[] {
  if (canContainText(schema, path)) {
    return [{ path, status }];
  }

  const statusSchema = schema.properties?.['status'];
  const replyStatus = !path.length && typeof statusSchema === 'object' ? statusSchema.const : status;
  const properties = Object.entries(schema.properties ?? {}).flatMap(([key, child]) =>
    typeof child === 'object' ? stringPaths(child, [...path, key], replyStatus) : [],
  );
  const items = [schema.items, schema.additionalProperties, ...(schema.prefixItems ?? [])]
    .flat()
    .flatMap((child) => (typeof child === 'object' ? stringPaths(child, [...path, '0'], replyStatus) : []));
  const branches = [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])];

  return [...properties, ...items, ...branches.flatMap((branch) => stringPaths(branch, path, replyStatus))];
}

it('classifies every free-text-capable string in the vault reply schemas used by MCP', async () => {
  const paths = [financeReply, householdReply, vaultStatusReply].flatMap((schema) =>
    stringPaths(z.toJSONSchema(schema)),
  );
  const unclassified = new Set<string>();

  for (const { path, status } of paths) {
    const pointer = `/${path.join('/')}`;

    if (safePaths.has(pointer)) {
      continue;
    }

    const probe = path.reduceRight<object | string>((value, key) => ({ [key]: value }), 'Synthetic text') as object;
    const result = await new McpSession().run(signal, async () => ({
      ...(status !== undefined && { status }),
      ...probe,
    }));

    if (!result.untrusted?.paths.includes(pointer)) {
      unclassified.add(pointer);
    }
  }

  expect([...unclassified].sort()).toEqual([]);
});

it('marks goal names in estimates, returned plans and budget lines', async () => {
  const session = new McpSession();
  const allocations = [{ goalName: 'Synthetic goal' }];

  await expect(
    session.run(signal, async () => ({
      data: {
        estimate: { allocations },
        plan: { operations: [{ proposal: { estimate: { allocations } } }] },
        goalContributions: allocations,
      },
    })),
  ).resolves.toMatchObject({
    untrusted: {
      paths: [
        '/data/estimate/allocations/0/goalName',
        '/data/plan/operations/0/proposal/estimate/allocations/0/goalName',
        '/data/goalContributions/0/goalName',
      ],
    },
  });

  await expect(session.run(signal, async (requiresApproval) => ({ requiresApproval }))).resolves.toEqual({
    requiresApproval: true,
  });
});

it('keeps a connection unexposed when a change-plan form is declined', async () => {
  const plan = {
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'add_account', account: { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' } }],
  };
  const session = new McpSession();
  const apply = vi.fn();
  const client = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };

  await expect(
    session.run(signal, (requiresApproval, markImportedText) =>
      reviewMcpChanges(
        { plan },
        client,
        '/synthetic',
        { requestId: 1, signal, requiresApproval, markImportedText },
        apply,
      ),
    ),
  ).resolves.toEqual({ status: 'decline' });

  expect(client.elicitInput).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();

  await expect(session.run(signal, async (requiresApproval) => ({ requiresApproval }))).resolves.toEqual({
    requiresApproval: false,
  });
});

it('keeps the connection exposed after declining an import review', async () => {
  const session = new McpSession();
  const { client, invoke, write } = importFixture();

  await expect(
    session.run(signal, (requiresApproval, markImportedText) =>
      reviewMcpImport(
        batch,
        client,
        '/synthetic',
        { requestId: 1, signal, requiresApproval, markImportedText },
        invoke,
      ),
    ),
  ).resolves.toEqual({ status: 'decline' });

  expect(client.elicitInput).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();

  await expect(session.run(signal, async (requiresApproval) => ({ requiresApproval }))).resolves.toEqual({
    requiresApproval: true,
  });
});
