import { z } from 'zod';

const checkpoint = z.object({
  step: z.enum(['goal', 'method', 'shape', 'secure', 'achievement']),
  goal: z.enum(['spend', 'debt', 'saving']),
  method: z.enum(['web', 'agent', 'import']),
  limit: z.enum(['6000', '12000', '18000']),
  horizon: z.enum(['3', '6', '12']).default('6'),
  security: z.enum(['passkey', 'pin']).nullable(),
  saveId: z.uuid(),
});

export type WelcomeCheckpoint = z.infer<typeof checkpoint>;

export function defaultCheckpoint(saveId: string): WelcomeCheckpoint {
  return { step: 'goal', goal: 'spend', method: 'web', limit: '12000', horizon: '6', security: null, saveId };
}

function storageKey(accountId: string): string {
  return `nive:welcome:${accountId}`;
}

export function readCheckpoint(view: Window, accountId: string): WelcomeCheckpoint | null {
  try {
    const raw = view.localStorage.getItem(storageKey(accountId));

    return raw ? checkpoint.parse(JSON.parse(raw)) : null;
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
