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

// The strict target shape shipped in @gonive/mcp 0.1.1 (8c274caf).
const releasedImportPlan = runtimeImportPlanSchema.extend({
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
