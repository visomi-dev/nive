import {
  chooseWelcomeBranch,
  defaultCheckpoint,
  openWelcomeCheckpoint,
  readCheckpoint,
  writeCheckpoint,
} from './welcome-checkpoint';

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
  ['secure', 'spend', 'agent', 'done'],
  ['agent', 'saving', 'agent', 'create'],
  ['agent-plan', 'saving', 'agent', 'agent-plan'],
  ['import', 'saving', 'import', 'import'],
  ['achievement', 'saving', 'web', 'done'],
  ['achievement', 'saving', 'agent', 'done'],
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

  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'method' });
});

it('starts the Household branch at its first pending step from the allowlisted destination', () => {
  expect(openWelcomeCheckpoint(null, '/household')).toMatchObject({
    goal: 'household',
    step: 'create',
    returnTo: '/household',
  });

  expect(openWelcomeCheckpoint(null, 'https://example.test/household')).toMatchObject({ goal: 'spend', step: 'goal' });
});

it('preselects Household when an older checkpoint only saved its return destination', () => {
  const saved = { ...defaultCheckpoint(crypto.randomUUID()), returnTo: '/household' };

  expect(openWelcomeCheckpoint(saved, '/household')).toMatchObject({ goal: 'household', step: 'create' });
});

it('advances a selected goal on the first direct entry and resumes a deliberate Back on reload', () => {
  const selected = { ...defaultCheckpoint(crypto.randomUUID()), goal: 'household' as const };
  const started = openWelcomeCheckpoint(selected, '/household');
  const backed = { ...started, step: 'goal' as const };

  expect(started).toMatchObject({ step: 'create', saveId: selected.saveId, entry: 'household' });
  expect(openWelcomeCheckpoint(backed, '/household')).toBe(backed);
});

it('resumes the Household invitation step without resetting the checkpoint or storing profile details', () => {
  const started = openWelcomeCheckpoint(null, '/household');
  const draft = { ...started, step: 'household-invite' as const, vaultCreated: true };

  writeCheckpoint(window, account, { ...draft, ...{ householdName: 'Synthetic home' } });

  expect(openWelcomeCheckpoint(readCheckpoint(window, account), '/household')).toEqual(draft);
  expect(openWelcomeCheckpoint(readCheckpoint(window, account), null)).toEqual(draft);
});

it('keeps an explicit change of goal after entering from Household, while discarding the branch IDs', () => {
  const started = openWelcomeCheckpoint(null, '/household');
  const choice = chooseWelcomeBranch({ ...started, step: 'goal', vaultCreated: true }, { goal: 'debt', method: 'web' });

  expect(choice.saveId).not.toBe(started.saveId);
  expect(openWelcomeCheckpoint(choice, '/household')).toEqual(choice);
  expect(choice).toMatchObject({ goal: 'debt', step: 'goal', vaultCreated: true });
});
