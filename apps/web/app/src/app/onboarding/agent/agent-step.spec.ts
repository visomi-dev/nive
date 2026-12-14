import { agentStep } from './agent-step';

const fresh = {
  signedIn: false,
  vault: 'missing',
  showSignIn: false,
  agentEnrolled: null,
  browser: 'unlinked',
} as const;

it('offers installation and sign-in while no local-agent session exists', () => {
  expect(agentStep(fresh)).toBe('install');
  expect(agentStep({ ...fresh, showSignIn: true })).toBe('sign-in');
});

it('waits for an authoritative vault read before offering to create a vault', () => {
  expect(agentStep({ ...fresh, vault: 'checking', signedIn: true })).toBe('checking');
  expect(agentStep({ ...fresh, signedIn: true })).toBe('init');
});

it('asks the agent to join an existing vault without a local-agent member', () => {
  expect(agentStep({ ...fresh, signedIn: true, vault: 'exists', agentEnrolled: false })).toBe('join');
});

it('requires browser membership and a synchronized snapshot to finish', () => {
  const state = { ...fresh, signedIn: true, vault: 'exists', agentEnrolled: true } as const;

  expect(agentStep(state)).toBe('pair');
  expect(agentStep({ ...state, browser: 'syncing' })).toBe('syncing');
  expect(agentStep({ ...state, browser: 'synced' })).toBe('done');
  expect(agentStep({ ...state, browser: 'locked' })).toBe('locked');
});

it('reconstructs the plan handoff only when both members and the synced browser are present', () => {
  const restored = { ...fresh, vault: 'exists', browser: 'synced', signedIn: true } as const;

  expect(agentStep(restored)).toBe('checking');
  expect(agentStep({ ...restored, agentEnrolled: false })).toBe('join');
  expect(agentStep({ ...restored, agentEnrolled: true })).toBe('done');
});
