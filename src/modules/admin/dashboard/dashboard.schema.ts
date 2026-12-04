import { z } from 'zod';

/** The dashboard endpoints take no query parameters. */
export const dashboardQuery = z.object({}).strict();
