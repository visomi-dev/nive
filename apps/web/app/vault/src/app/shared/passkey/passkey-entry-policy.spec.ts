import { shouldAskForPasskey } from './passkey-entry-policy';

const eligible = {
  knownBrowser: true,
  anonymous: true,
  visible: true,
  online: true,
  signedOut: false,
  stepUp: false,
  attempt: 'none',
} as const;

it('automatically asks on an eligible visit', () => {
  expect(shouldAskForPasskey(eligible)).toBe(true);
});

it.each([
  ['an unknown browser', { knownBrowser: false }],
  ['a browser with a session', { anonymous: false }],
  ['a hidden document', { visible: false }],
  ['an offline browser', { online: false }],
  ['a recent sign-out', { signedOut: true }],
  ['a step-up', { stepUp: true }],
  ['an attempt already made in this visit', { attempt: 'asked' }],
  ['a dismissed attempt', { attempt: 'dismissed' }],
] as const)('skips %s', (_reason, condition) => {
  expect(shouldAskForPasskey({ ...eligible, ...condition })).toBe(false);
});
