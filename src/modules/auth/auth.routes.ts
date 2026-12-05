import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import {
  invitationAcceptLimiter,
  passwordForgotAccountLimiter,
  passwordForgotLimiter,
  passwordResetLimiter,
  refreshLimiter,
  registerLimiter,
  resendVerificationLimiter,
  signInAccountLimiter,
  signInLimiter,
  verifyEmailLimiter,
} from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { authController } from './auth.controller.js';
import {
  acceptInvitationBody,
  emptyBody,
  googleBody,
  loginBody,
  passwordForgotBody,
  passwordResetBody,
  refreshBody,
  registerBody,
  verifyEmailBody,
} from './auth.schema.js';

/** /api/v1/auth: API_Endpoints.md "Authentication and Account". */
export const authRouter = Router();

// Sign-up and sign-in
authRouter.post(
  '/register',
  registerLimiter,
  validate({ body: registerBody }),
  authController.register,
);
authRouter.post(
  '/login',
  signInLimiter,
  signInAccountLimiter,
  validate({ body: loginBody }),
  authController.login,
);
authRouter.post('/google', signInLimiter, validate({ body: googleBody }), authController.google);
// TODO(phase-2): POST /auth/2fa/verify (complete sign-in with a two-factor code)
authRouter.post(
  '/refresh',
  refreshLimiter,
  validate({ body: refreshBody }),
  authController.refresh,
);
authRouter.post('/logout', authenticate, validate({ body: emptyBody }), authController.logout);
authRouter.post(
  '/logout-all',
  authenticate,
  validate({ body: emptyBody }),
  authController.logoutAll,
);

// Verification, password and invitations
authRouter.post(
  '/verify-email',
  verifyEmailLimiter,
  validate({ body: verifyEmailBody }),
  authController.verifyEmail,
);
authRouter.post(
  '/verify-email/resend',
  authenticate,
  resendVerificationLimiter,
  validate({ body: emptyBody }),
  authController.resendVerification,
);
// TODO(phase-2): POST /auth/verify-phone/send and POST /auth/verify-phone/confirm (SMS)
authRouter.post(
  '/password/forgot',
  passwordForgotLimiter,
  passwordForgotAccountLimiter,
  validate({ body: passwordForgotBody }),
  authController.forgotPassword,
);
authRouter.post(
  '/password/reset',
  passwordResetLimiter,
  validate({ body: passwordResetBody }),
  authController.resetPassword,
);
authRouter.post(
  '/invitations/accept',
  invitationAcceptLimiter,
  validate({ body: acceptInvitationBody }),
  authController.acceptInvitation,
);
