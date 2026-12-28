export function webOrigin(document: Document, name: 'site-origin' | 'runtime-origin') {
  return document.querySelector?.<HTMLMetaElement>(`meta[name="web-${name}"]`)?.content;
}
