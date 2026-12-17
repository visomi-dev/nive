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
    eyebrow: 'Tu bóveda cifrada',
    headline: 'Tu presupuesto del próximo mes, armado por tu agente.',
    title: 'Presupuesto y plan de deudas con tu agente de IA',
    description:
      'Dale a tu agente tus estados de cuenta y facturas CFDI. Te propone un presupuesto, un plan de deudas y uno de ahorro para que los revises y apruebes.',
    hero: 'Dale a tu agente, como Claude o Codex, tus estados de cuenta en CSV y tus facturas CFDI. Revisa qué movimientos entran a tu bóveda y aprueba tu presupuesto, tu plan de deudas o tu plan de ahorro.',
    socialImageAlt:
      'Nive: Tu presupuesto del próximo mes, armado por tu agente. A la derecha, un presupuesto de ejemplo para el próximo mes en pesos mexicanos.',
  },
  en: {
    eyebrow: 'Your encrypted vault',
    headline: 'Next month’s budget, built by your agent.',
    title: 'Budget and debt planning with your AI agent',
    description:
      'Share bank statements and CFDI invoices with your agent to draft a budget, a debt payoff plan or a savings plan. Review each plan before it’s saved.',
    hero: 'Give your bank CSVs and CFDI invoices to your agent, such as Claude or Codex. Review what goes into your vault, then ask for a budget, a debt payoff schedule or a savings plan you can approve.',
    socialImageAlt:
      'Nive: Next month’s budget, built by your agent. A sample budget card on the right shows what’s left to spend next month in Mexican pesos.',
  },
};

export function getSiteContent(locale: SiteLocale): SiteCopy {
  return siteContent[locale];
}
