import { canTransition } from '../../services/status-machine.js';

/**
 * What the signed-in client may do with a project right now, so the portal shows only the
 * buttons that will work. Derived from the status machine (client transitions), the user's
 * permissions and role on the project, and the project's open quote, invoice and deliveries.
 * Each code matches the endpoint the button calls:
 *
 *   edit                   PATCH /projects/{id}
 *   delete                 DELETE /projects/{id}
 *   add_service            POST /projects/{id}/service-requests (and file uploads)
 *   submit                 POST /projects/{id}/submit
 *   cancel                 POST /projects/{id}/cancel
 *   request_custom_quote   POST /projects/{id}/quote-requests
 *   accept_quote           POST /quotes/{id}/accept       (the project's sent quote)
 *   decline_quote          POST /quotes/{id}/decline
 *   request_quote_changes  POST /quotes/{id}/request-changes
 *   pay_invoice            POST /invoices/{id}/payments   (the project's unpaid invoice)
 *   review_delivery        POST /deliverables/{id}/approve or .../revisions
 *
 * A code here means the call should succeed now; the endpoint still checks everything.
 */
export const PROJECT_ACTIONS = [
  'edit',
  'delete',
  'add_service',
  'submit',
  'cancel',
  'request_custom_quote',
  'accept_quote',
  'decline_quote',
  'request_quote_changes',
  'pay_invoice',
  'review_delivery',
] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

const CLOSED = new Set(['completed', 'cancelled', 'refunded']);

export interface ActionContext {
  /** The user created the project (only they may change it). */
  isOwner: boolean;
  /** The user holds requests:create. */
  canChange: boolean;
  /** Creator, or organisation owner / manager / billing contact. */
  canManageBilling: boolean;
  emailVerified: boolean;
  /** The project has a quote with status "sent". */
  hasSentQuote: boolean;
  /** The project has an issued, partly paid or overdue invoice with a balance. */
  hasPayableInvoice: boolean;
  /** Statuses of the project's service requests. */
  requestStatuses: readonly string[];
}

export function projectAllowedActions(status: string, ctx: ActionContext): ProjectAction[] {
  const actions: ProjectAction[] = [];
  const changer = ctx.isOwner && ctx.canChange;
  if (changer && !CLOSED.has(status)) actions.push('edit');
  if (changer && status === 'draft') actions.push('delete', 'add_service');
  if (changer && ctx.emailVerified && canTransition('project', status, 'submitted', 'client')) {
    actions.push('submit');
  }
  if (changer && canTransition('project', status, 'cancelled', 'client')) actions.push('cancel');
  if (!CLOSED.has(status)) actions.push('request_custom_quote');
  if (ctx.canManageBilling && status === 'quote_sent' && ctx.hasSentQuote) {
    if (ctx.emailVerified) actions.push('accept_quote');
    actions.push('decline_quote', 'request_quote_changes');
  }
  if (ctx.canManageBilling && ctx.hasPayableInvoice) actions.push('pay_invoice');
  if (ctx.canManageBilling && ctx.requestStatuses.includes('delivered')) {
    actions.push('review_delivery');
  }
  return actions;
}
