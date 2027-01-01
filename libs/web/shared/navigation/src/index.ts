export const personalPath =
  /^\/personal(?:\/(?:charts|movements(?:\/(?:detail|edit|add(?:\/(?:expense|income|transfer|import))?))?|accounts(?:\/(?:add|detail))?|budget(?:\/(?:add|detail|carryover|payments))?|goals(?:\/(?:add|detail))?|debts(?:\/(?:add|detail))?|shopping(?:\/(?:add|detail))?|merchants(?:\/(?:add|detail|edit|unlinked))?))?\/?$/;

export const householdPath =
  /^\/household(?:\/(?:expenses(?:\/(?:detail|add|contribution|edit|recurring|copy|charts))?|merchants(?:\/(?:add|detail|edit|unlinked))?|settings(?:\/(?:people|invitations|backup|devices|profile|delete))?))?\/?$/;

const vaultReturnUuid =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

export function safeReturnTo(value: string | null, base: string): string | null {
  if (
    !value ||
    value.includes('\\') ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    return null;
  }

  let path = value;

  if (path.startsWith(base)) {
    path = `/${path.slice(base.length)}`;
  }

  if (!/^\/(?!\/)/.test(path)) {
    return null;
  }

  const pathname = path.split(/[?#]/, 1)[0];

  if (personalPath.test(pathname)) {
    return personalReturn(path);
  }

  if (/^\/vault(?:\/(?:unlock|delete|(?:devices|words)(?:\/unlock)?))?$/.test(pathname)) {
    return vaultReturn(path, pathname);
  }

  if (householdPath.test(pathname)) {
    return householdReturn(path, pathname);
  }

  if (['/welcome/agent', '/welcome'].includes(pathname)) {
    return agentReturn(path, pathname);
  }

  if (pathname === '/household/invite') {
    return path === pathname ? pathname : null;
  }

  if (
    !/^\/(?:home|menu(?:\/(?:security|account|preferences|help))?|household|welcome|account|admin\/observability|vault\/pairing|vault\/passkeys(?:\/create)?|security(?:\/(?:passkeys|password|google|totp|recovery-codes|sessions|devices\/review))?)\/?$/.test(
      pathname,
    )
  ) {
    return null;
  }

  return accountReturn(path, pathname);
}

export function firstPasskeyReturnTo(value: string | null): string | null {
  const direct = safeReturnTo(value, '/');

  if (direct || !value || !/^\/(?:welcome|vault)\?returnTo=/.test(value)) {
    return direct;
  }

  const { pathname, hash, searchParams } = new URL(value, 'https://internal.invalid');
  const target = safeReturnTo(searchParams.get('returnTo'), '/');

  return !hash && searchParams.size === 1 && target ? `${pathname}?${new URLSearchParams({ returnTo: target })}` : null;
}

function personalReturn(path: string): string | null {
  const { pathname, search, searchParams } = new URL(path, 'https://internal.invalid');
  const day = searchParams.get('day');
  const schedule = searchParams.get('schedule');
  const setup = searchParams.get('setup');
  const entry = searchParams.get('entry');
  const queryCount = [day, schedule, setup, entry].filter((value) => value !== null).length;
  const validSetup = setup === null || (/^\/personal\/?$/.test(pathname) && /^(web|choose|local)$/.test(setup));
  const validEntry = entry === null || (setup === 'local' && entry === 'welcome');

  if (
    searchParams.size !== queryCount ||
    (day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day)) ||
    (schedule !== null && !/^(monthly|biweekly|weekly)$/.test(schedule)) ||
    !validSetup ||
    !validEntry
  ) {
    return null;
  }

  return pathname + search;
}

function agentReturn(path: string, pathname: string): string | null {
  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const requestId = searchParams.get('requestId');
  const signIn = searchParams.get('signIn');
  const step = signIn === '1' || signIn === '2' || searchParams.get('join') === '1';

  if (hash || searchParams.size > 1 || (searchParams.size && !step && !vaultReturnUuid.test(requestId ?? ''))) {
    return null;
  }

  return searchParams.size ? `${pathname}?${searchParams}` : pathname;
}

function vaultReturn(path: string, pathname: string): string | null {
  const { hash, searchParams } = new URL(path, 'https://internal.invalid');
  const base = pathname.replace(/\/unlock$/, '');
  const open = searchParams.get('open');

  if (open === 'personal' || open === 'combined') {
    searchParams.delete('open');
  }

  const target = {
    tenantId: searchParams.get('tenantId') ?? '',
    scopeId: searchParams.get('scopeId') ?? '',
    objectId: searchParams.get('objectId') ?? '',
  };

  if (!hash && searchParams.size === 3 && Object.values(target).every((id) => vaultReturnUuid.test(id))) {
    return `${base}?${new URLSearchParams(target)}`;
  }

  if (searchParams.size || pathname === '/vault/unlock') {
    return null;
  }

  return base;
}

function householdReturn(path: string, pathname: string): string | null {
  const { searchParams } = new URL(path, 'https://internal.invalid');

  // Private entry fragments must stay out of the sign-in return query.
  if (!searchParams.size) {
    return pathname;
  }

  const tenantId = searchParams.get('tenantId') ?? '';
  const scopeId = searchParams.get('scopeId') ?? '';
  const backup = searchParams.get('backup');
  const backupRoute = pathname === '/household/settings/backup';
  const invalidBackup = backup !== null && backup !== 'new' && !vaultReturnUuid.test(backup);

  if (
    [tenantId, scopeId].some((id) => !vaultReturnUuid.test(id)) ||
    searchParams.size !== (backup === null ? 2 : 3) ||
    invalidBackup ||
    (backup !== null && !backupRoute)
  ) {
    return null;
  }

  return `${pathname}?${new URLSearchParams({ tenantId, scopeId, ...(backup && { backup }) })}`;
}

function accountReturn(path: string, pathname: string): string | null {
  const url = new URL(path, 'https://internal.invalid');

  if (pathname === '/vault/pairing' && url.searchParams.has('reset')) {
    return pinResetReturn(url);
  }

  if (['/security', '/vault/pairing'].includes(pathname) && url.searchParams.get('sample') === 'vault-backup') {
    return pairingReturn(url, pathname);
  }

  if (
    url.search &&
    !(
      pathname === '/security/devices/review' &&
      url.searchParams.size === 1 &&
      /^[a-f0-9-]{36}$/.test(url.searchParams.get('requestId') ?? '')
    )
  ) {
    return null;
  }

  return pathname + url.search;
}

function pairingReturn(url: URL, pathname: string): string | null {
  const keys = ['tenantId', 'scopeId', 'objectId'];

  if (url.searchParams.has('requestId')) {
    keys.push('requestId');
  }

  const kind = url.searchParams.get('kind');
  const expected = keys.length + (kind === 'family' ? 2 : 1);

  const publicFragment =
    pathname === '/vault/pairing' && ['#vault-local-methods', '#12-words', '#another-browser'].includes(url.hash);

  return (!url.hash || publicFragment) &&
    (kind === null || kind === 'family') &&
    url.searchParams.size === expected &&
    keys.every((key) => vaultReturnUuid.test(url.searchParams.get(key) ?? ''))
    ? pathname + url.search + url.hash
    : null;
}

function pinResetReturn(url: URL): string | null {
  const { searchParams } = url;
  const kind = searchParams.get('kind');
  const from = searchParams.get('from');
  const expected = kind || from ? 6 : 5;
  const invalidKind = kind !== null && kind !== 'family';
  const invalidSource = from !== null && (!['personal', 'home'].includes(from) || kind !== null);
  const identifiers = ['tenantId', 'scopeId', 'objectId'];

  if (
    url.hash ||
    searchParams.get('sample') !== 'vault-backup' ||
    searchParams.get('reset') !== 'pin' ||
    invalidKind ||
    invalidSource ||
    searchParams.size !== expected ||
    identifiers.some((key) => !vaultReturnUuid.test(searchParams.get(key) ?? ''))
  ) {
    return null;
  }

  return url.pathname + url.search;
}
