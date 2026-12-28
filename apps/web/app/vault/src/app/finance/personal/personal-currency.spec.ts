import { singleAccountCurrency } from './personal-currency';

it.each([
  [['MXN', 'MXN'], 'MXN'],
  [['MXN', 'USD'], ''],
  [[], ''],
] as const)('defaults the currency for Personal account currencies %j to %s', (currencies, expected) => {
  expect(singleAccountCurrency(currencies.map((currency) => ({ currency })))).toBe(expected);
});
