const key = 'visomi:session-was-authenticated';

export function sessionLoss(storage: () => Storage, allowed: () => boolean, report: () => void) {
  let remembered = false;
  let authenticated = false;

  function update(value: boolean): void {
    remembered = value;

    try {
      if (value) {
        storage().setItem(key, '1');
      } else {
        storage().removeItem(key);
      }
    } catch {
      // The in-memory marker still supports same-document navigation.
    }
  }

  try {
    remembered = allowed() && storage().getItem(key) === '1';
  } catch {
    // Storage access may be disabled.
  }

  function refresh(): void {
    if (!allowed()) {
      update(false);
    } else if (authenticated) {
      update(true);
    }
  }

  refresh();

  return {
    session(active: boolean): void {
      authenticated = active;
      refresh();
    },
    refresh,
    logout(): void {
      authenticated = false;
      update(false);
    },
    signIn(): void {
      authenticated = false;

      if (remembered && allowed()) {
        report();
      }

      update(false);
    },
  };
}
