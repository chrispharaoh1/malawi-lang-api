import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

export const webhookPaymentSelect = {
  id: true,
  reference: true,
  provider: true,
  provider_reference: true,
  amount: true,
  currency: true,
  status: true,
} satisfies Prisma.paymentsSelect;
export type WebhookPayment = Prisma.paymentsGetPayload<{ select: typeof webhookPaymentSelect }>;

export type WebhookEventStatus = 'received' | 'processed' | 'failed' | 'ignored';

/** All Prisma queries for inbound webhooks (webhook_events, payment lookup). */
export const webhooksRepository = {
  /** Stores the event first. null: this provider already sent this event id. */
  async insertEvent(input: {
    provider: string;
    eventId: string;
    eventType: string | null;
    payload: Prisma.InputJsonValue;
  }): Promise<{ id: string } | null> {
    try {
      return await prisma.webhook_events.create({
        data: {
          provider: input.provider,
          event_id: input.eventId,
          event_type: input.eventType,
          payload: input.payload,
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null;
      throw err;
    }
  },

  /**
   * Takes over an event that is still "received" long after it arrived (the process stopped
   * while handling it), so the provider's retry finishes it. Only one caller wins.
   */
  async claimStale(
    provider: string,
    eventId: string,
    before: Date,
  ): Promise<{ id: string } | null> {
    const row = await prisma.webhook_events.findUnique({
      where: { provider_event_id: { provider, event_id: eventId } },
      select: { id: true },
    });
    if (!row) return null;
    const claimed = await prisma.webhook_events.updateMany({
      where: { id: row.id, status: 'received', updated_at: { lt: before } },
      data: { updated_at: new Date() },
    });
    return claimed.count === 1 ? row : null;
  },

  finishEvent(id: string, status: Exclude<WebhookEventStatus, 'received'>, error: string | null) {
    return prisma.webhook_events.update({
      where: { id },
      data: { status, error, processed_at: new Date() },
      select: { id: true },
    });
  },

  /**
   * The payment an event is about, by the provider's reference and/or ours: when both are
   * sent, both must match. Only payments of this provider, so one provider can never move
   * another provider's payment.
   */
  findPayment(
    provider: string,
    ref: { providerReference: string | null; reference: string | null },
  ) {
    if (!ref.providerReference && !ref.reference) return Promise.resolve(null);
    return prisma.payments.findFirst({
      where: {
        provider,
        ...(ref.providerReference && { provider_reference: ref.providerReference }),
        ...(ref.reference && { reference: ref.reference }),
      },
      select: webhookPaymentSelect,
    });
  },
};
