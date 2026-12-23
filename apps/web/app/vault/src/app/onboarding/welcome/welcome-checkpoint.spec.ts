import { defaultCheckpoint, openWelcomeCheckpoint, readCheckpoint, writeCheckpoint } from './welcome-checkpoint';

const account = 'synthetic-account';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

it('isolates accounts and writes only step, preset choices, and distinct opaque request IDs', () => {
  const draft = {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'import' as const,
    method: 'import' as const,
    pin: '012345',
    file: 'synthetic',
    rows: ['synthetic row'],
    savingsAmount: '6789.50',
    debtReview: { openingMinor: '-50000', rate: 24 },
  };

  writeCheckpoint(window, account, draft);

  const {
    pin: _pin,
    file: _file,
    rows: _rows,
    savingsAmount: _savingsAmount,
    debtReview: _debtReview,
    ...presets
  } = draft;

  expect(presets.importId).not.toBe(presets.saveId);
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

  const draft = defaultCheckpoint(crypto.randomUUID());

  localStorage.setItem(key, JSON.stringify({ ...draft, importId: draft.saveId }));
  expect(readCheckpoint(window, account)).toBeNull();
});

it('defaults a checkpoint without a pay schedule to monthly and preserves its current step', () => {
  const { period: _period, ...older } = defaultCheckpoint(crypto.randomUUID());
  const draft = { ...older, step: 'budget' };

  localStorage.setItem(`nive:welcome:${account}`, JSON.stringify(draft));

  expect(readCheckpoint(window, account)).toEqual({ ...draft, period: 'monthly' });
});

it('restores older checkpoints with the default six-month horizon', () => {
  const { horizon: _horizon, ...older } = defaultCheckpoint(crypto.randomUUID());

  localStorage.setItem(`nive:welcome:${account}`, JSON.stringify(older));

  expect(readCheckpoint(window, account)).toEqual({ ...older, horizon: '6' });
});

it('adds an import ID once when resuming a checkpoint from before import IDs were stored', () => {
  const { importId: _importId, ...older } = defaultCheckpoint(crypto.randomUUID());

  localStorage.setItem(`nive:welcome:${account}`, JSON.stringify({ ...older, step: 'import', method: 'import' }));

  const migrated = readCheckpoint(window, account);

  expect(migrated).toMatchObject({ saveId: older.saveId, step: 'import', method: 'import' });
  expect(migrated?.importId).not.toBe(older.saveId);
  expect(readCheckpoint(window, account)).toEqual(migrated);
});

it.each([
  ['shape', 'saving', 'agent', 'create'],
  ['shape', 'saving', 'web', 'savings-amount'],
  ['shape', 'debt', 'web', 'debt-type'],
  ['shape', 'spend', 'web', 'budget'],
  ['shape', 'spend', 'import', 'create'],
  ['secure', 'saving', 'web', 'create'],
  ['secure', 'spend', 'agent', 'household-question'],
  ['agent', 'saving', 'agent', 'create'],
  ['agent-plan', 'saving', 'agent', 'agent-plan'],
  ['import', 'saving', 'import', 'import'],
  ['achievement', 'saving', 'web', 'household-question'],
  ['achievement', 'saving', 'agent', 'household-question'],
  ['achievement', 'debt', 'agent', 'agent-plan'],
] as const)('migrates %s for %s × %s to %s', (step, goal, method, next) => {
  const { version: _version, vaultCreated: _vaultCreated, ...old } = defaultCheckpoint(crypto.randomUUID());
  const older = { ...old, step, method, goal, horizon: '3', security: 'pin' };
  const key = `nive:welcome:${account}`;

  localStorage.setItem(key, JSON.stringify(older));

  expect(readCheckpoint(window, account)).toMatchObject({ ...older, version: 2, step: next });
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(readCheckpoint(window, account));
});

it('recovers a checkpoint whose step belongs to another branch', () => {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), step: 'agent-plan' as const };

  writeCheckpoint(window, account, draft);

  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'period' });
});

it('starts at vault creation from the Household menu for a new account', () => {
  expect(openWelcomeCheckpoint(null, '/household')).toMatchObject({
    goal: 'spend',
    step: 'create',
    entry: 'household',
    household: 'yes',
    returnTo: '/household',
  });

  expect(openWelcomeCheckpoint(null, 'https://example.test/household')).toMatchObject({ goal: 'spend', step: 'plan' });
});

it.each(['goal', 'create', 'household', 'household-invite', 'done'])(
  'migrates an old Household draft at %s',
  (step) => {
    const draft = { ...defaultCheckpoint(crypto.randomUUID()), goal: 'household', step };
    const key = `nive:welcome:${account}`;

    localStorage.setItem(key, JSON.stringify(draft));

    const migrated = readCheckpoint(window, account);

    expect(migrated).toEqual({
      ...draft,
      goal: 'spend',
      step: 'household-question',
      entry: 'household',
      household: 'yes',
    });

    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(migrated);
  },
);

it('resumes the expense step without storing household details', () => {
  const draft = {
    ...openWelcomeCheckpoint(null, '/household'),
    step: 'household-bring' as const,
    bringExpenses: true,
    vaultCreated: true,
  };

  writeCheckpoint(window, account, { ...draft, ...{ householdName: 'Synthetic home' } });

  expect(openWelcomeCheckpoint(readCheckpoint(window, account), '/household')).toEqual(draft);
});
