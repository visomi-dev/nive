import { chooseWelcomeBranch, defaultCheckpoint } from './welcome-checkpoint';
import {
  adjacentWelcomeStep,
  previousWelcomeStep,
  resumeWelcomeStep,
  welcomeFlow,
  welcomeProgressSteps,
  type WelcomeStep,
} from './welcome-flow';

it.each([
  ['spend', 'agent', ['create', 'agent', 'agent-plan'], 5],
  ['debt', 'agent', ['create', 'agent', 'agent-plan'], 5],
  ['saving', 'agent', ['create', 'agent', 'agent-plan'], 5],
  ['spend', 'web', ['budget', 'create'], 4],
  ['debt', 'web', ['debt-type', 'debt-details', 'create'], 5],
  ['saving', 'web', ['savings-amount', 'savings-date', 'create'], 5],
  ['spend', 'import', ['create', 'import', 'budget'], 5],
  ['debt', 'import', ['create', 'import', 'debt-type', 'debt-details'], 6],
  ['saving', 'import', ['create', 'import', 'savings-amount', 'savings-date'], 6],
] as const)('defines the %s × %s branch and its total', (goal, method, branch, total) => {
  const steps = welcomeFlow({ goal, method });

  expect(steps).toEqual(['goal', 'period', 'method', ...branch, 'household-question', 'done']);
  expect(steps.slice(0, -1)).toHaveLength(total + 2);
  expect(adjacentWelcomeStep(steps, 'goal', -1)).toBeUndefined();
  expect(adjacentWelcomeStep(steps, 'done', 1)).toBeUndefined();

  for (const [index, step] of steps.entries()) {
    expect(adjacentWelcomeStep(steps, step, 1)).toBe(steps[index + 1]);
    expect(adjacentWelcomeStep(steps, step, -1)).toBe(steps[index - 1]);
  }
});

it('offers no next step for a step from an abandoned branch', () => {
  const steps = welcomeFlow({ goal: 'saving', method: 'agent' });

  for (const amount of ['budget', 'debt-details', 'savings-amount'] satisfies WelcomeStep[]) {
    expect(adjacentWelcomeStep(steps, amount, 1)).toBeUndefined();
  }
});

it.each([false, true])('adds the creation and invite steps, with expenses available = %s', (bringExpenses) => {
  const steps = welcomeFlow({ goal: 'spend', method: 'web', household: 'yes', bringExpenses });

  expect(steps.slice(5)).toEqual([
    'household-question',
    'household',
    'household-invite',
    ...(bringExpenses ? ['household-bring'] : []),
    'done',
  ]);
});

it('resumes a migrated household draft with the personal branch complete', () => {
  const steps = welcomeFlow({ goal: 'spend', method: 'web', entry: 'household', household: 'yes' });

  expect(steps).toEqual(['create', 'household-question', 'household', 'household-invite', 'done']);
});

it.each([
  { goal: 'saving', method: 'web' },
  { goal: 'debt', method: 'agent' },
] as const)('discards branch values and IDs when backtracking and choosing $goal × $method', (choice) => {
  const draft = {
    ...defaultCheckpoint(crypto.randomUUID()),
    goal: 'debt' as const,
    step: 'method' as const,
    period: 'biweekly' as const,
    limit: '18000' as const,
    debtType: 'fixed_loan' as const,
    horizon: '3' as const,
    security: 'pin' as const,
    vaultCreated: true,
  };

  expect(chooseWelcomeBranch(draft, draft)).toBe(draft);

  const next = chooseWelcomeBranch(draft, choice);

  expect(next).toMatchObject({
    ...choice,
    step: 'method',
    period: 'biweekly',
    limit: '12000',
    debtType: 'credit_card',
    horizon: '6',
    security: null,
    vaultCreated: true,
  });

  expect(next.saveId).not.toBe(draft.saveId);
  expect(next.importId).not.toBe(draft.importId);
});

it.each([
  ['agent-plan', 'agent', 'spend', { vaultMissing: true }, 'create'],
  ['done', 'import', 'debt', { vaultEmpty: true }, 'method'],
  ['savings-date', 'import', 'saving', {}, 'savings-amount'],
  ['create', 'web', 'saving', { savingsAmount: true }, 'savings-amount'],
  ['create', 'web', 'debt', {}, 'debt-details'],
  ['create', 'web', 'debt', { debt: true }, undefined],
  ['create', 'import', 'debt', {}, undefined],
] as const)('resumes %s on %s × %s using the available review', (step, method, goal, review, expected) => {
  const readiness = { vaultMissing: false, vaultEmpty: false, debt: false, savingsAmount: false, savingsDate: false };

  expect(resumeWelcomeStep({ step, method, goal }, { ...readiness, ...review })).toBe(expected);
});

it.each([false, true])(
  'keeps personal progress fixed and counts the household steps with expenses = %s',
  (bringExpenses) => {
    const draft = { goal: 'spend', method: 'import' } as const;
    const personal = welcomeProgressSteps(welcomeFlow(draft), 'household-question');
    const selected = welcomeFlow({ ...draft, household: 'yes', bringExpenses });

    expect(welcomeProgressSteps(selected, 'household-question')).toEqual(personal);
    expect(welcomeProgressSteps(selected, 'household')).toEqual([
      'household',
      'household-invite',
      ...(bringExpenses ? ['household-bring'] : []),
    ]);
  },
);

it('counts saving the words after choosing a vault method without adding a saved checkpoint', () => {
  const draft = { step: 'import', method: 'import', goal: 'spend', vaultCreated: true } as const;
  const flow = welcomeFlow(draft);
  const progress = welcomeProgressSteps(flow, 'create');

  expect(progress.slice(3, 6)).toEqual(['create', 'words', 'import']);
  expect(previousWelcomeStep(draft, false)).toBe('method');
  expect(welcomeProgressSteps(welcomeFlow({ ...draft, short: true }), 'create')).toEqual([]);
});
