import { UrlSegment } from '@angular/router';

export function householdMatcher(segments: UrlSegment[]) {
  const screen = segments
    .slice(1)
    .map(({ path }) => path)
    .join('/');

  if (
    segments[0]?.path !== 'household' ||
    segments.some(({ parameters }) => Object.keys(parameters).length) ||
    (screen &&
      !/^(?:expenses(?:\/(?:detail|add|contribution|edit|recurring|copy|months|charts))?|accounts\/(?:add|detail|edit)|merchants(?:\/(?:add|detail|edit|unlinked))?|purchases(?:\/detail)?|settings(?:\/(?:people|invitations|backup|devices|profile|delete))?)$/.test(
        screen,
      ))
  ) {
    return null;
  }

  return { consumed: segments, posParams: { screen: new UrlSegment(screen, {}) } };
}

export function householdReadScreen(screen: string): boolean {
  return ![
    'merchants/add',
    'merchants/edit',
    'expenses/add',
    'expenses/contribution',
    'expenses/edit',
    'expenses/recurring',
    'expenses/copy',
    'settings/profile',
    'accounts/add',
    'accounts/edit',
  ].includes(screen);
}
