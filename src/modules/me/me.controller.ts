import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { clientInfo } from '../auth/auth.service.js';
import { meService } from './me.service.js';
import type {
  ChangePasswordBody,
  ListConsentsQuery,
  PatchMeBody,
  RecordConsentBody,
} from './me.schema.js';

const client = (req: Request) => clientInfo(req.ip, req.get('User-Agent'));

export const meController = {
  get: (async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await meService.getMe(requireUser(req)));
  }) satisfies RequestHandler,

  patch: (async (req, res) => {
    res.json(await meService.updateMe(requireUser(req), req.body as PatchMeBody));
  }) satisfies RequestHandler,

  uploadAvatar: (async (req, res) => {
    res.json(await meService.uploadAvatar(requireUser(req), req.file!));
  }) satisfies RequestHandler,

  removeAvatar: (async (req, res) => {
    await meService.removeAvatar(requireUser(req));
    res.status(204).end();
  }) satisfies RequestHandler,

  changePassword: (async (req, res) => {
    await meService.changePassword(requireUser(req), req.body as ChangePasswordBody);
    res.json({ message: 'Your password has been changed. Other devices have been signed out.' });
  }) satisfies RequestHandler,

  listConsents: (async (req, res) => {
    res.json(
      await meService.listConsents(
        requireUser(req),
        req.query as unknown as ListConsentsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  recordConsent: (async (req, res) => {
    const result = await meService.recordConsent(
      requireUser(req),
      req.body as RecordConsentBody,
      client(req),
    );
    res.status(201).json(result);
  }) satisfies RequestHandler,

  withdrawConsent: (async (req, res) => {
    const { consentId } = req.params as { consentId: string };
    const result = await meService.withdrawConsent(requireUser(req), consentId, client(req));
    res.status(201).json(result);
  }) satisfies RequestHandler,
};
