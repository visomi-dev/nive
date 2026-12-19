import { z } from 'zod';

const checkpoint = z
  .object({
    step: z.enum(['goal', 'method', 'shape', 'agent', 'secure', 'import', 'achievement']),
    goal: z.enum(['spend', 'debt', 'saving']),
    method: z.enum(['web', 'agent', 'import']),
    limit: z.enum(['6000', '12000', '18000']),
    horizon: z.enum(['3', '6', '12']).default('6'),
    debtType: z.enum(['credit_card', 'fixed_loan']).default('credit_card'),
    security: z.enum(['passkey', 'pin']).nullable(),
    saveId: z.uuid(),
    importId: z.uuid().default(() => crypto.randomUUID()),
    agent: z
      .object({ startDate: z.iso.date(), requestId: z.uuid(), accountId: z.uuid(), presetTarget: z.boolean() })
      .optional(),
  })
  .refine(({ saveId, importId }) => saveId !== importId)
  .refine(({ step, method, agent }) => step !== 'agent' || (method === 'agent' && agent !== undefined));

export type WelcomeCheckpoint = z.infer<typeof checkpoint>;

export function defaultCheckpoint(saveId: string): WelcomeCheckpoint {
  return {
    step: 'goal',
    goal: 'spend',
    method: 'web',
    limit: '12000',
    horizon: '6',
    debtType: 'credit_card',
    security: null,
    saveId,
    importId: crypto.randomUUID(),
  };
}

function storageKey(accountId: string): string {
  return `nive:welcome:${accountId}`;
}

export function readCheckpoint(view: Window, accountId: string): WelcomeCheckpoint | null {
  try {
    const raw = view.localStorage.getItem(storageKey(accountId));

    if (!raw) {
      return null;
    }

    const previous = JSON.parse(raw);
    const draft = checkpoint.parse(previous);

    if (previous.importId === undefined) {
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
