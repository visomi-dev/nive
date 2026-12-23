import { spanishMarketingCopy } from './marketing-copy.es';
import type { SiteLocale } from './site';

type Section = { eyebrow: string; title: string; body: string; points: string[] };

export type MarketingCopy = {
  skip: string;
  home: string;
  navigationLabel: string;
  navigation: string[];
  signIn: string;
  start: string;
  heroAction: string;
  heroNote: string;
  preview: { label: string; period: string; categories: string[] };
  product: { title: string; body: string; cards: { title: string; body: string; tag: string }[] };
  steps: { title: string; items: { title: string; body: string }[] };
  assistant: Section & { note: string; link: string };
  family: Section;
  privacy: Section & { link: string };
  faq: { title: string; items: { question: string; answer: string }[] };
  closing: { title: string; body: string };
  footer: { line: string; help: string; developers: string; privacy: string; terms: string; note: string };
  consent: { invitation: string; accept: string; reject: string; purposeLink: string };
};

const englishMarketingCopy: MarketingCopy = {
  skip: 'Skip to content',
  home: 'Home',
  navigationLabel: 'Main navigation',
  navigation: ['How it helps', 'How to start', 'Your data'],
  signIn: 'Sign in',
  start: 'Create my account',
  heroAction: 'Start my free plan',
  heroNote: 'We never ask for your bank password.',
  preview: {
    label: 'Illustrative example',
    period: 'Your paycheck',
    categories: ['Spending', 'Debt', 'Savings'],
  },
  product: {
    title: 'Know where you stand before spending',
    body: 'Start with what you’ve spent in past months. Decide how much to spend, which debt to pay first and what to set aside.',
    cards: [
      {
        tag: 'What’s left',
        title: 'A budget for each paycheck',
        body: 'Adjust your amounts, approve the budget and see what’s left in each category. If you go over, Nive shows you by how much.',
      },
      {
        tag: 'Debt',
        title: 'A plan to pay off debt',
        body: 'Set a monthly payment amount. See which card or loan to pay first and when you could finish.',
      },
      {
        tag: 'Savings',
        title: 'Give your savings a date',
        body: 'Pick a goal and a date. Nive works out how much to set aside each month after expenses and debt payments.',
      },
    ],
  },
  steps: {
    title: 'Your first budget in three steps',
    items: [
      {
        title: 'Create your account',
        body: 'Sign in with your fingerprint or face. Save your 12 recovery words.',
      },
      {
        title: 'Bring in your transactions',
        body: 'Download your bank statement and upload it or share it with your AI assistant. You can also start by entering your own amounts.',
      },
      {
        title: 'Approve your plan',
        body: 'Review the budget Nive suggests, adjust the amounts and approve it when you’re ready.',
      },
    ],
  },
  assistant: {
    eyebrow: 'Optional',
    title: 'Let your AI assistant do the work',
    body: 'Connect your AI assistant to Nive. It can read your statements and invoices and draft a budget or plan for you to approve.',
    points: [
      'You choose which files to share.',
      'You approve plans and major changes.',
      'You can remove access on the web at any time.',
    ],
    note: 'Your assistant can see what you share. Its provider handles that data under its own rules. Your assistant can record everyday expenses without asking.',
    link: 'How to connect your assistant',
  },
  family: {
    eyebrow: 'Household',
    title: 'Keep track of expenses at home',
    body: 'Make a space for shared expenses and invite the people you live with. Everyone can see what they paid and contributed. Your personal finances stay private.',
    points: [
      'Shared expenses and contributions by person',
      'Recurring bills such as rent or internet',
      'Your personal accounts stay private',
    ],
  },
  privacy: {
    eyebrow: 'Your data',
    title: 'Your numbers are yours alone',
    body: 'Your data is encrypted on your device.',
    points: [
      'We never ask for your bank password.',
      'Nive doesn’t hold or move your money.',
      'Nive keeps an encrypted recovery copy that only your words can open.',
      'If you lose your 12 words and every device, no one can recover your data, including Nive.',
    ],
    link: 'Read how we protect your data',
  },
  faq: {
    title: 'Frequently asked questions',
    items: [
      {
        question: 'How much does Nive cost?',
        answer: 'Nive is free.',
      },
      {
        question: 'Does Nive connect to my bank?',
        answer:
          'No. Download a CSV statement from your bank and upload it to Nive or give it to your AI assistant. We never ask for your bank password. PDFs aren’t supported yet.',
      },
      {
        question: 'Do I need an AI assistant?',
        answer:
          'No. You can build your budget and upload statements on the web. An assistant is optional and can save you work.',
      },
      {
        question: 'Do I need to know how to code?',
        answer:
          'You can use Nive on the web without coding. To connect an AI assistant, install Nive on your computer. The guide walks you through it.',
      },
      {
        question: 'Can I budget twice a month?',
        answer: 'Yes. Choose a weekly, twice-monthly or monthly budget.',
      },
      {
        question: 'Does Nive move my money?',
        answer:
          'No. A budget or plan helps you decide what to do with your money. Your balances in Nive change when you record a transaction or approve an import.',
      },
      {
        question: 'What if I lose my backup?',
        answer:
          'To make a new backup, you need a device that can open your vault. Nive can’t recover your words. If you lose your 12 words and every device, no one can recover your data, including Nive.',
      },
      {
        question: 'Can I share expenses with my partner or family?',
        answer: 'Yes. Set up a Household if you want to share expenses. Your personal accounts stay private.',
      },
    ],
  },
  closing: {
    title: 'Start with your next paycheck',
    body: 'Have a bank statement handy, or start by entering your own amounts.',
  },
  footer: {
    line: 'Budgeting, debt and savings for everyday life.',
    help: 'Getting started',
    developers: 'For developers',
    privacy: 'Privacy',
    terms: 'Terms',
    note: 'Nive helps you track your accounts and plan ahead. It doesn’t hold or move your money.',
  },
  consent: {
    invitation: 'Will you share visit and error data to help improve this site?',
    accept: 'Yes, share',
    reject: 'No thanks',
    purposeLink: 'What data we use',
  },
};

export function getMarketingCopy(locale: SiteLocale): MarketingCopy {
  return locale === 'es' ? spanishMarketingCopy : englishMarketingCopy;
}
