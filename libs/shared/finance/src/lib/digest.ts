export async function sha256(value: string | ArrayBuffer): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bytes);

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function canonicalFinanceInput(value: unknown): string {
  return JSON.stringify(value, (_key: string, entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }

    return Object.fromEntries(
      Object.entries(entry).sort(([left], [right]) => {
        if (left === right) {
          return 0;
        }

        return left < right ? -1 : 1;
      }),
    );
  });
}

// Escape control and directional characters in terminal and dialog review.
export function safeTerminalText(value: string): string {
  return value.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    character
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  );
}

export const reviewLine = (value: unknown) => safeTerminalText(JSON.stringify(value));
