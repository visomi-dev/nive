import { EventEmitter } from 'node:events';

import { expect, it, vi } from 'vitest';

import { createApp } from '../app';

import { startVaultHistoryCleanup } from './vault-history-cleanup';
import { vaultHistoryCleanupEnabled } from './vault-history-switch';

it('defaults to off and fails application composition for invalid values', () => {
  try {
    vi.stubEnv('VAULT_HISTORY_CLEANUP', undefined);
    expect(vaultHistoryCleanupEnabled()).toBe(false);
    expect(vaultHistoryCleanupEnabled('on')).toBe(true);
    vi.stubEnv('VAULT_HISTORY_CLEANUP', '');
    expect(() => createApp()).toThrow('VAULT_HISTORY_CLEANUP must be off or on');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('leaves the off runner inert and requires configured resources for the on runner', () => {
  const connect = vi.fn();
  const query = vi.fn();
  const remove = vi.fn();
  const report = vi.fn();
  const database = { pool: { connect, query } } as unknown as NonNullable<
    Parameters<typeof startVaultHistoryCleanup>[1]
  >;
  const objects = { put: vi.fn(), get: vi.fn(), delete: remove, close: vi.fn() };

  vi.useFakeTimers();

  try {
    expect(startVaultHistoryCleanup(false, database, objects, report)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(() => startVaultHistoryCleanup(true, undefined, objects, report)).toThrow(
      'vault_history_cleanup_unavailable',
    );
    expect(() => startVaultHistoryCleanup(true, database, undefined, report)).toThrow(
      'vault_history_cleanup_unavailable',
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])('settles a failed connection when stopping: %s', async (stopBeforeFailure) => {
  let reject!: (error: Error) => void;
  const connect = new Promise<never>((_resolve, fail) => {
    reject = fail;
  });
  const db = { pool: { connect: () => connect } } as unknown as NonNullable<
    Parameters<typeof startVaultHistoryCleanup>[1]
  >;
  const objects = { put: vi.fn(), get: vi.fn(), delete: vi.fn(), close: vi.fn() };
  const report = vi.fn();
  const runner = startVaultHistoryCleanup(true, db, objects, report)!;
  const stopping = stopBeforeFailure ? runner.stop() : undefined;

  reject(new Error('synthetic_connection_failure'));

  if (stopBeforeFailure) {
    await stopping;

    expect(report).not.toHaveBeenCalled();
  } else {
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ failures: 1 })));

    await runner.stop();
  }
});

it('releases leadership when its database session ends', async () => {
  let answer!: (result: { rows: { acquired: boolean }[] }) => void;
  const response = new Promise<{ rows: { acquired: boolean }[] }>((resolve) => {
    answer = resolve;
  });
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(() => response),
    release: vi.fn(),
  });
  const connect = vi.fn().mockResolvedValueOnce(client);
  const database = { pool: { connect } } as unknown as NonNullable<Parameters<typeof startVaultHistoryCleanup>[1]>;
  const objects = { put: vi.fn(), get: vi.fn(), delete: vi.fn(), close: vi.fn() };
  const report = vi.fn();
  const runner = startVaultHistoryCleanup(true, database, objects, report)!;

  try {
    await vi.waitFor(() => expect(client.query).toHaveBeenCalledOnce());

    client.emit('end');
    answer({ rows: [{ acquired: true }] });

    await vi.waitFor(() => expect(client.release).toHaveBeenCalledWith(true));

    expect(report).not.toHaveBeenCalled();
  } finally {
    await runner.stop();
  }
});
