import { spanishMarketingCopy } from './marketing-copy.es';
import type { SiteLocale } from './site';

export type MarketingCopy = {
  skip: string;
  home: string;
  navigationLabel: string;
  navigation: string[];
  signIn: string;
  start: string;
  explore: string;
  agentPrivacy: string;
  heroNote: string;
  preview: {
    label: string;
    space: string;
    period: string;
    remaining: string;
    planned: string;
    spent: string;
    categories: string[];
  };
  product: { eyebrow: string; title: string; body: string; cards: { title: string; body: string; tag: string }[] };
  steps: { eyebrow: string; title: string; items: { title: string; body: string }[] };
  privacy: { eyebrow: string; title: string; body: string; recovery: string; recoveryBody: string; link: string };
  family: { eyebrow: string; title: string; body: string; points: string[] };
  faq: { title: string; items: { question: string; answer: string }[] };
  closing: { title: string; body: string };
  footer: { line: string; help: string; note: string };
};

const englishMarketingCopy: MarketingCopy = {
  skip: 'Skip to content',
  home: 'Home',
  navigationLabel: 'Main navigation',
  navigation: ['Budget and plans', 'How it works', 'Privacy'],
  signIn: 'Sign in',
  start: 'Create my vault',
  explore: 'See how it works',
  agentPrivacy: 'Your agent sees the data you share. Its provider processes that data under its own rules.',
  heroNote: 'Works with MCP-compatible agents such as Claude or Codex. We never ask for your bank password.',
  preview: {
    label: 'Illustrative example · MXN',
    space: 'My space',
    period: 'This budget period',
    remaining: 'Left in the plan',
    planned: 'Planned',
    spent: 'Spent',
    categories: ['Groceries', 'Home', 'A little for you'],
  },
  product: {
    eyebrow: 'Personal finances',
    title: 'Plan for next month',
    body: 'Build on your recorded spending and income to set a budget and see what’s left for debt payments and savings.',
    cards: [
      {
        title: 'Next month’s budget',
        body: 'Start with what you’ve spent. See which months the suggested amounts are based on and adjust them before you approve.',
        tag: 'Limits by category',
      },
      {
        title: 'Debt payoff plan',
        body: 'Set a monthly payment limit. See which cards or loans to pay first and when you could be debt-free.',
        tag: 'Payment schedule',
      },
      {
        title: 'Savings plan',
        body: 'See what you could set aside for each goal after expenses and scheduled debt payments.',
        tag: 'Contributions by goal',
      },
    ],
  },
  steps: {
    eyebrow: 'Vault setup',
    title: 'How it works',
    items: [
      {
        title: 'Create your vault',
        body: 'Set up a vault in Nive and store your recovery key somewhere safe before adding your accounts.',
      },
      {
        title: 'Connect your agent',
        body: 'Set up the nive command in your terminal and approve the device in Nive. Add the Nive MCP server to your agent.',
      },
      {
        title: 'Review a file import',
        body: 'Share your bank CSVs and CFDI XML invoices with your agent. Check the transactions it proposes before you approve the import.',
      },
    ],
  },
  privacy: {
    eyebrow: 'Agent access',
    title: 'Approve plans before they’re saved',
    body: 'Your agent can read your accounts and draft imports and plans. If you decline a proposal, your transactions and plans stay as they were. Some individual changes take effect immediately. To cut off agent access, lock its vault in the terminal or revoke its device in Nive on the web.',
    recovery: 'Save your recovery key',
    recoveryBody:
      'Keep a copy somewhere safe. If you lose it and can’t open the vault on any device, resetting your account password won’t restore access to your financial data.',
    link: 'Read the getting started guide',
  },
  family: {
    eyebrow: 'Household finances',
    title: 'Manage shared expenses',
    body: 'Create a household space for the expenses you share. The people you invite get access to that space.',
    points: [
      'Separate vaults for personal and household finances',
      'Expenses tracked by household member',
      'Contributions visible to household members',
    ],
  },
  faq: {
    title: 'Frequently asked questions',
    items: [
      {
        question: 'Does Nive connect to my bank?',
        answer:
          'No. Export a CSV statement from your bank and share it with your agent. Nive never asks for your bank password. The web importer takes CSV files and CFDI 4.0 XML invoices. It doesn’t open PDFs.',
      },
      {
        question: 'Do I need to know how to code?',
        answer:
          'No. Set up the nive command from a terminal and add the Nive MCP server to your agent. Review plans in your client if it supports approval, or use the terminal.',
      },
      {
        question: 'Can a plan change my account balances?',
        answer:
          'A budget, debt payoff plan or savings plan sets out what you intend to do. Your balances change when you record transactions, including when you approve an import that records them.',
      },
      {
        question: 'What if I lose my recovery key?',
        answer:
          'If you can still open the vault on a device, use it to create a new key. If you’ve also lost access on all your devices, a password reset won’t get you back into the vault.',
      },
      {
        question: 'Do I need a household space?',
        answer:
          'You can start with just your personal vault and add a household space when you want to share expenses.',
      },
    ],
  },
  closing: {
    title: 'Build your first budget with your agent',
    body: 'Start with a CSV statement from your bank.',
  },
  footer: {
    line: 'Personal and household finances',
    help: 'Getting started',
    note: 'Nive helps you track and plan your money. It doesn’t hold or move it.',
  },
};

export function getMarketingCopy(locale: SiteLocale): MarketingCopy {
  return locale === 'es' ? spanishMarketingCopy : englishMarketingCopy;
}
