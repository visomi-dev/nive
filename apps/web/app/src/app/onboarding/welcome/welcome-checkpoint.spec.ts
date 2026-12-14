import { defaultCheckpoint, readCheckpoint, writeCheckpoint } from './welcome-checkpoint';

const account = 'synthetic-account';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

it('isolates accounts and writes only step, preset choices, and an opaque request id', () => {
  const draft = {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'secure' as const,
    pin: '012345',
    file: 'synthetic',
    savingsAmount: '6789.50',
  };

  writeCheckpoint(window, account, draft);

  const { pin: _pin, file: _file, savingsAmount: _savingsAmount, ...presets } = draft;

  expect(JSON.parse(localStorage.getItem(`nive:welcome:${account}`)!)).toEqual(presets);
  expect(readCheckpoint(window, account)).toEqual(presets);
  expect(readCheckpoint(window, 'other-account')).toBeNull();
  writeCheckpoint(window, account, null);
  expect(readCheckpoint(window, account)).toBeNull();
});

it('ignores damaged or unrecognized data', () => {
  const key = `nive:welcome:${account}`;

  localStorage.setItem(key, '{');
  expect(readCheckpoint(window, account)).toBeNull();

  localStorage.setItem(key, JSON.stringify({ ...defaultCheckpoint(crypto.randomUUID()), limit: '1' }));
  expect(readCheckpoint(window, account)).toBeNull();
});

it('restores older checkpoints with the default six-month horizon', () => {
  const { horizon: _horizon, ...older } = defaultCheckpoint(crypto.randomUUID());

  localStorage.setItem(`nive:welcome:${account}`, JSON.stringify(older));

  expect(readCheckpoint(window, account)).toEqual({ ...older, horizon: '6' });
});
