import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { maskPhone } from '../../common/mask.js';
import { env } from '../../config/env.js';
import {
  WEBHOOK_MAX_AGE_SECONDS,
  type ParseResult,
  type PaymentWebhookAdapter,
  type SignatureCheck,
} from './webhook.interface.js';

/*
 * Simulator webhooks (PAYMENT_PROVIDER_MODE=sandbox with PAYMENT_SIMULATOR_WEBHOOK_SECRET set).
 *
 * Header  X-Simulator-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
 * where the HMAC (key PAYMENT_SIMULATOR_WEBHOOK_SECRET) covers "<t>.<raw body>".
 * Events more than 5 minutes old (or ahead) are refused, so a captured call cannot be replayed
 * later; within the window the event id makes a repeat do nothing.
 *
 * Body (JSON):
 *   { "event_id": "evt_...", "type": "payment.updated",
 *     "data": { "reference": "PAY-...", "provider_reference": "SIM-...",
 *               "status": "confirmed" | "failed" | "pending",
 *               "amount": "12500.00", "currency": "MWK",
 *               "failure_reason": "...", "payer_phone": "+265..." } }
 * reference or provider_reference (at least one) identifies the payment.
 */

export const SIMULATOR_SIGNATURE_HEADER = 'x-simulator-signature';

const hmac = (secret: string, timestamp: string, rawBody: Buffer) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');

/** The header value for a body: used by tests, scripts and the docs walkthrough. */
export function signSimulatorWebhook(rawBody: Buffer | string, secret: string, at = new Date()) {
  const t = String(Math.floor(at.getTime() / 1000));
  return `t=${t},v1=${hmac(secret, t, Buffer.from(rawBody))}`;
}

const header = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const decimal = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(
    z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use a positive amount with at most 2 decimals'),
  );

const eventSchema = z
  .object({
    event_id: z.string().trim().min(1).max(120),
    type: z.string().trim().max(80).optional(),
    data: z
      .object({
        reference: z.string().trim().max(20).optional(),
        provider_reference: z.string().trim().max(120).optional(),
        status: z.enum(['pending', 'confirmed', 'failed']),
        amount: decimal.optional(),
        currency: z.string().trim().length(3).toUpperCase().optional(),
        failure_reason: z.string().trim().max(500).optional(),
        payer_phone: z.string().trim().max(20).optional(),
      })
      .refine((d) => d.reference || d.provider_reference, {
        message: 'Send reference or provider_reference',
        path: ['reference'],
      }),
  })
  .passthrough();

export const simulatorWebhook: PaymentWebhookAdapter = {
  name: 'simulator',

  available: () =>
    env.PAYMENT_PROVIDER_MODE === 'sandbox' && Boolean(env.PAYMENT_SIMULATOR_WEBHOOK_SECRET),

  verify(headers, rawBody, now): SignatureCheck {
    const secret = env.PAYMENT_SIMULATOR_WEBHOOK_SECRET;
    const value = header(headers, SIMULATOR_SIGNATURE_HEADER);
    if (!secret || !value) return { ok: false, reason: 'missing_signature' };
    const parts = new Map(
      value.split(',').map((part) => {
        const i = part.indexOf('=');
        return [part.slice(0, i).trim(), part.slice(i + 1).trim()] as const;
      }),
    );
    const t = parts.get('t');
    const v1 = parts.get('v1');
    if (!t || !v1 || !/^\d{1,12}$/.test(t) || !/^[a-f0-9]{64}$/i.test(v1)) {
      return { ok: false, reason: 'invalid_signature' };
    }
    const expected = Buffer.from(hmac(secret, t, rawBody), 'hex');
    const given = Buffer.from(v1, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, reason: 'invalid_signature' };
    }
    // Checked after the signature, so the timestamp itself is authentic.
    if (Math.abs(now.getTime() / 1000 - Number(t)) > WEBHOOK_MAX_AGE_SECONDS) {
      return { ok: false, reason: 'expired_timestamp' };
    }
    return { ok: true };
  },

  parse(rawBody): ParseResult {
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { ok: false, issues: [{ path: '', message: 'The body is not valid JSON' }] };
    }
    const result = eventSchema.safeParse(json);
    if (!result.success) {
      return {
        ok: false,
        issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    }
    const { event_id, type, data } = result.data;
    return {
      ok: true,
      event: {
        eventId: event_id,
        eventType: type ?? null,
        providerReference: data.provider_reference ?? null,
        paymentReference: data.reference ?? null,
        status: data.status,
        failureReason: data.failure_reason ?? null,
        amount: data.amount ?? null,
        currency: data.currency ?? null,
        payload: {
          event_id,
          type: type ?? null,
          data: { ...data, ...(data.payer_phone && { payer_phone: maskPhone(data.payer_phone) }) },
        },
      },
    };
  },
};
