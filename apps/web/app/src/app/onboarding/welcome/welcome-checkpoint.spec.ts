import { defaultCheckpoint, readCheckpoint, writeCheckpoint } from './welcome-checkpoint';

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
