import { AppError } from '../../common/errors.js';
import { formatMoney } from '../../common/money.js';
import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import { loadPaypalConfig, type PaypalConfig } from './paypal-config.js';
import type {
  InitiateInput,
  InitiateResult,
  PaymentProvider,
  RefundInput,
  RefundResult,
  StatusResult,
} from './provider.interface.js';
import {
  WEBHOOK_MAX_AGE_SECONDS,
  type ParseResult,
  type PaymentWebhookAdapter,
  type SignatureCheck,
} from './webhook.interface.js';

/*
 * PayPal (Orders API v2), USD only.
 *
 *  1. initiate: creates an order (intent CAPTURE) for the payment amount, with our payment
 *     reference as custom_id and invoice_id, and the server-built return and cancel URLs.
 *     The payer is sent to the approval link (next_action redirect).
 *  2. getStatus: reads the order. APPROVED is captured here (server-side capture), so the
 *     payer's return (the site polls GET /payments/{id}), the 30-second poll and the
 *     CHECKOUT.ORDER.APPROVED webhook all confirm the same way. A payment is never confirmed
 *     because the browser says so.
 *  3. Webhooks (POST /webhooks/payments/paypal): signature checked by PayPal's
 *     verify-webhook-signature API with our webhook id; PAYMENT.CAPTURE.COMPLETED confirms
 *     (amount and currency must match), DENIED/DECLINED fail, approval reversed cancels.
 *  4. refund: refunds the order's capture, in USD.
 *
 * Every call has a timeout; access tokens are cached until shortly before they expire.
 * Requests that create something send PayPal-Request-Id, so a retry never doubles it.
 * Tests replace the HTTP function (setPaypalFetchForTests); in NODE_ENV=test a real call is
 * refused, so tests can never reach PayPal.
 */

export const PAYPAL_PROVIDER = 'paypal';
const TIMEOUT_MS = 15_000;

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
let fetchOverride: FetchFn | null = null;

/** Tests only: answer PayPal calls with a mock. Pass null to restore. */
export function setPaypalFetchForTests(fn: FetchFn | null): void {
  fetchOverride = fn;
  tokenCache = null;
}

