import type { RequestHandler } from 'express';
import { AppError } from '../common/errors.js';

/** Deepest nesting accepted in a JSON body (no endpoint needs more than a few levels). */
export const MAX_JSON_DEPTH = 20;

/** Depth of nested objects and arrays, stopping as soon as `limit` is passed. */
export function jsonDepth(value: unknown, limit = MAX_JSON_DEPTH): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (node === null || typeof node !== 'object') continue;
    const level = depth + 1;
    if (level > deepest) deepest = level;
    if (deepest > limit) return deepest;
    for (const child of Object.values(node as Record<string, unknown>)) stack.push([child, level]);
  }
  return deepest;
}

/** 400 JSON_TOO_DEEP for bodies nested deeper than MAX_JSON_DEPTH (after JSON parsing). */
export const limitJsonDepth: RequestHandler = (req, _res, next) => {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    if (jsonDepth(req.body) > MAX_JSON_DEPTH) {
      next(
        new AppError(400, 'JSON_TOO_DEEP', 'The request body is nested too deeply', {
          max_depth: MAX_JSON_DEPTH,
        }),
      );
      return;
    }
  }
  next();
};
