import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { authService, clientInfo } from './auth.service.js';
import type {
  AcceptInvitationBody,
  CheckInvitationBody,
  GoogleBody,
  LoginBody,
  PasswordForgotBody,
  PasswordResetBody,
  RefreshBody,
  RegisterBody,
  ResendVerificationBody,
  VerifyEmailBody,
} from './auth.schema.js';

const client = (req: Request) => clientInfo(req.ip, req.get('User-Agent'));

// Token responses must never be cached by browsers or proxies.
const NO_STORE = { 'Cache-Control': 'no-store' };

export const authController = {
  register: (async (req, res) => {
    const result = await authService.register(req.body as RegisterBody, client(req));
    res.status(201).set(NO_STORE).json(result);
  }) satisfies RequestHandler,

  login: (async (req, res) => {
    const result = await authService.login(req.body as LoginBody, client(req), req.language);
    res.set(NO_STORE).json(result);
  }) satisfies RequestHandler,

  google: (async (req, res) => {
    const result = await authService.loginWithGoogle(
      req.body as GoogleBody,
      client(req),
      req.language,
    );
    res.set(NO_STORE).json(result);
  }) satisfies RequestHandler,

  refresh: (async (req, res) => {
    const { refresh_token } = req.body as RefreshBody;
    const result = await authService.refresh(refresh_token, client(req));
    res.set(NO_STORE).json(result);
  }) satisfies RequestHandler,

  logout: (async (req, res) => {
    await authService.logout(requireUser(req));
    res.status(204).end();
  }) satisfies RequestHandler,

  logoutAll: (async (req, res) => {
    res.json(await authService.logoutAll(requireUser(req)));
  }) satisfies RequestHandler,

  verifyEmail: (async (req, res) => {
    const { token } = req.body as VerifyEmailBody;
    res.json(await authService.verifyEmail(token));
  }) satisfies RequestHandler,

  /** Signed in: the account's own address. Signed out: by email, same answer either way. */
  resendVerification: (async (req, res) => {
    if (req.user) await authService.resendVerification(req.user);
    else await authService.resendVerificationByEmail((req.body as ResendVerificationBody).email!);
    res
      .status(202)
      .json({ message: 'If your email is not verified yet, a new link has been sent' });
  }) satisfies RequestHandler,

  forgotPassword: (async (req, res) => {
    await authService.forgotPassword(req.body as PasswordForgotBody);
    // Same answer whether or not the account exists.
    res.status(202).json({
      message: 'If an account exists for these details, password reset instructions have been sent',
    });
  }) satisfies RequestHandler,

  resetPassword: (async (req, res) => {
    await authService.resetPassword(req.body as PasswordResetBody);
    res.json({ message: 'Your password has been changed. Please sign in again.' });
  }) satisfies RequestHandler,

  checkInvitation: (async (req, res) => {
    const result = await authService.checkInvitation((req.body as CheckInvitationBody).token);
    res.set(NO_STORE).json(result);
  }) satisfies RequestHandler,

  acceptInvitation: (async (req, res) => {
    const result = await authService.acceptInvitation(
      req.body as AcceptInvitationBody,
      client(req),
    );
    res.set(NO_STORE).json(result);
  }) satisfies RequestHandler,
};
