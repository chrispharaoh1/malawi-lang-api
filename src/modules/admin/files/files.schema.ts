import { z } from 'zod';

export { fileIdParams } from '../../files/files.schema.js';

/** POST /admin/files/{fileId}/rescan takes no fields. */
export const rescanBody = z.object({}).strict();
