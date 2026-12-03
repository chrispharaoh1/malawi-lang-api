import { describe, expect, it } from 'vitest';
import type { AuthUser } from '../common/types.js';
import { effectiveScope, hasPermission, mergePermissions } from './permission.service.js';

const user = (overrides: Partial<AuthUser>): AuthUser => ({
  id: '00000000-0000-0000-0000-000000000001',
  userType: 'client',
  roles: ['client'],
  permissions: {},
  organisationId: null,
  sessionId: '00000000-0000-0000-0000-000000000002',
  emailVerified: true,
  ...overrides,
});

describe('permission.service', () => {
  it('keeps the widest scope when roles overlap', () => {
    expect(
      mergePermissions([
        { permission: 'reports:view', scope: 'own' },
        { permission: 'reports:view', scope: 'team' },
        { permission: 'tasks:view', scope: 'all' },
      ]),
    ).toEqual({ 'reports:view': 'team', 'tasks:view': 'all' });
  });

  it('treats "org" as "own" for a client without an organisation', () => {
    const permissions = { 'requests:view': 'org' as const };
    expect(effectiveScope(user({ permissions }), 'requests:view')).toBe('own');
    expect(effectiveScope(user({ permissions, organisationId: 'org-1' }), 'requests:view')).toBe(
      'org',
    );
  });

  it('returns null for permissions the user does not hold', () => {
    expect(effectiveScope(user({}), 'users:delete')).toBeNull();
    expect(hasPermission(user({}), 'users:delete')).toBe(false);
  });
});
