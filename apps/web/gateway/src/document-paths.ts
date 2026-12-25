export function vaultDocument(path: string): boolean {
  return /^\/(?:en|es)\/(?:home|personal(?:\/(?:movements(?:\/(?:detail|edit|add(?:\/(?:expense|income|transfer|import))?))?|accounts(?:\/(?:add|detail))?|budget(?:\/(?:add|detail|carryover|payments))?|goals(?:\/(?:add|detail))?|debts(?:\/(?:add|detail))?|shopping(?:\/(?:add|detail))?))?|menu(?:\/(?:security|account|preferences|help))?|household(?:\/invite)?|welcome(?:\/agent)?|vault(?:\/(?:unlock|pairing|passkeys|onboarding))?)\/?$/.test(
    path,
  );
}

export function personalDocumentReturn(value: string): string {
  const [path] = value.split(/[?#]/, 1);
  const index = /^\/(?:en|es)\/personal(?=\/|$)/.exec(path)?.[0];

  if (!index) {
    return value;
  }

  if (!vaultDocument(path)) {
    return index;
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
