import { expect, it, vi } from 'vitest';

import { sessionLoss } from './session-loss';

it('reports a transition to sign-in once, including after a reload', () => {
  const report = vi.fn();

  sessionStorage.clear();
  const create = () =>
    sessionLoss(
      () => sessionStorage,
      () => true,
      report,
    );
  const original = create();

  original.signIn();
  expect(report).not.toHaveBeenCalled();
  original.session(true);

  const hydrated = create();

  hydrated.session(false);
  hydrated.signIn();
  hydrated.signIn();
  expect(report).toHaveBeenCalledOnce();
});

it('clears an explicit logout and forgets activity on consent revocation', () => {
  const report = vi.fn();

  sessionStorage.clear();
  let allowed = true;
  const create = () =>
    sessionLoss(
      () => sessionStorage,
      () => allowed,
      report,
    );
  const marker = create();

  marker.session(true);
  marker.logout();
  create().signIn();

  marker.session(true);
  marker.session(false);
  allowed = false;
  marker.refresh();
  allowed = true;
  create().signIn();

  expect(report).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});
