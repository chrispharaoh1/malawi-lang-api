import { describe, expect, it } from 'vitest';
import type { AuthUser } from '../common/types.js';
import { canAccess, findUngrantable, scopeWhere, widestScope } from './permission.service.js';

const user = (overrides: Partial<AuthUser> = {}): AuthUser => ({
  id: 'user-1',
  userType: 'staff',
  roles: [],
  permissions: {},
  organisationId: null,
  sessionId: 'session-1',
  emailVerified: true,
  ...overrides,
});

const fields = { ownerField: 'client_user_id', orgField: 'organisation_id' };

describe('scope ranking', () => {
  it('all > org > team > own', () => {
    expect(widestScope('own', 'team')).toBe('team');
    expect(widestScope('team', 'org')).toBe('org');
    expect(widestScope('org', 'all')).toBe('all');
  });
});

describe('scopeWhere', () => {
  it('all adds no filter', () => {
    expect(scopeWhere(user(), 'all', fields)).toEqual({});
  });

  it('own limits to the owner column', () => {
    expect(scopeWhere(user(), 'own', fields)).toEqual({ client_user_id: 'user-1' });
  });

  it('org limits to the organisation column', () => {
    expect(scopeWhere(user({ organisationId: 'org-9' }), 'org', fields)).toEqual({
      organisation_id: 'org-9',
    });
  });

  it('org without an organisation falls back to own (client or any user type)', () => {
    expect(scopeWhere(user({ userType: 'client' }), 'org', fields)).toEqual({
      client_user_id: 'user-1',
    });
    expect(scopeWhere(user(), 'org', fields)).toEqual({ client_user_id: 'user-1' });
  });

  it('team is treated as own for now', () => {
    expect(scopeWhere(user(), 'team', fields)).toEqual({ client_user_id: 'user-1' });
  });
});

describe('canAccess', () => {
  const record = { client_user_id: 'someone-else', organisation_id: 'org-9' };

  it('own scope sees only own records', () => {
    const u = user({ permissions: { 'requests:view': 'own' } });
    expect(canAccess(u, 'requests:view', record, fields)).toBe(false);
    expect(canAccess(u, 'requests:view', { ...record, client_user_id: 'user-1' }, fields)).toBe(
      true,
    );
  });

  it('client with org scope but no organisation sees only own records', () => {
    const u = user({ userType: 'client', permissions: { 'requests:view': 'org' } });
    expect(canAccess(u, 'requests:view', record, fields)).toBe(false);
    expect(canAccess(u, 'requests:view', { ...record, client_user_id: 'user-1' }, fields)).toBe(
      true,
    );
  });

  it('org scope sees the organisation records; all sees everything; none sees nothing', () => {
    const member = user({
      userType: 'client',
      organisationId: 'org-9',
      permissions: { 'requests:view': 'org' },
    });
    expect(canAccess(member, 'requests:view', record, fields)).toBe(true);
    expect(
      canAccess(user({ permissions: { 'requests:view': 'all' } }), 'requests:view', record, fields),
    ).toBe(true);
    expect(canAccess(user(), 'requests:view', record, fields)).toBe(false);
  });
});

describe('findUngrantable', () => {
  it('flags permissions not held or held with a narrower scope', () => {
    const actor = user({ permissions: { 'requests:view': 'org', 'tasks:view': 'all' } });
    expect(
      findUngrantable(actor, [
        { permission: 'requests:view', scope: 'own' },
        { permission: 'requests:view', scope: 'all' },
        { permission: 'tasks:view', scope: 'all' },
        { permission: 'finance:refund', scope: 'own' },
      ]),
    ).toEqual([
      { permission: 'requests:view', scope: 'all', actor_scope: 'org' },
      { permission: 'finance:refund', scope: 'own', actor_scope: null },
    ]);
  });
});
