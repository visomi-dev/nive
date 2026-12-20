import { testLogoutFlows } from '@nive/web-angular/auth/session/testing/logout-flows';

import { EmailVerify } from '../email/verify/verify';
import { Enroll } from '../recovery/enroll/enroll';

testLogoutFlows([
  { path: 'auth/verify-email', component: EmailVerify, access: 'unverified' },
  { path: 'auth/recovery/enroll', component: Enroll, access: 'enrollment' },
]);
