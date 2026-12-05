import type { RequestHandler } from 'express';
import { AppError, UnauthorizedError } from '../../common/errors.js';
import { workRepository } from './work.repository.js';

/**
 * The linguist workspace (/work) is for linguist accounts, and for staff who also hold a
 * linguist profile (e.g. a staff member who transcribes). Everyone else gets 403
 * LINGUIST_ONLY. Inside /work every query is limited to tasks assigned to the user, so
 * staff permissions give no extra access here. Put it after `authenticate`.
 */
export const requireLinguist: RequestHandler = async (req, _res, next) => {
  if (!req.user) throw new UnauthorizedError('Authentication is required');
  const { userType, id } = req.user;
  const allowed =
    userType === 'linguist' ||
    (userType === 'staff' && (await workRepository.hasLinguistProfile(id)));
  if (!allowed) {
    throw new AppError(403, 'LINGUIST_ONLY', 'This is only available to linguists');
  }
  next();
};
