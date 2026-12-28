/* eslint-disable @typescript-eslint/consistent-type-definitions -- Declaration merging is required. */
import 'express-session';
import 'passport';
import type { GoogleNavigation, GooglePending } from '../google/service';

import type { Principal } from './identity';

declare module 'express-session' {
  interface SessionData {
    csrf?: string;
    googlePending?: GooglePending & { entry: GoogleNavigation['entry'] };
    totpEnrolled?: string;
    passport?: { user: Express.User };
  }
}
declare global {
  namespace Express {
    interface User extends Partial<Omit<Principal, 'id' | 'authenticatedAt'>> {
      id: string;
      authenticatedAt: number;
    }
  }
}
