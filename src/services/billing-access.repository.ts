import { prisma } from '../lib/prisma.js';

export const billingAccessRepository = {
  /** The user's org_role in the organisation, if they are an active member. */
  async orgRole(userId: string, organisationId: string): Promise<string | null> {
    const member = await prisma.organisation_members.findFirst({
      where: { user_id: userId, organisation_id: organisationId, status: 'active' },
      select: { org_role: true },
    });
    return member?.org_role ?? null;
  },
};
