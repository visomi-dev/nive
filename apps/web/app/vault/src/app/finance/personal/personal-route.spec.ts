import { UrlSegment, UrlSegmentGroup } from '@angular/router';
import { safeReturnTo } from '@nive/web-angular/auth/session/navigation';
import { rememberWorkspaceFragment, takeWorkspaceReturn } from '@nive/web-angular/auth/session/workspace-return';

import { formatLedgerMoney } from './ledger-view';
import { topicMatcher } from './personal-route';

const accountId = '10000000-0000-4000-8000-000000000001';
const accountSegments = (view: string) => ['accounts', view].map((path) => new UrlSegment(path, {}));

describe('Personal links', () => {
  it('keeps topic links and their allowed search parameters when a session expires', () => {
    const path = '/personal/budget/detail?day=2026-12-16&schedule=biweekly';

    expect(
      safeReturnTo(`/es${path}#${encodeURIComponent(JSON.stringify([accountId, 'Synthetic category']))}`, '/es/'),
    ).toBe(path);

    expect(safeReturnTo('/es/personal/unknown', '/es/')).toBeNull();
    expect(safeReturnTo(`/es/personal/accounts/${accountId}`, '/es/')).toBeNull();
    expect(safeReturnTo(`/es/personal/accounts/detail?id=${accountId}`, '/es/')).toBeNull();
  });

  it('keeps return fragments in the browser tab while allowing public guided entry parameters', () => {
    const path = '/personal?setup=local&entry=welcome#personal-import';
    const detail = `/personal/accounts/detail#${accountId}`;

    rememberWorkspaceFragment(window, detail);

    expect(safeReturnTo(detail, '/es/')).toBe('/personal/accounts/detail');
    expect(takeWorkspaceReturn(window, '/personal/accounts/detail')).toBe(detail);
    expect(takeWorkspaceReturn(window, '/personal/accounts/detail')).toBeUndefined();
    expect(safeReturnTo(`/es${path}`, '/es/')).toBe('/personal?setup=local&entry=welcome');
    expect(safeReturnTo('/personal?entry=welcome#personal-import', '/es/')).toBeNull();
    expect(safeReturnTo('/personal/movements?setup=web', '/es/')).toBeNull();
    expect(safeReturnTo('/es/menu/preferences', '/es/')).toBe('/menu/preferences');
  });

  it('restores a detail when handoff reorders its public parameters', () => {
    const route = '/personal/movements/detail';
    const detail = `${route}?schedule=monthly&day=2026-12-24#${accountId}`;

    rememberWorkspaceFragment(window, detail);

    expect(takeWorkspaceReturn(window, `${route}?day=2026-12-24&schedule=monthly`)).toBe(detail);
  });

  it.each(['personal', 'household'])('keeps merchant detail fragments in the browser tab for %s', (space) => {
    const path = `/${space}/merchants/detail`;
    const address = `${path}#${accountId}`;

    rememberWorkspaceFragment(window, address);

    expect(safeReturnTo(address, '/')).toBe(path);
    expect(takeWorkspaceReturn(window, path)).toBe(address);
    expect(safeReturnTo(`/${space}/merchants/${accountId}`, '/')).toBeNull();
    expect(safeReturnTo(`${path}?id=${accountId}`, '/')).toBeNull();
  });

  it('matches only fixed topic routes', () => {
    const match = topicMatcher('accounts', ['detail']);

    expect(match(accountSegments('detail'), new UrlSegmentGroup([], {}), {})).toMatchObject({
      posParams: { view: { path: 'detail' } },
    });

    expect(match(accountSegments(accountId), new UrlSegmentGroup([], {}), {})).toBeNull();
  });
});

describe('Personal amounts', () => {
  it('shows only significant cents in summaries', () => {
    expect(formatLedgerMoney('435000', 'MXN', 'es', 'own', true)).toBe('$4,350');
    expect(formatLedgerMoney('435050', 'MXN', 'es', 'own', true)).toBe('$4,350.50');
    expect(formatLedgerMoney('435000', 'MXN', 'es', 'own')).toBe('$4,350.00');
  });

  it('identifies other currencies and keeps codes for mixed totals', () => {
    expect(formatLedgerMoney('435000', 'USD', 'en-US', 'own', true)).toBe('$4,350');
    expect(formatLedgerMoney('435000', 'MXN', 'en-US', 'code', true)).toMatch(/^MXN\s4,350$/);
    expect(formatLedgerMoney('4350251', 'KWD', 'en-US', 'own', true)).toMatch(/^KWD\s4,350\.251$/);
  });
});
