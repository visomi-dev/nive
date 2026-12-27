const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function validProductionVaultOrigins(vault: URL, auth?: URL, app?: URL): boolean {
  const [surface, ...parent] = vault.hostname.split('.');

  if (surface !== 'vault' || !parent.length || parent.some((label) => !dnsLabel.test(label))) {
    return false;
  }

  const { protocol, port } = vault;

  if (protocol !== 'https:' && (protocol !== 'http:' || !vault.hostname.endsWith('.localhost'))) {
    return false;
  }

  if (auth === undefined && app === undefined) {
    return true;
  }

  const suffix = parent.join('.') + (port ? `:${port}` : '');

  return auth?.origin === `${protocol}//auth.${suffix}` && app?.origin === `${protocol}//app.${suffix}`;
}
