import { z } from 'zod';

export const userIdParams = z.object({ userId: z.uuid('User id must be a UUID') });

export const replaceUserRolesBody = z
  .object({
    /** The complete list of roles the user should hold; [] removes all. */
    role_ids: z.array(z.uuid('Role id must be a UUID')).max(20),
    /** Checked and removed by require-reauth before the service runs. */
    current_password: z.string().max(256).optional(),
  })
  .strict()
  .refine((body) => new Set(body.role_ids).size === body.role_ids.length, {
    message: 'Each role may appear only once',
    path: ['role_ids'],
  });
export type ReplaceUserRolesBody = z.infer<typeof replaceUserRolesBody>;

export interface UserRolesResponse {
  user_id: string;
  roles: {
    id: string;
    slug: string;
    name: string;
    assigned_at: string;
    assigned_by: string | null;
    expires_at: string | null;
  }[];
}
