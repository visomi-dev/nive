export const offlineEligibilityKey = 'nive:offline-eligibility';
const maxAge = 30 * 24 * 60 * 60_000;

export class OfflineEligibility {
  constructor(
    private readonly view: Window | null,
    readonly key = offlineEligibilityKey,
  ) {}

  read(): { ownerId: string; expiresAt: number } | undefined {
    try {
      const raw = this.view?.localStorage.getItem(this.key);

      if (!raw) {
        return undefined;
      }

      const { ownerId, confirmedAt } = JSON.parse(raw) as { ownerId?: unknown; confirmedAt?: unknown };
      const now = Date.now();

      if (
        typeof ownerId === 'string' &&
        ownerId.length > 0 &&
        typeof confirmedAt === 'number' &&
        Number.isSafeInteger(confirmedAt) &&
        confirmedAt <= now &&
        confirmedAt + maxAge > now
      ) {
        return { ownerId, expiresAt: confirmedAt + maxAge };
      }
    } catch {
      // Invalid data and unavailable storage both deny offline access.
    }

    this.update();

    return undefined;
  }

  update(ownerId?: string): void {
    try {
      if (ownerId) {
        this.view?.localStorage.setItem(this.key, JSON.stringify({ ownerId, confirmedAt: Date.now() }));
      } else {
        this.view?.localStorage.removeItem(this.key);
      }
    } catch {
      // Sign-in still works when the browser denies local storage.
    }
  }
}
