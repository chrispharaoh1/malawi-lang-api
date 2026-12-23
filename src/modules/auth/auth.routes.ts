import { Router, type Request, type RequestHandler } from 'express';
import { ValidationError } from '../../common/errors.js';
import { authenticate, authenticateIfPresent } from '../../middleware/authenticate.js';
import {
  invitationAcceptLimiter,
  invitationCheckLimiter,
  passwordForgotAccountLimiter,
  passwordForgotLimiter,
  passwordResetLimiter,
  refreshLimiter,
  registerLimiter,
  resendVerificationAccountLimiter,
  resendVerificationLimiter,
  resendVerificationPublicLimiter,
  signInAccountLimiter,
  signInLimiter,
  verifyEmailLimiter,
} from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { authController } from './auth.controller.js';
import {
  acceptInvitationBody,
  checkInvitationBody,
  emptyBody,
  googleBody,
  loginBody,
  passwordForgotBody,
  passwordResetBody,
  refreshBody,
  registerBody,
  resendVerificationBody,
  verifyEmailBody,
} from './auth.schema.js';

/** Runs `handler` only when `test` holds (a limiter for signed-in or signed-out callers). */
const when =
  (test: (req: Request) => boolean, handler: RequestHandler): RequestHandler =>
  (req, res, next) =>
    test(req) ? handler(req, res, next) : next();
const signedIn = (req: Request) => req.user !== undefined;
const signedOut = (req: Request) => req.user === undefined;

/** Signed in: no body. Signed out: { email } is required. */
const resendShape: RequestHandler = (req, _res, next) => {
  const email = (req.body as { email?: string }).email;
  if (req.user && email !== undefined) {
    throw new ValidationError('Signed in: send no email; your account address is used', {
      issues: [{ path: 'email', code: 'unrecognized', message: 'Not allowed when signed in' }],
    });
  }
  if (!req.user && !email) {
    throw new ValidationError('Send your email address', {
      issues: [{ path: 'email', code: 'required', message: 'Required when signed out' }],
    });
  }
  next();
};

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
  authenticateIfPresent,
  when(signedIn, resendVerificationLimiter),
  when(signedOut, resendVerificationPublicLimiter),
  validate({ body: resendVerificationBody }),
  resendShape,
  when(signedOut, resendVerificationAccountLimiter),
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
  '/invitations/check',
  invitationCheckLimiter,
  validate({ body: checkInvitationBody }),
  authController.checkInvitation,
);
authRouter.post(
  '/invitations/accept',
  invitationAcceptLimiter,
  validate({ body: acceptInvitationBody }),
  authController.acceptInvitation,
);
