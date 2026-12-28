export function vaultDocument(path: string): boolean {
  return /^\/(?:en|es)\/(?:home|personal(?:\/(?:movements(?:\/(?:detail|edit|add(?:\/(?:expense|income|transfer|import))?))?|accounts(?:\/(?:add|detail))?|budget(?:\/(?:add|detail|carryover|payments))?|goals(?:\/(?:add|detail))?|debts(?:\/(?:add|detail))?|shopping(?:\/(?:add|detail))?))?|menu(?:\/(?:security|account|preferences|help))?|household(?:\/(?:invite|expenses(?:\/(?:detail|add|contribution|edit|recurring|copy))?|settings(?:\/(?:people|invitations|backup|devices|profile|delete))?))?|welcome(?:\/agent)?|vault(?:\/(?:unlock|pairing|change-proof|google-confirm|passkeys(?:\/create)?|delete|(?:devices|words)(?:\/unlock)?))?)\/?$/.test(
    path,
  );
}

export function vaultDocumentReturn(value: string): string {
  const [path] = value.split(/[?#]/, 1);

  if (/^\/(?:en|es)\/vault\/passkeys\/create\/?$/.test(path)) {
    return path;
  }

  if (/^\/(?:en|es)\/household(?=\/|$)/.test(path) && vaultDocument(path)) {
    return householdDocumentReturn(value, path);
  }

  if (/^\/(?:en|es)\/vault\/(?:delete|(?:devices|words)(?:\/unlock)?)$/.test(path)) {
    const { searchParams } = new URL(value, 'https://internal.invalid');
    const query = new URLSearchParams();
    const keys = ['tenantId', 'scopeId', 'objectId'];
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

    if (!path.endsWith('/delete') && keys.every((key) => uuid.test(searchParams.get(key) ?? ''))) {
      for (const key of keys) {
        query.set(key, searchParams.get(key)!);
      }
    }

    return query.size ? `${path}?${query}` : path;
  }

  return personalDocumentReturn(value, path);
}

function personalDocumentReturn(value: string, path: string): string {
  const index = /^\/(?:en|es)\/personal(?=\/|$)/.exec(path)?.[0];

  if (!index) {
    return value;
  }

  if (!vaultDocument(path)) {
    return '';
  }

  const { searchParams } = new URL(value, 'https://internal.invalid');
  const query = new URLSearchParams();
  const day = searchParams.get('day') ?? '';
  const schedule = searchParams.get('schedule') ?? '';
  const setup = searchParams.get('setup') ?? '';

  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    query.set('day', day);
  }

  if (/^(monthly|biweekly|weekly)$/.test(schedule)) {
    query.set('schedule', schedule);
  }

  if ((path === index || path === `${index}/`) && /^(choose|local|web)$/.test(setup)) {
    query.set('setup', setup);

    if (setup === 'local' && searchParams.get('entry') === 'welcome') {
      query.set('entry', 'welcome');
    }
  }

  return query.size ? `${path}?${query}` : path;
}

function householdDocumentReturn(value: string, path: string): string {
  const { searchParams } = new URL(value, 'https://internal.invalid');
  const scopeId = searchParams.get('scopeId') ?? '';
  const tenantId = searchParams.get('tenantId') ?? '';
  const backup = searchParams.get('backup') ?? '';
  const identifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

  if (/\/household\/invite\/?$/.test(path) || !identifier.test(tenantId) || !identifier.test(scopeId)) {
    return path;
  }

  const query = new URLSearchParams({ tenantId, scopeId });

  if (/\/household\/settings\/backup\/?$/.test(path) && (backup === 'new' || identifier.test(backup))) {
    query.set('backup', backup);
  }

  return `${path}?${query}`;
}

export function publicVaultFragment(path: string, fragment: string): boolean {
  return (
    /^\/(?:en|es)\/vault\/pairing$/.test(path) &&
    ['#vault-local-methods', '#12-words', '#another-browser'].includes(fragment)
  );
}
