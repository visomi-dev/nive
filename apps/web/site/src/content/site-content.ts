import type { SiteLocale } from './site';

type SiteCopy = {
  description: string;
  eyebrow: string;
  headline: string;
  hero: string;
  socialImageAlt: string;
  title: string;
};

const siteContent: Record<SiteLocale, SiteCopy> = {
  es: {
    eyebrow: 'Gastos, deudas y ahorro en un plan',
    headline: 'Decide a dónde va tu dinero antes de que se acabe.',
    title: 'Nive: presupuesto por quincena, semana o mes',
    description:
      'Arma gratis tu presupuesto por quincena, semana o mes, ve cuánto te queda en cada categoría y haz un plan para tus deudas y tu ahorro. Sin dar la contraseña de tu banco.',
    hero: 'Reparte tu quincena entre gastos, deudas y ahorro, y ve qué tarjeta conviene pagar primero.',
    socialImageAlt:
      'Nive: Decide a dónde va tu dinero antes de que se acabe. Una quincena de ejemplo en pesos mexicanos se reparte entre gastos, deudas y ahorro.',
  },
  en: {
    eyebrow: 'Spending, debt and savings in one plan',
    headline: 'Decide where your money goes before it runs out.',
    title: 'Nive: budget by paycheck, week or month',
    description:
      'Make a free weekly, twice-monthly or monthly budget. See what’s left in each category and make a plan for debt and savings without sharing your bank password.',
    hero: 'Split each paycheck between spending, debt and savings, and see which card to pay off first.',
    socialImageAlt:
      'Nive: Decide where your money goes before it runs out. An example paycheck in Mexican pesos is split between spending, debt and savings.',
  },
};

export function getSiteContent(locale: SiteLocale): SiteCopy {
  return siteContent[locale];
}
