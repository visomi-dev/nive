export function webSurface(document: Document): string | undefined {
  return webOrigin(document, 'surface');
}

export function webOrigin(
  document: Document,
  name: 'surface' | 'passkey-entry' | 'site-origin' | 'auth-origin' | 'app-origin' | 'vault-origin',
) {
  return document.querySelector?.<HTMLMetaElement>(`meta[name="web-${name}"]`)?.content;
}
