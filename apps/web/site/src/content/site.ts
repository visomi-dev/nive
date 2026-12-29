import { en } from './en';
import { es } from './es';

export const siteLocales = ['en', 'es'] as const;
export type SiteLocale = (typeof siteLocales)[number];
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

export function applicationPath(locale: SiteLocale, action: 'sign-in' | 'sign-up' = 'sign-in'): string {
  return `/app/${locale}/passkey/${action}`;
}

export function isSiteLocale(value: string | undefined): value is SiteLocale {
  return value === 'en' || value === 'es';
}

export const siteCopy = { en, es } as const;
