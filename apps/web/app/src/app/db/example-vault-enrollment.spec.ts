import { VaultError } from '@visomi-stack/shared-db';

import { openWithBindingRefresh } from './example-vault-enrollment';

it.each(['current', 'refresh'])('keeps the original open failure when %s also throws', async (failure) => {
  const original = new VaultError('unsupported-prf');
  const secondary = new VaultError('stale-operation');
  const current = vi.fn();
  const refresh = vi.fn().mockResolvedValue(undefined);
  const unsupported = vi.fn();

  if (failure === 'current') {
    current.mockImplementation(() => {
      throw secondary;
    });
  } else {
    refresh.mockRejectedValue(secondary);
  }

  await expect(openWithBindingRefresh(vi.fn().mockRejectedValue(original), refresh, current, unsupported)).rejects.toBe(
    original,
  );

  if (failure === 'refresh') {
    expect(unsupported).toHaveBeenCalledOnce();
  }
});
