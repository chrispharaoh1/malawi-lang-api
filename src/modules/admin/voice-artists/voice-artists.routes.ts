import { Router } from 'express';
import { maxJsonBytes } from '../../../middleware/body-size.js';
import { noStore } from '../../../middleware/cache-control.js';
import { singleFileUpload } from '../../../middleware/file-upload.js';
import { contentWriteLimiter } from '../../../middleware/rate-limit.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminVoiceArtistsController as c } from './voice-artists.controller.js';
import {
  artistIdParams,
  createArtistBody,
  listArtistsQuery,
  patchArtistBody,
  publishArtistBody,
  sampleFields,
  sampleParams,
} from './voice-artists.schema.js';
import { SAMPLE_MAX_BYTES } from './voice-artists.service.js';

/**
 * API_Endpoints.md "Admin > Users, linguists and voice artists": the six voice-artist rows
 * (Phase 1). Mounted under /admin, after authenticate and requireStaff.
 */
export const adminVoiceArtistsRouter = Router();

const VIEW = requirePermission('content:view');
const EDIT = requirePermission('content:edit');
const PUBLISH = requirePermission('content:publish');
const BODY = maxJsonBytes(64 * 1024);

adminVoiceArtistsRouter.use('/voice-artists', noStore);

adminVoiceArtistsRouter.get('/voice-artists', VIEW, validate({ query: listArtistsQuery }), c.list);
adminVoiceArtistsRouter.post(
  '/voice-artists',
  EDIT,
  contentWriteLimiter,
  BODY,
  validate({ body: createArtistBody }),
  c.create,
);
adminVoiceArtistsRouter.patch(
  '/voice-artists/:id',
  EDIT,
  contentWriteLimiter,
  BODY,
  validate({ params: artistIdParams, body: patchArtistBody }),
  c.update,
);
// Multipart/form-data: the audio in "file" (mp3, wav, m4a; 20 MB, 3 minutes) plus the fields.
adminVoiceArtistsRouter.post(
  '/voice-artists/:id/samples',
  EDIT,
  contentWriteLimiter,
  validate({ params: artistIdParams }),
  singleFileUpload({ maxBytes: SAMPLE_MAX_BYTES }),
  validate({ body: sampleFields }),
  c.addSample,
);
adminVoiceArtistsRouter.delete(
  '/voice-artists/:id/samples/:sampleId',
  EDIT,
  contentWriteLimiter,
  validate({ params: sampleParams }),
  c.removeSample,
);
adminVoiceArtistsRouter.post(
  '/voice-artists/:id/publish',
  PUBLISH,
  contentWriteLimiter,
  validate({ params: artistIdParams, body: publishArtistBody }),
  c.publish,
);
