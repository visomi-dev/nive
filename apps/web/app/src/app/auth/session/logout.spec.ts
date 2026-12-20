import { testLogoutAfterExpiredSession, testLogoutFlows } from '@nive/web-angular/auth/session/testing/logout-flows';

import { AuthenticatedLayout } from '../../layouts/authenticated-layout/authenticated-layout';

const account = { path: 'account', component: AuthenticatedLayout, access: 'full' } as const;

testLogoutFlows([account]);
testLogoutAfterExpiredSession(account);
