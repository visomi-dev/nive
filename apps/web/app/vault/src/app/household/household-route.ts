import { UrlSegment } from '@angular/router';

const legacyScreens: Record<string, string> = {
  'household-activity': 'expenses',
  'household-month': 'expenses',
  'household-editor': 'expenses/add',
  'household-recurring': 'expenses/recurring',
  'household-recurring-due': 'expenses/recurring',
  'household-members-heading': 'settings/people',
  'household-remove-heading': 'settings/people',
  'household-invitations-heading': 'settings/invitations',
  'household-review-heading': 'settings/invitations',
  'household-recovery-heading': 'settings/backup',
  'household-rename': 'settings/profile',
};

export function householdMatcher(segments: UrlSegment[]) {
  const screen = segments
    .slice(1)
    .map(({ path }) => path)
    .join('/');

  if (
    segments[0]?.path !== 'household' ||
    segments.some(({ parameters }) => Object.keys(parameters).length) ||
    (screen &&
      !/^(?:expenses(?:\/(?:detail|add|contribution|edit|recurring|copy))?|settings(?:\/(?:people|invitations|backup|devices|profile|delete))?)$/.test(
        screen,
      ))
  ) {
    return null;
  }

  return { consumed: segments, posParams: { screen: new UrlSegment(screen, {}) } };
}

export function householdScreen(screen: string, fragment: string | null, backup: boolean): string {
  if (screen) {
    return screen;
  }

  if (backup) {
    return 'settings/backup';
  }

  if (fragment) {
    if (Object.hasOwn(legacyScreens, fragment)) {
      return legacyScreens[fragment];
    }

    if (fragment.startsWith('household-row-')) {
      return 'expenses/detail';
    }
  }

  return '';
}

export function householdReadScreen(screen: string): boolean {
  return ![
    'expenses/add',
    'expenses/contribution',
    'expenses/edit',
    'expenses/recurring',
    'expenses/copy',
    'settings/profile',
  ].includes(screen);
}
