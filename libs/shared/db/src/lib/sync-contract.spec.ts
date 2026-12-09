import { describe, expect, it } from 'vitest';

import { selectSyncProtocol, syncProtocol, syncProtocolOfferSchema } from './sync-contract';

describe('sync protocol selection', () => {
  it('selects the highest version offered by both peers regardless of order', () => {
    expect(selectSyncProtocol([2, 1, 5, 3], { supported: [4, 1, 3, 2], minimum: 1 })).toBe(3);
    expect(selectSyncProtocol([2, 1], syncProtocol)).toBe(1);
  });

  it('returns no selection when the peers have no version in common', () => {
    expect(selectSyncProtocol([2, 3], syncProtocol)).toBeUndefined();
  });

  it('excludes versions below the local minimum', () => {
    const policy = { supported: [1, 2, 3], minimum: 2 };

    expect(selectSyncProtocol([1], policy)).toBeUndefined();
    expect(selectSyncProtocol([1, 2], policy)).toBe(2);
  });

  it.each(
    [undefined, null, '1', [], [0], [1.5], ['1'], Array.from({ length: 17 }, () => 1)].map((offer) => ({ offer })),
  )('rejects the malformed offer $offer', ({ offer }) => {
    expect(syncProtocolOfferSchema.safeParse(offer).success).toBe(false);
  });
});
