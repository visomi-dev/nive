import { accountOpeningMinor } from './accounts';

it.each(['700.115', '-700.115'])('stores a debt of %s as an amount owed', (value) => {
  expect(accountOpeningMinor(value, 'KWD', true)).toBe('-700115');
  expect(accountOpeningMinor('0', 'KWD', true)).toBe('0');
  expect(accountOpeningMinor('700.115', 'KWD', false)).toBe('700115');
  expect(() => accountOpeningMinor(value, 'JPY', true)).toThrow('amount_invalid');
});
