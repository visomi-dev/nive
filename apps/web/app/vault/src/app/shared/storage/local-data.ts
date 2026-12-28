// Increase only for an approved destructive cutover, with an explicit inventory of retired names.
// Update the generation in app-shell-worker.js at the same time.
export const localDataGeneration = 1;

export function vaultStorageKey(key: string): string {
  return `nive:g${localDataGeneration}:${key}`;
}
