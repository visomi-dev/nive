import type { VaultPasskeyUse } from '@visomi-stack/shared-db';

const inputs: Record<VaultPasskeyUse, string> = {
  personal: 'nive.vault.prf.personal.v1',
  household: 'nive.vault.prf.household.v1',
};

export type VaultPrfUses = readonly [VaultPasskeyUse, VaultPasskeyUse?];

export function vaultPrfInputs([first, second]: VaultPrfUses): AuthenticationExtensionsPRFValues {
  const encoder = new TextEncoder();

  return {
    first: encoder.encode(inputs[first]),
    ...(second && { second: encoder.encode(inputs[second]) }),
  };
}

function bytes(value?: BufferSource): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }

  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  return undefined;
}

function sameOutputs(first?: Uint8Array, second?: Uint8Array): boolean {
  return (
    first?.byteLength === 32 && second?.byteLength === 32 && first.every((value, index) => value === second[index])
  );
}

/** Copy only valid outputs for requested uses and erase the browser's result buffers. */
export function takeVaultPrfResults(
  extensions: AuthenticationExtensionsClientOutputs,
  uses?: VaultPrfUses,
): Partial<Record<VaultPasskeyUse, Uint8Array<ArrayBuffer>>> {
  const results = extensions.prf?.results;
  const first = bytes(results?.first);
  const second = bytes(results?.second);

  try {
    if (!uses) {
      return {};
    }

    const [firstUse, secondUse] = uses;
    const validFirst = first?.byteLength === 32;
    const validSecond = second?.byteLength === 32;

    if (secondUse && sameOutputs(first, second)) {
      return {};
    }

    return {
      ...(validFirst && { [firstUse]: Uint8Array.from(first) }),
      ...(secondUse && validSecond && { [secondUse]: Uint8Array.from(second) }),
    };
  } finally {
    first?.fill(0);
    second?.fill(0);
  }
}
