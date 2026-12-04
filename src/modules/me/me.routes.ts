import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { singleFileUpload } from '../../middleware/file-upload.js';
import { validate } from '../../middleware/validate.js';
import { emptyBody } from '../auth/auth.schema.js';
import { meController } from './me.controller.js';
import { AVATAR_MAX_BYTES } from './me.service.js';
import {
  changePasswordBody,
  consentIdParams,
  listConsentsQuery,
  patchMeBody,
  recordConsentBody,
} from './me.schema.js';

/** /api/v1/me: the signed-in user's own profile and security ("Any user"). */
export const meRouter = Router();

meRouter.use(authenticate);

// My profile and security
meRouter.get('/', meController.get);
meRouter.patch('/', validate({ body: patchMeBody }), meController.patch);
// TODO(phase-2): DELETE /me (request account deletion; creates a data request)
// Profile photo: multipart/form-data with the image in the field "file" (jpg, png, webp; 2 MB).
meRouter.post(
  '/avatar',
  singleFileUpload({ maxBytes: AVATAR_MAX_BYTES }),
  validate({ body: emptyBody }),
  meController.uploadAvatar,
);
meRouter.delete('/avatar', meController.removeAvatar);
meRouter.put('/password', validate({ body: changePasswordBody }), meController.changePassword);
// TODO(phase-2): GET /me/sessions, DELETE /me/sessions/{sessionId}
// TODO(phase-2): POST /me/2fa/setup, POST /me/2fa/enable, POST /me/2fa/disable
// TODO(phase-2): GET /me/notification-preferences, PUT /me/notification-preferences

// Consents
meRouter.get('/consents', validate({ query: listConsentsQuery }), meController.listConsents);
meRouter.post('/consents', validate({ body: recordConsentBody }), meController.recordConsent);
meRouter.post(
  '/consents/:consentId/withdraw',
  validate({ params: consentIdParams, body: emptyBody }),
  meController.withdrawConsent,
);
// TODO(phase-2): GET /me/data-requests, POST /me/data-requests
