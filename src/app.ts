import express from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { corsOrigins, env } from './config/env.js';
import { logger, redactUrl } from './lib/logger.js';
import { devStorageEnabled } from './lib/storage.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { limitJsonDepth } from './middleware/json-depth.js';
import { language } from './middleware/language.js';
import { maintenanceGate } from './middleware/maintenance-gate.js';
import { REQUEST_ID_HEADER, requestId } from './middleware/request-id.js';
import { devStorageRouter } from './modules/dev-storage/dev-storage.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { WEBHOOK_MAX_BYTES } from './modules/webhooks/webhooks.schema.js';
import { apiRouter } from './routes/index.js';

/** The Express app. It never listens here: server.ts starts it, tests import it directly. */
export const app = express();

app.disable('x-powered-by');
// Reverse proxies in front (TRUST_PROXY, default 1), so req.ip is the real client address.
app.set('trust proxy', env.TRUST_PROXY);

// 1. Request id first, so every log line and error carries it.
app.use(requestId);
app.use(
  pinoHttp({
    logger,
    genReqId: (req) => (req as express.Request).requestId,
    // Signed links carry their token in the query string: never log it.
    serializers: {
      req: (req: { url?: string }) => (req.url ? { ...req, url: redactUrl(req.url) } : req),
    },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  }),
);

// 2. Security headers, CORS and compression.
app.use(helmet());
app.use(
  cors({
    origin: corsOrigins,
    credentials: true,
    // ETag: browsers read it after uploading a part, to send it back on complete.
    exposedHeaders: [REQUEST_ID_HEADER, 'ETag'],
  }),
);

// Development stand-in for S3 (local storage driver only, never in production). Before
// compression and body parsing: parts arrive as raw bodies and downloads support Range.
if (devStorageEnabled) app.use('/dev-storage', devStorageRouter);

app.use(compression());

// 3. Body parsing and language. Webhooks first: their signature covers the exact bytes, so
// they are read raw (any content type, at most 64 KB) and the JSON parser then skips them.
app.use('/api/v1/webhooks', express.raw({ type: () => true, limit: WEBHOOK_MAX_BYTES }));
// JSON limits by route type: sign-in and account bodies are tiny, public forms small, the
// rest (staff editing, transcripts) up to 1 MB. Too large: 413 PAYLOAD_TOO_LARGE. Files never
// come as JSON (signed uploads; small multipart files have their own multer limits).
app.use('/api/v1/auth', express.json({ limit: '16kb' }));
app.use('/api/v1/public', express.json({ limit: '64kb' }));
app.use(express.json({ limit: '1mb' }));
app.use(limitJsonDepth);
app.use(language);
// Maintenance mode: 503 MAINTENANCE_MODE for everyone but health checks, the public status,
// webhooks, sign-in and allowed staff (src/services/maintenance-mode.service.ts).
app.use(maintenanceGate);

// 4. Routes: operations endpoints at the root and every module under /api/v1.
app.use(healthRouter);
app.use('/api/v1', apiRouter);

// 5. Unknown routes, then the single error handler (always last).
app.use(notFoundHandler);
app.use(errorHandler);
