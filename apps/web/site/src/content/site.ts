import { en } from './en';
import { es } from './es';

export type SiteLocale = 'en' | 'es';
export type SitePage = 'home' | 'help' | 'architecture' | 'docs' | 'ui' | 'foundations' | 'privacy' | 'terms';

export const repositoryUrl = 'https://github.com/visomi-dev/nive';
const paths: Record<SitePage, string> = {
  home: '',
  help: 'help/',
  architecture: 'architecture/',
  docs: 'docs/',
  ui: 'ui/',
  foundations: 'foundations/',
  privacy: 'privacy/',
  terms: 'terms/',
};

export function sitePath(locale: SiteLocale, page: SitePage): string {
  return `/${locale}/${paths[page]}`;
}

export function applicationPath(locale: SiteLocale, locals: object, action: 'sign-in' | 'sign-up' = 'sign-in'): string {
  const origin =
    'vaultOrigin' in locals && typeof locals.vaultOrigin === 'string'
      ? locals.vaultOrigin
      : (import.meta.env.VAULT_ORIGIN ?? process.env.VAULT_ORIGIN ?? 'http://vault.nive.localhost:8080');

  return new URL(`/${locale}/passkey/${action}`, origin).href;
}

export function isSiteLocale(value: string | undefined): value is SiteLocale {
  return value === 'en' || value === 'es';
}

export const siteCopy = { en, es } as const;
