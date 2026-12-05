import { z } from 'zod';

export const dependencyStatusSchema = z.enum(['up', 'down', 'not_configured']);
export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;

export const livenessResponseSchema = z.object({
  status: z.literal('ok'),
});
export type LivenessResponse = z.infer<typeof livenessResponseSchema>;

export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({
    database: dependencyStatusSchema,
    redis: dependencyStatusSchema,
    queue: dependencyStatusSchema,
    storage: dependencyStatusSchema,
  }),
});
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

export const versionResponseSchema = z.object({
  name: z.string(),
  version: z.string(),
  /** Git commit of the build (GIT_COMMIT), or null when not set. */
  commit: z.string().nullable(),
  api_version: z.literal('v1'),
});
export type VersionResponse = z.infer<typeof versionResponseSchema>;
