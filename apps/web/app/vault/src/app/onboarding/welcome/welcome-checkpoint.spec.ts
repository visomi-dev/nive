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
  expect(JSON.parse(localStorage.getItem(`nive:g1:nive:welcome:${account}`)!)).toEqual(presets);
  expect(readCheckpoint(window, account)).toEqual(presets);
  expect(readCheckpoint(window, 'other-account')).toBeNull();
  writeCheckpoint(window, account, null);
  expect(readCheckpoint(window, account)).toBeNull();
});

it('ignores damaged or unrecognized data', () => {
  const key = `nive:g1:nive:welcome:${account}`;

  localStorage.setItem(key, '{');
  expect(readCheckpoint(window, account)).toBeNull();

  localStorage.setItem(key, JSON.stringify({ ...defaultCheckpoint(crypto.randomUUID()), limit: '1' }));
  expect(readCheckpoint(window, account)).toBeNull();

  const draft = defaultCheckpoint(crypto.randomUUID());

  localStorage.setItem(key, JSON.stringify({ ...draft, importId: draft.saveId }));
  expect(readCheckpoint(window, account)).toBeNull();

  const { version: _version, ...unversioned } = draft;

  for (const invalid of [unversioned, { ...draft, goal: 'household' }, { ...draft, step: 'done' }]) {
    const value = JSON.stringify(invalid);

    localStorage.setItem(key, value);
    expect(readCheckpoint(window, account)).toBeNull();
    expect(localStorage.getItem(key)).toBe(value);
  }
});

it('uses the version 2 defaults for a saved checkpoint', () => {
  const {
    period: _period,
    horizon: _horizon,
    debtType: _debtType,
    vaultCreated: _vaultCreated,
    ...saved
  } = defaultCheckpoint(crypto.randomUUID());

  localStorage.setItem(`nive:g1:nive:welcome:${account}`, JSON.stringify(saved));

  expect(readCheckpoint(window, account)).toEqual({
    ...saved,
    period: 'monthly',
    horizon: '6',
    debtType: 'credit_card',
    vaultCreated: false,
  });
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
