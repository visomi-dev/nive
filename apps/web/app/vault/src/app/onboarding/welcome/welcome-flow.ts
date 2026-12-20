export const welcomeGoals = ['spend', 'debt', 'saving', 'household'] as const;
export const welcomeMethods = ['web', 'agent', 'import'] as const;
export type WelcomeGoal = (typeof welcomeGoals)[number];
export type PersonalWelcomeGoal = Exclude<WelcomeGoal, 'household'>;
export type WelcomeMethod = (typeof welcomeMethods)[number];

export const welcomeSteps = [
  'goal',
  'method',
  'create',
  'agent',
  'agent-plan',
  'budget',
  'debt-type',
  'debt-details',
  'savings-amount',
  'savings-date',
  'import',
  'household',
  'household-invite',
  'done',
] as const;
export type WelcomeStep = (typeof welcomeSteps)[number];

const goalSteps = {
  spend: ['budget'],
  debt: ['debt-type', 'debt-details'],
  saving: ['savings-amount', 'savings-date'],
  household: ['create', 'household', 'household-invite'],
} as const satisfies Record<WelcomeGoal, readonly WelcomeStep[]>;

export function welcomeFlow({ goal, method }: { goal: WelcomeGoal; method: WelcomeMethod }): readonly WelcomeStep[] {
  if (goal === 'household') {
    return ['goal', ...goalSteps[goal], 'done'];
  }

  switch (method) {
    case 'agent':
      return ['goal', 'method', 'create', 'agent', 'agent-plan', 'done'];
    case 'web':
      return ['goal', 'method', ...goalSteps[goal], 'create', 'done'];
    case 'import':
      return ['goal', 'method', 'create', 'import', ...goalSteps[goal], 'done'];
  }
}

export function reachesHousehold(draft: {
  step: WelcomeStep;
  goal: WelcomeGoal;
  method: WelcomeMethod;
  vaultCreated: boolean;
}): boolean {
  const steps = welcomeFlow(draft);

  return draft.goal === 'household' && draft.vaultCreated && steps.indexOf(draft.step) > steps.indexOf('create');
}

export function adjacentWelcomeStep(
  steps: readonly WelcomeStep[],
  step: WelcomeStep,
  direction: -1 | 1,
): WelcomeStep | undefined {
  const index = steps.indexOf(step);

  return index < 0 ? undefined : steps[index + direction];
}

export function resumeWelcomeStep(
  draft: { step: WelcomeStep; goal: WelcomeGoal; method: WelcomeMethod },
  readiness: {
    vaultMissing: boolean;
    vaultEmpty: boolean;
    debt: boolean;
    savingsAmount: boolean;
    savingsDate: boolean;
  },
): WelcomeStep | undefined {
  const steps = welcomeFlow(draft);

  if (readiness.vaultMissing && steps.indexOf(draft.step) > steps.indexOf('create')) {
    return 'create';
  }

  if (readiness.vaultEmpty && draft.step === 'done' && draft.goal !== 'household') {
    return 'method';
  }

  if (draft.step === 'savings-date' && !readiness.savingsAmount) {
    return 'savings-amount';
  }

  if (draft.step === 'create' && draft.method === 'web') {
    if (draft.goal === 'debt' && !readiness.debt) {
      return 'debt-details';
    }

    if (draft.goal === 'saving' && !readiness.savingsDate) {
      return 'savings-amount';
    }
  }

  return undefined;
}
