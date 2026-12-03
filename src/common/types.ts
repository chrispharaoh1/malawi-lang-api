import type { Scope } from '../config/permissions.js';
import type { UserType } from '../config/constants.js';

/** The signed-in user, set on req.user by the authenticate middleware. */
export interface AuthUser {
  id: string;
  userType: UserType;
  /** Role slugs, e.g. ['client'] or ['admin', 'officer']. */
  roles: string[];
  /** Permission code -> widest scope across the user's roles (from v_user_permissions). */
  permissions: Record<string, Scope>;
  /** The user's active organisation, or null. */
  organisationId: string | null;
  /** The user_sessions row this access token belongs to. */
  sessionId: string;
  emailVerified: boolean;
}
