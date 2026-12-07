import type { Prisma } from '@prisma/client';
import { AppError } from '../common/errors.js';
import type { AuthUser } from '../common/types.js';
import { billingAccessRepository } from './billing-access.repository.js';
import { scopeWhere } from './permission.service.js';

/*
 * Who sees and manages quotes, invoices and payments (client portal).
 * Seeing: the project's creator, and members of the project's organisation (scope "org"
 * through scopeWhere on client_user_id / organisation_id). Applied inside every query, so
 * hidden records are simply not found (404).
 * Managing (accept, decline, promo, pay, proof): see assertCanManageBilling.
 */

const OWNER_AND_ORG = { ownerField: 'client_user_id', orgField: 'organisation_id' } as const;

/** Projects whose billing records the client may see. */
export function billingProjectWhere(user: AuthUser): Prisma.projectsWhereInput {
  return {
    deleted_at: null,
    OR: [{ client_user_id: user.id }, scopeWhere(user, 'org', OWNER_AND_ORG)],
  };
}

/** Invoices the client may see (invoices carry client_user_id and organisation_id). */
export function billingInvoiceWhere(user: AuthUser): Prisma.invoicesWhereInput {
  return { OR: [{ client_user_id: user.id }, scopeWhere(user, 'org', OWNER_AND_ORG)] };
}

/** Organisation roles that may make money decisions on the organisation's projects. */
const BILLING_ROLES = new Set(['owner', 'manager', 'billing']);

/**
 * The same rule as assertCanManageBilling, as a check for many projects at once (one role
 * lookup per organisation): used for allowed_actions on project lists.
 */
export async function billingManagerCheck(
  user: AuthUser,
  organisationIds: readonly (string | null)[],
): Promise<(project: { client_user_id: string; organisation_id: string | null }) => boolean> {
  const orgs = [...new Set(organisationIds.filter((id): id is string => Boolean(id)))];
  const roles = new Map(
    await Promise.all(
      orgs.map(async (id) => [id, await billingAccessRepository.orgRole(user.id, id)] as const),
    ),
  );
  return (project) =>
    project.client_user_id === user.id ||
    (project.organisation_id !== null && BILLING_ROLES.has(roles.get(project.organisation_id) ?? ''));
}

/**
 * Accepting or declining a quote, applying a promo, paying and uploading payment proof:
 * the project creator, or an organisation member with org_role owner, manager or billing.
 * Other people who can see the record get 403 PROJECT_OWNER_ONLY (callers check visibility
 * first, so people who cannot see it get 404).
 */
export async function assertCanManageBilling(
  user: AuthUser,
  project: { client_user_id: string; organisation_id: string | null },
): Promise<void> {
  if (project.client_user_id === user.id) return;
  if (project.organisation_id) {
    const role = await billingAccessRepository.orgRole(user.id, project.organisation_id);
    if (role && BILLING_ROLES.has(role)) return;
  }
  throw new AppError(
    403,
    'PROJECT_OWNER_ONLY',
    'Only the project creator or an organisation owner, manager or billing contact can do this',
  );
}
