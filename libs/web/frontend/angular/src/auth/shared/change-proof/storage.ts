export const changeProofStorageKey = 'nive.change-proof';

export function clearChangeProofStorage(view: Window | null): void {
  try {
    view?.sessionStorage.removeItem(changeProofStorageKey);
  } catch {
    // In-page confirmation also works without session storage.
  }
}
