import { rememberWorkspaceFragment, takeWorkspaceReturn } from '@nive/web-angular/auth/session/workspace-return';
import { DefaultUrlSerializer, PRIMARY_OUTLET } from '@angular/router';

import { householdMatcher, householdReadScreen, householdScreen } from './household-route';

const serializer = new DefaultUrlSerializer();
const id = '11111111-1111-4111-8111-111111111111';

it.each([
  '',
  'expenses',
  'expenses/detail',
  'expenses/add',
  'expenses/contribution',
  'expenses/edit',
  'expenses/recurring',
  'expenses/copy',
  'settings',
  'settings/people',
  'settings/invitations',
  'settings/backup',
  'settings/profile',
  'settings/delete',
])('matches only the fixed household screen path %s', (screen) => {
  const tree = serializer.parse(`/household${screen ? `/${screen}` : ''}#expense-${id}`);
  const result = householdMatcher(tree.root.children[PRIMARY_OUTLET].segments);

  expect(result?.posParams.screen.path).toBe(screen);
  expect(tree.fragment).toBe(`expense-${id}`);
});

it.each([
  '/household/invite',
  `/household/expenses/${id}`,
  `/household/expenses/edit;id=${id}`,
  '/household/settings/unknown',
])('leaves %s outside the routed workspace', (path) => {
  const tree = serializer.parse(path);

  expect(householdMatcher(tree.root.children[PRIMARY_OUTLET].segments)).toBeNull();
});

it('restores the old anchors and the backup return on their new screens', () => {
  expect(householdScreen('', 'household-activity', false)).toBe('expenses');
  expect(householdScreen('', `household-row-expense${id}`, false)).toBe('expenses/detail');
  expect(householdScreen('', 'household-members-heading', false)).toBe('settings/people');
  expect(householdScreen('', 'household-recovery-heading', false)).toBe('settings/backup');
  expect(householdScreen('', null, true)).toBe('settings/backup');
  expect(householdScreen('settings', null, false)).toBe('settings');
  expect(householdScreen('', 'constructor', false)).toBe('');
});

it('distinguishes screens that can reuse a read-only view', () => {
  expect(householdReadScreen('')).toBe(true);
  expect(householdReadScreen('expenses/detail')).toBe(true);
  expect(householdReadScreen('settings')).toBe(true);
  expect(householdReadScreen('expenses/add')).toBe(false);
  expect(householdReadScreen('expenses/edit')).toBe(false);
  expect(householdReadScreen('expenses/recurring')).toBe(false);
  expect(householdReadScreen('settings/profile')).toBe(false);
});

it('keeps a Household entry in this tab and consumes it only for the matching destination', () => {
  const route = '/household/expenses/detail';
  const address = `${route}#expense-${id}`;

  rememberWorkspaceFragment(window, address);

  expect(takeWorkspaceReturn(window, '/household/settings')).toBeUndefined();

  rememberWorkspaceFragment(window, address);

  expect(takeWorkspaceReturn(window, route)).toBe(address);
  expect(takeWorkspaceReturn(window, route)).toBeUndefined();
});
