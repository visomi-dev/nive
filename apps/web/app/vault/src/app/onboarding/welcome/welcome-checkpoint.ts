import { budgetPeriodKind } from '@nive/finance';
import { z } from 'zod';

import { vaultSetupReturn } from '../../vault/vault-navigation';

import { adjacentWelcomeStep, welcomeFlow, welcomeGoals, welcomeMethods, welcomeSteps } from './welcome-flow';

const legacyStep = z.enum(['goal', 'method', 'shape', 'secure', 'agent', 'agent-plan', 'import', 'achievement']);
const checkpoint = z
  .object({
    version: z.literal(2),
    short: z.literal(true).optional(),
    step: z.enum(welcomeSteps),
    goal: z.enum(welcomeGoals),
    method: z.enum(welcomeMethods),
    period: budgetPeriodKind.default('monthly'),
    limit: z.enum(['6000', '12000', '18000']),
    horizon: z.enum(['3', '6', '12']).default('6'),
    debtType: z.enum(['credit_card', 'fixed_loan']).default('credit_card'),
    security: z.enum(['passkey', 'pin']).nullable(),
    vaultCreated: z.boolean().default(false),
    returnTo: z.string().optional(),
    entry: z.literal('household').optional(),
    household: z.enum(['yes', 'later']).optional(),
    bringExpenses: z.boolean().optional(),
    saveId: z.uuid(),
    importId: z.uuid().default(() => crypto.randomUUID()),
  })
  .refine(({ saveId, importId }) => saveId !== importId);

export type WelcomeCheckpoint = z.infer<typeof checkpoint>;

export function welcomeReturn(draft: WelcomeCheckpoint | null): string | null {
  if (draft?.household === 'yes') {
    return '/household';
  }

  const destination = draft?.returnTo;

  return destination === '/household' ? null : vaultSetupReturn(destination ?? null);
}

export function defaultCheckpoint(saveId: string): WelcomeCheckpoint {
  return {
    version: 2,
    step: 'goal',
    goal: 'spend',
    method: 'web',
    period: 'monthly',
    limit: '12000',
    horizon: '6',
    debtType: 'credit_card',
    security: null,
    vaultCreated: false,
    saveId,
    importId: crypto.randomUUID(),
  };
}

export function chooseWelcomeBranch(
  draft: WelcomeCheckpoint,
  { goal, method }: Pick<WelcomeCheckpoint, 'goal' | 'method'>,
): WelcomeCheckpoint {
  if (draft.short) {
    return { ...draft, goal, method };
  }

  if (draft.goal === goal && draft.method === method) {
    return draft;
  }

  return {
    ...defaultCheckpoint(crypto.randomUUID()),
    goal,
    method,
    period: draft.period,
    step: draft.step,
    vaultCreated: draft.vaultCreated,
    ...(draft.returnTo && { returnTo: draft.returnTo }),
  };
}

export function openWelcomeCheckpoint(saved: WelcomeCheckpoint | null, requested: string | null): WelcomeCheckpoint {
  const draft = saved ?? defaultCheckpoint(crypto.randomUUID());
  const entry = vaultSetupReturn(requested);
  const returnTo = entry ?? draft.returnTo;

  if (entry === '/household' && !saved) {
    return { ...draft, step: 'create', returnTo: entry, entry: 'household', household: 'yes' };
  }

  if (!saved && !entry) {
    return { ...draft, short: true, step: 'plan', period: 'biweekly', limit: '6000' };
  }

  return returnTo && returnTo !== draft.returnTo ? { ...draft, returnTo } : draft;
}

export function loadWelcomeCheckpoint(view: Window, accountId: string, requested: string | null) {
  const saved = readCheckpoint(view, accountId);
  const draft = openWelcomeCheckpoint(saved, requested);
  const hasCheckpoint = Boolean(saved) || Boolean(draft.entry);

  if (hasCheckpoint && draft !== saved) {
    writeCheckpoint(view, accountId, draft);
  }

  return { draft, hasCheckpoint };
}

function storageKey(accountId: string): string {
  return `nive:welcome:${accountId}`;
}

function legacyWelcomeStep(draft: WelcomeCheckpoint, step: z.infer<typeof legacyStep>): WelcomeCheckpoint['step'] {
  switch (step) {
    case 'shape':
    case 'agent':
      return adjacentWelcomeStep(welcomeFlow(draft), 'method', 1) ?? 'method';
    case 'secure':
      return draft.method === 'agent' ? 'done' : 'create';
    case 'achievement':
      return draft.method === 'agent' && draft.goal === 'debt' ? 'agent-plan' : 'done';
    default:
      return step;
  }
}

export function readCheckpoint(view: Window, accountId: string): WelcomeCheckpoint | null {
  try {
    const raw = view.localStorage.getItem(storageKey(accountId));

    if (!raw) {
      return null;
    }

    const previous = JSON.parse(raw);
    let draft: WelcomeCheckpoint;

    if (previous.goal === 'household' && (previous.version === 2 || previous.version === undefined)) {
      draft = checkpoint.parse({
        ...previous,
        version: 2,
        goal: 'spend',
        method: 'web',
        period: 'monthly',
        step: 'household-question',
        entry: 'household',
        household: 'yes',
      });
    } else if (previous.version === undefined) {
      const step = legacyStep.parse(previous.step);

      draft = checkpoint.parse({ ...previous, version: 2, step: 'goal' });
      draft.step = legacyWelcomeStep(draft, step);
      draft.vaultCreated = step === 'agent' || ['import', 'agent-plan', 'done'].includes(draft.step);
    } else {
      draft = checkpoint.parse(previous);
    }

    if (legacyUnfinished(draft)) {
      draft.step = 'household-question';
    }

    if (!welcomeFlow(draft).includes(draft.step)) {
      draft.step = adjacentWelcomeStep(welcomeFlow(draft), 'goal', 1) ?? 'goal';
    }

    if (previous.version !== draft.version || previous.step !== draft.step || previous.importId === undefined) {
      writeCheckpoint(view, accountId, draft);
    }

    return draft;
  } catch {
    return null;
  }
}

export function writeCheckpoint(view: Window, accountId: string, draft: WelcomeCheckpoint | null): void {
  try {
    if (draft) {
      view.localStorage.setItem(storageKey(accountId), JSON.stringify(checkpoint.parse(draft)));
    } else {
      view.localStorage.removeItem(storageKey(accountId));
    }
  } catch {
    // The flow can still finish in this tab when browser storage is blocked.
  }
}

function legacyUnfinished(draft: WelcomeCheckpoint): boolean {
  return draft.step === 'done' && !draft.household && !draft.short;
}
