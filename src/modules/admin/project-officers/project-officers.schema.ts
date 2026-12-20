import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';

export const projectOfficersParams = z.object({
  projectId: z.uuid('Not a valid project id'),
});

export const projectOfficerParams = z.object({
  projectId: z.uuid('Not a valid project id'),
  userId: z.uuid('Not a valid user id'),
});

export const assignOfficerBody = z.object({ user_id: z.uuid('Not a valid user id') }).strict();
export type AssignOfficerBody = z.infer<typeof assignOfficerBody>;

const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** q searches name and email; project_id marks the officers already on that project. */
export const availableOfficersQuery = pageQuerySchema
  .extend({
    project_id: z.preprocess(blankToUndefined, z.uuid('Not a valid project id').optional()),
    sort: sortParam(['full_name', 'email'] as const, 'full_name'),
  })
  .strict();
export type AvailableOfficersQuery = z.infer<typeof availableOfficersQuery>;
