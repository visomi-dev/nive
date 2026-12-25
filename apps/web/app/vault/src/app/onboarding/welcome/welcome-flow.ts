export const welcomeGoals = ['spend', 'debt', 'saving'] as const;
export const welcomeMethods = ['web', 'agent', 'import'] as const;
export type WelcomeGoal = (typeof welcomeGoals)[number];
export type WelcomeMethod = (typeof welcomeMethods)[number];

export const welcomeSteps = [
  'plan',
  'assistant-phone',
  'goal',
  'period',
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
  'household-question',
  'household',
  'household-invite',
  'household-bring',
  'done',
] as const;
export type WelcomeStep = (typeof welcomeSteps)[number];

const goalSteps = {
  spend: ['budget'],
  debt: ['debt-type', 'debt-details'],
  saving: ['savings-amount', 'savings-date'],
} as const satisfies Record<WelcomeGoal, readonly WelcomeStep[]>;

type WelcomeBranch = {
  short?: true;
  goal: WelcomeGoal;
  method: WelcomeMethod;
  entry?: 'household';
  household?: 'yes' | 'later';
  bringExpenses?: boolean;
};

export function welcomeFlow(draft: WelcomeBranch): readonly WelcomeStep[] {
  if (draft.short) {
    switch (draft.method) {
      case 'agent':
        return ['plan', 'assistant-phone', 'create', 'agent', 'agent-plan', 'done'];
      case 'import':
        return ['plan', 'create', 'import', 'done'];
      default:
        return ['plan', 'create', 'done'];
    }
  }

  const { goal, method, entry, household, bringExpenses } = draft;
  const end: WelcomeStep[] = ['household-question'];

  if (household === 'yes') {
    end.push('household', 'household-invite');

    if (bringExpenses) {
      end.push('household-bring');
    }
  }

  end.push('done');

  if (entry === 'household') {
    return ['create', ...end];
  }

  switch (method) {
    case 'agent':
      return ['goal', 'period', 'method', 'create', 'agent', 'agent-plan', ...end];
    case 'web':
      return ['goal', 'period', 'method', ...goalSteps[goal], 'create', ...end];
    case 'import':
      return ['goal', 'period', 'method', 'create', 'import', ...goalSteps[goal], ...end];
  }
}

export function householdSetupStep(step: WelcomeStep | undefined) {
  switch (step) {
    case 'household':
    case 'household-invite':
    case 'household-bring':
      return step;
    default:
      return undefined;
  }
}

export function welcomeProgressSteps(steps: readonly WelcomeStep[], current: WelcomeStep | undefined) {
  if (steps[0] === 'plan') {
    return [];
  }

  const inHousehold = Boolean(householdSetupStep(current));

  return steps
    .filter((step) => step !== 'done' && Boolean(householdSetupStep(step)) === inHousehold)
    .flatMap((step): (WelcomeStep | 'words')[] => (step === 'create' ? [step, 'words'] : [step]));
}

export function reachesHousehold(draft: Pick<WelcomeBranch, 'household'> & { step: WelcomeStep }): boolean {
  return draft.household === 'yes' && (householdSetupStep(draft.step) !== undefined || draft.step === 'done');
}

export function adjacentWelcomeStep(
  steps: readonly WelcomeStep[],
  step: WelcomeStep,
  direction: -1 | 1,
): WelcomeStep | undefined {
  const index = steps.indexOf(step);

  return index < 0 ? undefined : steps[index + direction];
}

export function previousWelcomeStep(
  draft: (WelcomeBranch & { step: WelcomeStep; vaultCreated: boolean }) | null,
  imported: boolean,
): WelcomeStep | undefined {
  if (!draft || ['done', 'household-question', 'household', 'household-bring'].includes(draft.step)) {
    return undefined;
  }

  const completed = (step: WelcomeStep) => (step === 'create' && draft.vaultCreated) || (step === 'import' && imported);
  const steps = welcomeFlow(draft).filter((step) => step === draft.step || !completed(step));

  return adjacentWelcomeStep(steps, draft.step, -1);
}

export function resumeWelcomeStep(
  draft: WelcomeBranch & { step: WelcomeStep },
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

  if (readiness.vaultEmpty && draft.step === 'done' && !draft.household) {
    return 'method';
  }

  if (draft.step === 'savings-date' && !readiness.savingsAmount) {
    return 'savings-amount';
  }

  if (!draft.entry && draft.step === 'create' && draft.method === 'web') {
    if (draft.goal === 'debt' && !readiness.debt) {
      return 'debt-details';
    }

    if (draft.goal === 'saving' && !readiness.savingsDate) {
      return 'savings-amount';
    }
  }

  return undefined;
}
