import { parsePositiveAmount } from './positive-amount';

it.each([
  ['85,50', '8550'],
  ['85.50', '8550'],
  ['1,234.50', '123450'],
  ['1,234,567', '123456700'],
  [' 85 ', '8500'],
])('parses %s as %s minor units', (value, minor) => {
  expect(parsePositiveAmount(value, 'MXN')).toBe(minor);
});

it.each(['1,234', '1.234', '1,23.45', '1.234,50', '8,5,0', '1e3', '0', '-85', ''])(
  'rejects ambiguous or invalid input %s',
  (value) => expect(() => parsePositiveAmount(value, 'MXN')).toThrow(),
);
