import { randomUUID } from 'node:crypto';

import { importReconciliationTarget } from '@nive/finance';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { reviewMcpImport } from './bootstrap-mcp';
import { applyFinanceCommand, financeReply } from './finance-protocol';
import {
  accountId,
  addMatchingMovement,
  ambiguousBatch,
  importFixture,
  importRow,
  request,
} from './finance-import.fixture';
import { runtimeImportPlanSchema } from './import-plan';

// Keep the strict keys shipped in @gonive/mcp 0.1.1 (8c274caf).
const releasedImportPlan = runtimeImportPlanSchema
  .pick({
    version: true,
    batch: true,
    batchEffectsRecorded: true,
    rowOptions: true,
    rows: true,
    baseRevision: true,
    accounts: true,
    targets: true,
  })
  .extend({
    targets: z
      .array(
        importReconciliationTarget.pick({
          id: true,
          date: true,
          note: true,
          bankReferences: true,
          cfdiReferences: true,
          transfer: true,
        }),
      )
      .max(1050),
  });

it('round trips ordinary import targets between the agent and the 0.1.1 CLI in both directions', async () => {
  const { ledger, save, prepare, apply } = importFixture();

  save(addMatchingMovement(ledger()));
  const plan = await prepare(ambiguousBatch);
  const wirePlan: unknown = JSON.parse(JSON.stringify(plan));
  const releasedPlan = releasedImportPlan.parse(wirePlan);
  const oldCommand = applyFinanceCommand.parse({
    kind: 'apply-plan',
    plan: releasedPlan,
    importSelections: { group_1_row_1: 'link_1' },
  });

  expect(releasedPlan.targets).toHaveLength(1);
  expect(financeReply.parse({ status: 'prepared', plan: releasedPlan })).toEqual({ status: 'prepared', plan });
  expect(
    releasedImportPlan.safeParse({
      ...plan,
      targets: [{ ...plan.targets[0], amountMinor: '725' }],
    }).success,
  ).toBe(false);

  await expect(apply(oldCommand.plan as typeof plan, undefined, oldCommand.importSelections)).resolves.toEqual({
    status: 'applied',
  });
});

it('round trips an ordinary statement retry through the 0.1.1 plan schema', async () => {
  const { ledger, invoke, prepare, apply, write } = importFixture();
  const account = { name: 'Synthetic statement account', currency: 'MXN', openingMinor: '10000' } as const;
  const row = { ...importRow, file: { digest: 'a'.repeat(64), position: { row: 2 } } };
  const groups = [{ account, rows: [row], budgets: [] }];
  const original = await prepare({ requestId: randomUUID(), groups });

  await expect(apply(original)).resolves.toEqual({ status: 'applied' });

  const before = ledger();

  write.mockClear();

  await expect(
    invoke(
      '/synthetic',
      {
        kind: 'prepare-import',
        batch: { requestId: randomUUID(), groups },
      },
      request.signal,
    ),
  ).resolves.toMatchObject({
    status: 'needs_review',
    message:
      'You already created an account with this import. Choose “Synthetic statement account” and review the plan again.',
  });

  expect(write).not.toHaveBeenCalled();
  expect(ledger()).toEqual(before);

  const retry = await prepare({
    requestId: randomUUID(),
    groups: [{ ...groups[0], account: { id: before.accounts[1].id } }],
  });
  const released = releasedImportPlan.parse(JSON.parse(JSON.stringify(retry)));

  expect(released.rows[0].reason).toBe('replay');
  expect(financeReply.parse({ status: 'prepared', plan: released })).toEqual({ status: 'prepared', plan: retry });

  await expect(apply(released)).resolves.toEqual({ status: 'already_applied' });

  expect(ledger().version).toBe(2);
  expect(ledger().accounts).toEqual(before.accounts);
  expect(ledger().movements).toEqual(before.movements);
});

it('refuses to post an untyped structured CFDI even when the running agent offers Post', async () => {
  const { ledger, prepare, apply, invoke, client, write } = importFixture();
  const input = {
    requestId: randomUUID(),
    groups: [
      {
        account: { id: accountId },
        rows: [{ ...importRow, source: { format: 'cfdi' as const, reference: randomUUID() } }],
        budgets: [],
      },
    ],
  };
  const plan = await prepare(input);
  const oldDraft = { ...plan, rows: [{ ...plan.rows[0], allowedChoices: ['post', 'skip'] as const }] };
  const releasedPlan = releasedImportPlan.parse(oldDraft);

  expect(plan.rows[0].allowedChoices).toEqual(['skip']);

  await expect(apply({ ...plan, rows: [{ ...plan.rows[0], decision: { action: 'post' } }] })).rejects.toThrow(
    'import_decision_invalid',
  );

  invoke.mockResolvedValueOnce({ status: 'prepared', plan: releasedPlan });
  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: { group_1_row_1: 'post' } });

  await expect(reviewMcpImport(input, client, '/synthetic', request, invoke)).resolves.toMatchObject({
    error: 'import_decision_invalid',
  });

  expect(client.elicitInput.mock.lastCall?.[0].requestedSchema.properties.group_1_row_1.oneOf).toEqual([
    { const: 'skip', title: 'Skip' },
  ]);
  expect(write).not.toHaveBeenCalled();
  expect(ledger().movements).toEqual([]);
});
