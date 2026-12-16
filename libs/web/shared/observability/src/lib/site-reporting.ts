import { createBrowserReporter } from './browser';
import { trackVisits } from './visit-browser';
import { siteVisitPage } from './visits';

export { createBrowserReporter };

export function connectSiteActivity(
  reporter: ReturnType<typeof createBrowserReporter>,
  browser: Window,
  documentPermit: string | null,
): void {
  const permit = documentPermit && reporter.consent.permit() === documentPermit ? documentPermit : undefined;

  trackVisits(browser, reporter.consent, siteVisitPage, { ignoreCurrent: !permit });

  if (permit && siteVisitPage(browser.location.pathname)) {
    void reporter.sendActivity({ kind: 'usage', event: 'site_opened' }, permit);
  }
}
