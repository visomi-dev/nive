import type { BrowserApplication } from './contract';
import type { TelemetryFeature } from './features';

const browserFlowFeatures = {
  signup: 'auth',
  email_verify: 'auth',
  signin_passkey: 'auth',
  signin_password: 'auth',
  signin_google: 'auth',
  recovery: 'auth',
  vault_pairing: 'vault',
  vault_unlock: 'vault',
  telemetry_example: 'observability',
} as const satisfies Record<string, TelemetryFeature>;

export const browserFlows = Object.keys(browserFlowFeatures) as BrowserFlow[];
export const browserFlowFeature = (flow: BrowserFlow): TelemetryFeature => browserFlowFeatures[flow];

const browserUsageFeatures = {
  app_opened: 'app',
  auth_opened: 'auth',
  vault_opened: 'vault',
  household_opened: 'household',
  onboarding_agent_opened: 'onboarding',
  accounts_opened: 'accounts',
  transactions_opened: 'transactions',
  shopping_opened: 'shopping',
  observability_opened: 'observability',
  realtime_connected: 'realtime',
  site_opened: 'site',
} as const satisfies Record<string, TelemetryFeature>;

export type BrowserUsageEvent = keyof typeof browserUsageFeatures;

export function isBrowserUsageEvent(event: unknown): event is BrowserUsageEvent {
  return typeof event === 'string' && Object.hasOwn(browserUsageFeatures, event);
}

export const browserUsageFeature = (event: BrowserUsageEvent): TelemetryFeature => browserUsageFeatures[event];

export function browserActivityApplication(activity: BrowserActivity): BrowserApplication {
  return activity.kind === 'usage' && activity.event === 'site_opened' ? 'web-site' : 'web-app';
}

export const browserOutcomes = ['success', 'cancelled', 'error'] as const;
export const vaultPhases = [
  'click_to_webauthn',
  'webauthn_result',
  'code_exchange',
  'approval_to_install',
  'first_verified_sync',
] as const;
export const vaultTemperatures = ['warm', 'cold'] as const;
export const prfOutputs = ['none', 'first', 'both'] as const;

export const productPhases = {
  onboarding: ['goal', 'method', 'shape', 'agent', 'secure', 'import', 'achievement'],
  import: ['read_file', 'review_rows', 'save'],
  budget: ['edit', 'save'],
  debt_plan: ['review', 'approve'],
  goals: ['create'],
  household_invitation: ['create', 'request', 'approve', 'join'],
} as const;
export const productUsageEvents = ['opened', 'finished'] as const;

export type ProductFlow = keyof typeof productPhases;

const productFlowFeatures = {
  onboarding: 'onboarding',
  import: 'imports',
  budget: 'budgets',
  debt_plan: 'debt_plans',
  goals: 'goals',
  household_invitation: 'household',
} as const satisfies Record<ProductFlow, TelemetryFeature>;

export const productFlowFeature = (flow: ProductFlow): TelemetryFeature => productFlowFeatures[flow];
export type ProductPhase<F extends ProductFlow = ProductFlow> = (typeof productPhases)[F][number];
export type ProductUsageEvent = (typeof productUsageEvents)[number];

export function isProductFlow(flow: unknown): flow is ProductFlow {
  return typeof flow === 'string' && Object.hasOwn(productPhases, flow);
}

export function isProductPhase(flow: ProductFlow, phase: unknown): phase is ProductPhase {
  return includesValue(productPhases[flow], phase);
}

export type BrowserFlow = keyof typeof browserFlowFeatures;
export type BrowserOutcome = (typeof browserOutcomes)[number];
export type VaultPhase = (typeof vaultPhases)[number];
export type VaultTemperature = (typeof vaultTemperatures)[number];
export type PrfOutputs = (typeof prfOutputs)[number];
export type BrowserActivity =
  | { kind: 'flow'; flow: BrowserFlow; outcome: BrowserOutcome; durationMs: number }
  | {
      kind: 'vault_phase';
      phase: VaultPhase;
      outcome: BrowserOutcome;
      temperature?: VaultTemperature;
      prfOutputs?: PrfOutputs;
      durationMs: number;
    }
  | { kind: 'product_flow'; flow: ProductFlow; phase: ProductPhase; outcome: BrowserOutcome; durationMs: number }
  | { kind: 'product_usage'; feature: ProductFlow; event: ProductUsageEvent }
  | { kind: 'session_lost' }
  | { kind: 'usage'; event: BrowserUsageEvent };

export type BrowserActivityTiming =
  | Omit<Extract<BrowserActivity, { kind: 'flow' }>, 'durationMs'>
  | Omit<Extract<BrowserActivity, { kind: 'vault_phase' }>, 'durationMs'>
  | Omit<Extract<BrowserActivity, { kind: 'product_flow' }>, 'durationMs'>;

export const maximumActivityDurationMs = 3_600_000;

export function includesValue<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return allowed.some((candidate) => candidate === value);
}

/** Both sides reject unknown fields and values before accepting an activity. */
export function isBrowserActivity(value: unknown): value is BrowserActivity {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  const { kind } = input;

  if (kind === 'session_lost') {
    return keys.length === 1 && keys[0] === 'kind';
  }

  if (kind === 'usage') {
    return isBrowserUsageEvent(input['event']) && keys.length === 2 && keys.includes('kind') && keys.includes('event');
  }

  if (kind === 'product_usage') {
    return (
      isProductFlow(input['feature']) &&
      includesValue(productUsageEvents, input['event']) &&
      keys.every((key) => ['kind', 'feature', 'event'].includes(key))
    );
  }

  return isTimedActivity(input, keys);
}

function isTimedActivity(input: Record<string, unknown>, keys: string[]): boolean {
  const { kind, durationMs, outcome, flow } = input;

  if (
    typeof durationMs !== 'number' ||
    !Number.isInteger(durationMs) ||
    durationMs < 0 ||
    durationMs > maximumActivityDurationMs ||
    !includesValue(browserOutcomes, outcome)
  ) {
    return false;
  }

  if (kind === 'flow') {
    return (
      includesValue(browserFlows, flow) && keys.every((key) => ['kind', 'flow', 'outcome', 'durationMs'].includes(key))
    );
  }

  if (kind === 'product_flow') {
    return (
      isProductFlow(flow) &&
      isProductPhase(flow, input['phase']) &&
      keys.every((key) => ['kind', 'flow', 'phase', 'outcome', 'durationMs'].includes(key))
    );
  }

  return kind === 'vault_phase' && isVaultPhase(input, keys);
}

function isVaultPhase(input: Record<string, unknown>, keys: string[]): boolean {
  const { phase, temperature, prfOutputs: outputs } = input;

  if (Object.hasOwn(input, 'prfOutputs') && (phase !== 'webauthn_result' || !includesValue(prfOutputs, outputs))) {
    return false;
  }

  return (
    includesValue(vaultPhases, phase) &&
    (!Object.hasOwn(input, 'temperature') || includesValue(vaultTemperatures, temperature)) &&
    keys.every((key) => ['kind', 'phase', 'outcome', 'durationMs', 'temperature', 'prfOutputs'].includes(key))
  );
}
