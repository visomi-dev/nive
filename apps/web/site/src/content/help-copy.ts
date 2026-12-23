import { spanishHelpCopy } from './help-copy.es';
import type { SiteLocale } from './site';

export type HelpCopy = {
  title: string;
  description: string;
  back: string;
  home: string;
  open: string;
  topics: { id?: string; title: string; body: string }[];
};

const englishHelpCopy: HelpCopy = {
  title: 'Get started with Nive',
  description: 'Your first budget, step by step.',
  back: 'Back to Nive',
  home: 'Home',
  open: 'Sign in to Nive',
  topics: [
    {
      title: 'Create your account',
      body: 'Sign in with your fingerprint, face or phone PIN. You can also use a password.',
    },
    {
      title: 'Save your 12 words',
      body: 'Nive keeps an encrypted recovery copy that only your words can open. Nive can’t recover your words. If you lose your 12 words and every device, no one can recover your data, including Nive.',
    },
    {
      title: 'Choose how to unlock your vault',
      body: 'Your vault is the encrypted space that holds your data. Use your fingerprint or face to unlock it. If your device doesn’t support either, use a six-digit PIN. A PIN is easier to guess than a fingerprint.',
      id: 'vault-pin',
    },
    {
      title: 'Add your accounts',
      body: 'Include your cash, bank accounts and cards. Enter the balance of each on a date you choose so you start with the right amounts.',
    },
    {
      title: 'Bring in your transactions',
      body: 'Download a CSV statement from your bank or get your invoices in XML and upload them. Review anything Nive flags before saving. PDFs aren’t supported yet.',
    },
    {
      title: 'Make your budget',
      body: 'Choose a weekly, twice-monthly or monthly budget. Review the suggested budget or create your own, then approve it. A budget doesn’t move money.',
    },
    {
      title: 'Record and correct transactions',
      body: 'Record an expense when it happens or save it as a draft. If you make a mistake, correct it. Nive keeps the original so you can see what changed.',
    },
    {
      title: 'Share household expenses',
      body: 'Create a Household for shared bills and expenses. People who join can’t see your personal accounts.',
    },
  ],
};

export function getHelpCopy(locale: SiteLocale): HelpCopy {
  return locale === 'es' ? spanishHelpCopy : englishHelpCopy;
}