function httpFetch(url: string, init: RequestInit): Promise<Response> {
  if (fetchOverride) return fetchOverride(url, init);
  if (env.NODE_ENV === 'test') {
    return Promise.reject(new Error('Real PayPal calls are not allowed in tests'));
  }
  return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/** A PayPal API error: HTTP status and PayPal's error name (never the request body). */
export class PaypalApiError extends Error {
  constructor(
    readonly status: number,
    readonly issue: string | null,
  ) {
    super(`PayPal API error ${status}${issue ? ` (${issue})` : ''}`);
  }
}

let tokenCache: { key: string; token: string; expiresAt: number } | null = null;

async function accessToken(config: PaypalConfig): Promise<string> {
  const key = `${config.mode}:${config.clientId}`;
  if (tokenCache && tokenCache.key === key && tokenCache.expiresAt > Date.now()) {
    return tokenCache.token;
  }
  const basic = Buffer.from(`${config.clientId}:${config.secret}`).toString('base64');
  const res = await httpFetch(`${config.baseUrl}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new PaypalApiError(res.status, 'AUTHENTICATION_FAILURE');
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new PaypalApiError(res.status, 'NO_ACCESS_TOKEN');
  tokenCache = {
    key,
    token: body.access_token,
    // Renew a minute early.
    expiresAt: Date.now() + Math.max(0, (body.expires_in ?? 300) - 60) * 1000,
  };
  return body.access_token;
}

async function call<T>(
  config: PaypalConfig,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  requestId?: string,
): Promise<T> {
  const token = await accessToken(config);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation',
  };
  if (requestId) headers['PayPal-Request-Id'] = requestId;
  const res = await httpFetch(`${config.baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    const issue =
      (json as { details?: { issue?: string }[]; name?: string }).details?.[0]?.issue ??
      (json as { name?: string }).name ??
      null;
    throw new PaypalApiError(res.status, issue);
  }
  return json as T;
}

async function requireConfig(): Promise<PaypalConfig> {
  const loaded = await loadPaypalConfig();
  if (!loaded.ok) {
    throw new AppError(503, 'PROVIDER_NOT_CONFIGURED', 'Payments by PayPal are not available', {
      method: 'paypal',
    });
  }
  return loaded.config;
}

/* ---- PayPal shapes (only the fields we read) ---- */

interface PaypalAmount {
  currency_code?: string;
  value?: string;
}
interface PaypalCapture {
  id?: string;
  status?: string;
  amount?: PaypalAmount;
  custom_id?: string;
  status_details?: { reason?: string };
  supplementary_data?: { related_ids?: { order_id?: string } };
}
interface PaypalOrder {
  id?: string;
  status?: string;
  links?: { rel?: string; href?: string }[];
  purchase_units?: {
    custom_id?: string;
    payments?: { captures?: PaypalCapture[] };
  }[];
}

function captureOf(order: PaypalOrder): PaypalCapture | null {
  return order.purchase_units?.[0]?.payments?.captures?.[0] ?? null;
}

/** Safe to store: ids, statuses and amounts only (no payer name, email or address). */
function captureResponse(order: PaypalOrder, capture: PaypalCapture | null) {
  return {
    order_id: order.id ?? null,
    order_status: order.status ?? null,
    capture_id: capture?.id ?? null,
    capture_status: capture?.status ?? null,
    captured_amount: capture?.amount?.value ?? null,
    captured_currency: capture?.amount?.currency_code ?? null,
  };
}

function resultFromCapture(order: PaypalOrder, capture: PaypalCapture | null): StatusResult {
  const response = captureResponse(order, capture);
  switch (capture?.status) {
    case 'COMPLETED':
      return { status: 'confirmed', failureReason: null, response };
    case 'DECLINED':
    case 'FAILED':
      return {
        status: 'failed',
        failureReason: `PayPal declined the payment${capture.status_details?.reason ? ` (${capture.status_details.reason})` : ''}`,
        response,
      };
    default:
      // PENDING (e.g. under review at PayPal): the webhook or the poll finishes it.
      return { status: 'pending', failureReason: null, response };
  }
}

async function captureOrder(config: PaypalConfig, orderId: string): Promise<StatusResult> {
  try {
    const order = await call<PaypalOrder>(
      config,
      'POST',
      `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
      {},
      `capture-${orderId}`,
    );
    return resultFromCapture(order, captureOf(order));
  } catch (err) {
    if (err instanceof PaypalApiError && err.issue === 'ORDER_ALREADY_CAPTURED') {
      const order = await call<PaypalOrder>(
        config,
        'GET',
        `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
      );
      return resultFromCapture(order, captureOf(order));
    }
    if (err instanceof PaypalApiError && err.issue === 'INSTRUMENT_DECLINED') {
      // The payer can choose another card or account at PayPal: still pending.
      return { status: 'pending', failureReason: null, response: { order_id: orderId } };
    }
    throw err;
  }
}

export const paypalProvider: PaymentProvider = {
  name: PAYPAL_PROVIDER,

  async initiate(input: InitiateInput): Promise<InitiateResult> {
    if (input.currency !== 'USD') {
      // Never converted on the fly: PayPal is only offered for USD invoices.
      throw new AppError(422, 'METHOD_NOT_AVAILABLE', 'PayPal takes USD invoices only', {
        method: 'paypal',
        currency: input.currency,
      });
    }
    const config = await requireConfig();
    const order = await call<PaypalOrder>(
      config,
      'POST',
      '/v2/checkout/orders',
      {
        intent: 'CAPTURE',
        purchase_units: [
          {
            reference_id: input.reference,
            custom_id: input.reference,
            invoice_id: input.reference,
            description: input.description.slice(0, 127),
            amount: { currency_code: 'USD', value: formatMoney(input.amount) },
          },
        ],
        payment_source: {
          paypal: {
            experience_context: {
              user_action: 'PAY_NOW',
              shipping_preference: 'NO_SHIPPING',
              return_url: input.returnUrl,
              cancel_url: input.cancelUrl,
            },
          },
        },
      },
      `order-${input.paymentId}`,
    );
    const approval =
      order.links?.find((l) => l.rel === 'payer-action' || l.rel === 'approve')?.href ?? null;
    if (!order.id || !approval) {
      return {
        status: 'failed',
        providerReference: order.id ?? null,
        checkoutUrl: null,
        failureReason: 'PayPal did not return an approval link',
        response: { order_id: order.id ?? null, order_status: order.status ?? null },
      };
    }
    logger.info(
      { event: 'payment.paypal.order_created', payment_id: input.paymentId, order_id: order.id },
      'PayPal order created',
    );
    return {
      status: 'pending',
      providerReference: order.id,
      checkoutUrl: approval,
      failureReason: null,
      response: { order_id: order.id, order_status: order.status ?? null, mode: config.mode },
    };
  },

  async getStatus(orderId: string): Promise<StatusResult> {
    const config = await requireConfig();
    let order: PaypalOrder;
    try {
      order = await call<PaypalOrder>(
        config,
        'GET',
        `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
      );
    } catch (err) {
      if (err instanceof PaypalApiError && err.status === 404) {
        // Unapproved orders disappear after PayPal's approval window.
        return {
          status: 'expired',
          failureReason: 'The PayPal order expired before it was approved',
          response: { order_id: orderId, order_status: 'NOT_FOUND' },
        };
      }
      throw err;
    }
    switch (order.status) {
      case 'APPROVED':
        return captureOrder(config, orderId);
      case 'COMPLETED':
        return resultFromCapture(order, captureOf(order));
      case 'VOIDED':
        return {
          status: 'cancelled',
          failureReason: 'The PayPal order was voided',
          response: captureResponse(order, null),
        };
      default:
        // CREATED, SAVED, PAYER_ACTION_REQUIRED: the payer has not approved yet.
        return { status: 'pending', failureReason: null, response: captureResponse(order, null) };
    }
  },

  async refund(input: RefundInput): Promise<RefundResult> {
    if (input.currency !== 'USD') {
      throw new AppError(422, 'REFUND_CURRENCY', 'PayPal refunds are in USD only', {
        currency: input.currency,
      });
    }
    const captureId =
      typeof input.providerResponse.capture_id === 'string'
        ? input.providerResponse.capture_id
        : null;
    if (!captureId) {
      throw new AppError(409, 'REFUND_NOT_POSSIBLE', 'This PayPal payment has no capture to refund');
    }
    const config = await requireConfig();
    const refund = await call<{ id?: string; status?: string; status_details?: { reason?: string } }>(
      config,
      'POST',
      `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`,
      { amount: { currency_code: 'USD', value: formatMoney(input.amount) } },
      `refund-${input.refundId}`,
    );
    const response = {
      refund_id: refund.id ?? null,
      refund_status: refund.status ?? null,
      capture_id: captureId,
      order_id: input.providerReference,
    };
    if (refund.status === 'COMPLETED') {
      return { status: 'processed', providerReference: refund.id ?? null, failureReason: null, response };
    }
    if (refund.status === 'PENDING') {
      return { status: 'pending', providerReference: refund.id ?? null, failureReason: null, response };
    }
    return {
      status: 'failed',
      providerReference: refund.id ?? null,
      failureReason: `PayPal refund ${refund.status ?? 'failed'}${refund.status_details?.reason ? ` (${refund.status_details.reason})` : ''}`,
      response,
    };
  },
};

/* ------------------------------------------------------------------------- */
/* Webhook                                                                    */
/* ------------------------------------------------------------------------- */

const header = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

interface PaypalEvent {
  id?: string;
  event_type?: string;
  resource_type?: string;
  resource?: PaypalCapture & PaypalOrder & { order_id?: string };
}

export const paypalWebhook: PaymentWebhookAdapter = {
  name: PAYPAL_PROVIDER,

  async available() {
    return (await loadPaypalConfig()).ok;
  },

  /**
   * PayPal signs with a certificate; we ask PayPal to verify the transmission with our
   * webhook id (POST /v1/notifications/verify-webhook-signature). Transmissions older than
   * 5 minutes are refused first.
   */
  async verify(headers, rawBody, now): Promise<SignatureCheck> {
    const transmissionId = header(headers, 'paypal-transmission-id');
    const transmissionTime = header(headers, 'paypal-transmission-time');
    const transmissionSig = header(headers, 'paypal-transmission-sig');
    const certUrl = header(headers, 'paypal-cert-url');
    const authAlgo = header(headers, 'paypal-auth-algo');
    if (!transmissionId || !transmissionTime || !transmissionSig || !certUrl || !authAlgo) {
      return { ok: false, reason: 'missing_signature' };
    }
    const sentAt = Date.parse(transmissionTime);
    if (!Number.isFinite(sentAt) || Math.abs(now.getTime() - sentAt) > WEBHOOK_MAX_AGE_SECONDS * 1000) {
      return { ok: false, reason: 'expired_timestamp' };
    }
    let event: unknown;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { ok: false, reason: 'invalid_signature' };
    }
    const config = await requireConfig();
    const result = await call<{ verification_status?: string }>(
      config,
      'POST',
      '/v1/notifications/verify-webhook-signature',
      {
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_id: config.webhookId,
        webhook_event: event,
      },
    );
    return result.verification_status === 'SUCCESS'
      ? { ok: true }
      : { ok: false, reason: 'invalid_signature' };
  },

  parse(rawBody): ParseResult {
    let event: PaypalEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as PaypalEvent;
    } catch {
      return { ok: false, issues: [{ path: '', message: 'Not JSON' }] };
    }
    if (!event.id || !event.event_type || !event.resource) {
      return { ok: false, issues: [{ path: 'id', message: 'id, event_type and resource are required' }] };
    }
    const r = event.resource;
    const isCapture = event.event_type.startsWith('PAYMENT.CAPTURE.');
    const orderId = isCapture
      ? (r.supplementary_data?.related_ids?.order_id ?? null)
      : (r.order_id ?? r.id ?? null);
    const customId = isCapture ? (r.custom_id ?? null) : (r.purchase_units?.[0]?.custom_id ?? null);
    const base = {
      eventId: event.id,
      eventType: event.event_type,
      providerReference: orderId,
      paymentReference: customId,
      failureReason: null as string | null,
      amount: isCapture ? (r.amount?.value ?? null) : null,
      currency: isCapture ? (r.amount?.currency_code ?? null) : null,
      // Ids, statuses and amounts only: no payer name, email or address.
      payload: {
        id: event.id,
        event_type: event.event_type,
        resource_type: event.resource_type ?? null,
        resource: {
          id: r.id ?? null,
          status: r.status ?? null,
          order_id: orderId,
          custom_id: customId,
          amount: isCapture ? (r.amount ?? null) : null,
        },
      },
    };
    switch (event.event_type) {
      case 'CHECKOUT.ORDER.APPROVED':
        return { ok: true, event: { ...base, status: 'pending', captureRequired: true } };
      case 'PAYMENT.CAPTURE.COMPLETED':
        return { ok: true, event: { ...base, status: 'confirmed' } };
      case 'PAYMENT.CAPTURE.DENIED':
      case 'PAYMENT.CAPTURE.DECLINED':
        return {
          ok: true,
          event: { ...base, status: 'failed', failureReason: 'PayPal declined the payment' },
        };
      case 'CHECKOUT.PAYMENT-APPROVAL.REVERSED':
        return {
          ok: true,
          event: { ...base, status: 'cancelled', failureReason: 'PayPal reversed the approval' },
        };
      default:
        // Other events (refunds, PENDING captures...) change nothing here.
        return { ok: true, event: { ...base, status: 'pending' } };
    }
  },
};
