import { InvalidFinanceInput } from './finance-errors';

export function reportSelection(command: string, option: (key: string) => string | undefined, today: boolean) {
  const month = option('month');

  switch (command) {
    case 'summary':
      if (today && month !== undefined) {
        throw new InvalidFinanceInput('month');
      }

      return today ? { query: 'daily-summary' } : { query: 'summary', month };
    case 'spending':
      return { query: 'spending', month, currency: option('currency') };
    case 'months':
      return { query: 'months' };
    default:
      return undefined;
  }
}
