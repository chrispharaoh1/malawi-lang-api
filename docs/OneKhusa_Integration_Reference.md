# OneKhusa Integration Reference

Status: working reference, written 2026-12-15 from the public OneKhusa documentation.
Purpose: everything the backend needs to know to add OneKhusa as a payment provider (sandbox first, then live).

Rules for this document:
- "Confirmed" means the docs state it. "Not stated" means the docs page we read does not say. "Open question" means we must ask OneKhusa support or test in the sandbox before building on it.
- Do not guess endpoint paths, field names or secrets. Anything marked "Not stated" is verified in the sandbox first and then written here.
- Never put real keys, secrets, the organisation ID or the merchant account number in this file or in git. They live in the backend `.env` only.

Sources (all under https://docs.onekhusa.com):
- /getting-started/quick-integration
- /api-reference/introduction
- /api-reference/get-started/getaccesstoken
- /api-reference/collections/request-to-pay-initiate
- /api-reference/collections/request-to-pay-add-fake-transaction
- /api-reference/connectors/getAll
- /api-reference/webhooks/webhookevents
- /api-reference/webhooks/collectionswebhook
- /api-reference/webhooks/verify-webhook
- /getting-started/mastering-webhooks
- /getting-started/transaction-status-and-response
- /getting-started/error-handling
- /getting-started/idempotency
- /getting-started/rate-Limiting
- /getting-started/transaction-fee-rule
- /getting-started/settlement-of-funds
- /sdk/get-started/introduction (C# SDK only; no Node SDK is documented)

---

## 1. The most important finding: how OneKhusa collects money

OneKhusa collections use a **Request To Pay with a Timed Account Number (TAN)**. This is not a "push a prompt to the customer's phone" flow and it is not a hosted card page.

1. Our server calls Request To Pay with the amount, a description and a unique reference.
2. OneKhusa answers with a **TAN** (a short number that always starts with "1") and an expiry time. The TAN lives **15 minutes**.
3. The customer sends money **from their own bank or mobile money app** (Airtel Money, bank app, internet banking, USSD, and so on), entering the **TAN as the account number** and the **exact amount**.
4. If the TAN has not expired and the TAN and amount match, the funds are credited to our merchant account and OneKhusa sends a `payrequest.success` webhook (and `payment.success` for the collection).
5. If the payment is later reversed: `payrequest.reversed` and `payment.reversed`.

What this means for our platform:
- The current "approve on your phone" mobile money screen does not match this flow. The customer must be **shown the TAN, the amount, the expiry countdown and step-by-step instructions** ("open your bank or mobile money app, choose pay to account, enter this number and this exact amount").
- Our payment method list needs a new flow kind for it (see section 9): `flow: "reference"` alongside `redirect`, `phone`, `bank`.
- Amount mismatch means the customer's money is not credited to the request. The UI must show the exact amount and warn clearly.
- Request To Pay is **CM only** (see section 8): the merchant (us) bears the fee, not the customer.

**Card payments:** the fee and settlement pages mention card payments (local card T+1, international card T+2), but none of the pages we read documents a card collection endpoint, a hosted checkout, or card test numbers. **Open question** for OneKhusa support (section 11).

---

## 2. Base URLs and environments

| Environment | Base URL | Notes |
|---|---|---|
| Sandbox | `https://api.onekhusa.com/sandbox/v1` | Confirmed on the token, simulation and connectors pages |
| Live | `https://api.onekhusa.com/live/v1` | Stated on the quick-integration page only; the API reference page says live is activated through the web portal after KYC |

Make the base URL a setting (`ONEKHUSA_BASE_URL`), never hard-coded. Default to sandbox.

Going live (from the docs): complete KYC in the portal, top up the live account only through connector channels (USSD, mobile app, internet banking), and **replace the webhook URLs with the production endpoints**.

---

## 3. Credentials and where they come from

Created in the OneKhusa portal:
- **API Key** and **API Secret** pair: Developers, then API Keys. The secret is exactly **45 characters**.
- **Organisation ID**: Settings, then Profile. The docs mark it sensitive. Do not share it.
- **Merchant Account Number**: the Merchants menu. An integer of **8 digits** (10000000 to 99999999).
- **Webhook secret(s)**: Developers, then Webhooks, then Manage, then View. See section 7.

Proposed backend environment variables (names are ours; add them to `.env.example` with empty values and to the environment guide):

| Variable | Meaning |
|---|---|
| `ONEKHUSA_BASE_URL` | Sandbox or live base URL |
| `ONEKHUSA_API_KEY` | API key |
| `ONEKHUSA_API_SECRET` | API secret (45 characters) |
| `ONEKHUSA_ORGANISATION_ID` | Organisation ID (sensitive) |
| `ONEKHUSA_MERCHANT_ACCOUNT_NUMBER` | 8-digit merchant account number |
| `ONEKHUSA_WEBHOOK_SECRET` | Webhook secret; may need to become one per event (open question, section 7) |
| `ONEKHUSA_COLLECTION_USER` | The "user" email registered under the merchant account, sent as the initiating user |

Secrets stay in the environment only (same rule as the PayPal secrets): never in the database in clear text, never in logs, never in the OpenAPI file, never in test fixtures.

---

## 3.1 Get an access token (confirmed)

`POST {base}/account/getAccessToken`

Headers: `Content-Type: application/json`; `Accept-Language` optional (default `en`).

Body (all required):
```json
{
  "apiKey": "<api key>",
  "apiSecret": "<45 character secret>",
  "organisationId": "<organisation id>",
  "merchantAccountNumber": 12345678
}
```

Response 200:
```json
{
  "accessToken": "<JWT>",
  "expiresOn": "2026-12-15T10:00:00.000Z",
  "expiryInMinutes": 5
}
```

Rules:
- Tokens last **5 minutes**. No refresh endpoint is documented: call this endpoint again.
- A token is bound to one merchant account and organisation. Sharing it across accounts gives a validation error.
- Implementation: keep the token in memory only, request a new one when it has under about 30 seconds left, and share one in-flight token request between concurrent payments (single-flight). On a 401 (E901), fetch a new token and retry the call once.
- All later calls send `Authorization: Bearer <accessToken>`.

---

## 4. Collections

### 4.1 Request To Pay: initiate (partly documented)

Documented: it needs `Authorization: Bearer <accessToken>`. Its response is documented. The page does **not** state the HTTP method, the exact path, or the exact JSON field names.

Request fields (names inferred from the labels on the page; **verify exact names in the sandbox**):

| Meaning | Rules |
|---|---|
| Merchant account number | An active 8-digit account on OneKhusa |
| Amount | Total checkout amount the customer must pay (example 8375000) |
| Description | Goods or services (example "Samsung 85inch TV purchase") |
| Reference | **Unique, 5 to 25 alphanumeric characters** (example `1020XDFS76GS777`). Used to reconcile through the webhook |
| User | The background user under the merchant account who initiates the request (email) |

Response 200 (names to be verified):
- Merchant account number
- **TAN**: always starts with "1" (example `11005533`)
- Expiry time (example `2026-01-05T10:01:56.412Z`)
- Expiry minutes: `15`

By analogy with the documented sandbox path `/collections/requestToPay/addFakeTransaction`, the initiate path is probably `POST {base}/collections/requestToPay/initiate`. **This is a guess. Do not code it until it is confirmed** (open question 1).

Our own reference rule (important): our payment `reference` sent to OneKhusa must be **5 to 25 alphanumeric characters, no dashes or underscores**. Our payment ids and invoice numbers contain dashes (for example `PAY-0004`), so generate a separate provider reference, for example `P` + 12 to 20 characters of base36 derived from the payment id, store it on the payment, and map webhooks back with it.

Idempotency: send `X-Idempotency-Key` (section 6).

### 4.2 Simulate a customer paying (sandbox only, documented)

`POST https://api.onekhusa.com/sandbox/v1/collections/requestToPay/addFakeTransaction`

Headers: `Authorization: Bearer <token>`; `Accept-Language` optional; `X-Idempotency-Key` recommended; `Content-Type: application/json`.

Body (all required):
```json
{
  "merchantAccountNumber": 12345678,
  "transactionAmount": 8375000.00,
  "connectorId": 212188,
  "timedAccountNumber": "11005533",
  "currencyCode": "MWK",
  "capturedBy": "user@example.com"
}
```
- `connectorId`: the bank or mobile network operator the "customer" used (get the real list from Get All Connectors).
- `currencyCode` must match the merchant account's currency.
- `capturedBy` must be a user registered under the merchant account.
- The Request To Pay **must already have been initiated**; otherwise the API errors that the transaction does not exist.
- On success OneKhusa fires the webhook to our endpoint, so this is how we test the whole loop (initiate, TAN, simulated payment, webhook, our payment turns succeeded).

Response 200 (documented structure): `beneficiary`, `source`, `transaction` (including `transactionReferenceNumber`, `transactionFee`, `transactionStatusCode` such as `S`, `transactionStatusName`, `responseCode` such as `S100`, `responseMessage`, `bridgeReferenceNumber`, `dateCreated`) and `statusCode` (0).

Sandbox test top-up: the Merchant Account Topup endpoint exists in the sandbox with a maximum of 5,000,000,000.00 per load (path not captured).

### 4.3 Connectors

`GET {base}/core/connectors/GetAll` with `Authorization: Bearer <token>` (documented).

Response per connector: `connectorId`, `connectorName`, `connectorCode`, `connectorDescription`, `channelCode` (for example `M` for mobile network operator, `B` for bank), `channelName`, `switchMerchantId`, `logoBase64`, `logoFormat`, `isActive`.

The documentation example lists Airtel Money (id 769375, code `EEE`, `isActive: false`) and FDH Bank Limited (id 769356, code `FDH`, `isActive: true`). TNM Mpamba is **not** listed in the example. The real list for our merchant account is read at runtime (and cached); do not hard-code connector ids. **Open question:** which connectors (Airtel Money, TNM Mpamba, banks) are active for our account in live.

---

## 5. Statuses and response codes

Response code structure: the second character is the outcome type: **S** successful, **E** error, **R** reviewed, **X** rejected. The last three digits identify the specific response.

| Code | Meaning | Our action |
|---|---|---|
| `S100` | Successful transaction | Settlement confirmed: mark the payment succeeded |
| `E205` | Network did not respond (timeout) | Downstream timeout: poll or retry later; do not fail yet |
| `E229` | Insufficient funds | Payment failed (customer balance) |
| `E231` | Customer cancellation | Payment cancelled by the customer |
| `E248` | Issuer inoperative (named in text, not in the table) | Treat as temporary failure |

Transaction status code seen in examples: `S` (Success), status name "Success". The full list of transaction status values is **not stated** on the page we read (open question). Do not mark anything succeeded from anything except `S` plus a verified webhook or a verified inquiry.

Generic API error codes (RFC 7807-style body with `type`, `title`, `status`, `errorCode`, `detail`, `instance`, `errors`):

| Code | Meaning |
|---|---|
| E900 | Validation error |
| E901 | Unauthorized |
| E902 | Forbidden |
| E903 | Not found |
| E904 | Request timeout |
| E905 | Too many requests per merchant account |
| E906 | Cache service unavailable |
| E907 | Duplicate idempotency key, or failure storing idempotency data |
| E950 | OneKhusa internal error |
| E951 | Service under maintenance |
| E952 | Service unavailable |
| E953 | API gateway timeout |

HTTP statuses: 200 OK, 201 Created, 202 Accepted (queued; webhook or email follows), 204 No Content (for example a transaction that does not exist), 400 bad request or business validation, 401 unauthorized, 402 request failed by business rules, 403 forbidden, 404 not found, 409 conflict (for example duplicate idempotency key), 424 downstream provider failed, 429 rate limit (retry with exponential backoff), 500/502/503/504 server errors.

Mapping to our payment statuses (proposal):
- Request created, TAN issued: `pending`
- TAN expired with no payment: `expired` (we added this status in B1)
- `S100` plus verified webhook: `succeeded`
- `E229`, other `E` codes: `failed`
- `E231`: `cancelled`
- `payment.reversed` or `payrequest.reversed`: refund or reversal handling (new, see section 9)

---

## 6. Idempotency (confirmed)

- Header: `X-Idempotency-Key: <unique value>`.
- Format: **15 to 80 characters**, letters, digits and dashes only, case-sensitive, unique per request.
- **Required** for collection transactions, disbursements and any irreversible or financial action. Requests without a valid key are rejected.
- Keys are remembered for **24 hours**; after that the same key is processed again.
- Retrying with the same key processes the request once. The replay response format is **not stated** (open question).
- A reused key with a different payload: **not stated**. Never reuse a key for a different operation. Error codes: E907 and HTTP 409.
- Proposal: use the key `ok-<our payment attempt uuid>` (a UUID has 36 characters and dashes, so it is valid). One key per payment attempt, stable across retries of the same attempt, new for a new attempt. This matches decision D35 in the frontend.

---

## 7. Webhooks

Configure in the portal: Developers, then Webhooks, with a public HTTPS endpoint that accepts POST with JSON.

Events:
- Collections: `payment.success`, `payment.reversed`, `payrequest.success`, `payrequest.reversed`
- Batch disbursements: `batch.received`, `batch.failed`, `batch.payout.success`, `batch.payout.failed`, `batch.payout.reversed`
- Single disbursements: `payout.success`, `payout.failed`, `payout.reversed`

We need only the four collection events now. Subscribe to all four (the docs advise subscribing to the reversed events).

Payload fields (collections): `connectorId`, `sourceAccountNumber`, `sourceAccountName`, `sourceInstitution`, `sourceReferenceNumber`, `beneficiaryAccountNumber`, `transactionReferenceNumber`, `transactionDescription`, `transactionAmount`, `transactionFee`, `transactionDate`, `transactionStatusCode`, `transactionCode`, `responseCode`, and an optional `metaData` object with `timedAccountNumber`, `referenceNumber`, `sourceDescription`. In the example, success is `transactionStatusCode: "S"`, `transactionCode: "BAM"`, `responseCode: "S100"`.

Signature verification (confirmed on the verify page):
- Read the **raw, unparsed request body** (before JSON parsing). Our Express webhook route must use a raw body parser for this path.
- Algorithm: **HMAC-SHA512** over the raw body, compared as **lowercase hex**, using a **constant-time** comparison (`crypto.timingSafeEqual`).
- Signature header: `X-OneKhusa-Webhook-Signature`. Event header: `X-OneKhusa-Webhook-Event`.
- The verify page says to use the secret **for the specific event**; a secret from a different event makes verification fail. Get it in Developers, Webhooks, Manage, View.
- Only finalise a payment if the signature matches. Never trust a webhook without verifying it.

**Inconsistencies in the docs to settle in the sandbox** (open question 3):
- The signature header is written as `X-OneKhusa-Webhook-Signature` on two pages and `X-OneKhusa-Signature` on the webhooks guide.
- The event header is written as `X-OneKhusa-Webhook-Event` on one page and `OneKhusa-Webhook-Event` on another.
- One page implies one secret per event; another mentions a single merchant webhook signature.
Implementation rule until settled: accept either header spelling, support a secret per event with a fallback to one shared secret, log (without secret values) which header and secret matched, and fail closed when nothing matches.

Delivery behaviour (confirmed):
- Reply **HTTP 200 immediately** with a short string body (for example "acknowledged"). A 500, a 404 or a response slower than **30 seconds** counts as a failure and starts retries.
- Retries: **sandbox 50 retries over 1 day; live unlimited retries over 7 days.** After that the notification is marked failed and we must run a transaction inquiry.
- Duplicates can arrive: look up the transaction reference; if the payment is already succeeded, return 200 and do nothing.
- Hand the payload to a background job and keep the endpoint light (we already use pg-boss).
- Run a scheduled job that checks payments stuck in `pending` beyond the retry period against the API (transaction inquiry endpoint; **path not captured**, open question).

Our webhook handling must also match payments by our stored provider reference (section 4.1), check the amount and currency against the invoice, and record the raw event for audit (without secrets).

---

## 8. Fees, currency and settlement

Fee rule per merchant account: **CC** (customer pays the fee) or **CM** (merchant pays the fee).
- **Request To Pay TAN payments support CM only.** The platform bears the fee. Example from the docs: base MWK 30,000 with fee MWK 1,500 gives the merchant MWK 28,500 settled. Sending `feeDeductionRule: "CC"` to a CM-only endpoint returns 400.
- Per-channel rates are not stated. **Open question:** the fee schedule, so we can price it into our service fees.
- The fee appears in the webhook as `transactionFee`. Record it on the payment.

Currency: `currencyCode` must match the merchant account currency (the examples use `MWK`). Whether a USD merchant account or USD collection is possible is **not stated**. PayPal remains our USD route until OneKhusa confirms otherwise.

Settlement (automatic, not configurable):
| Method | When |
|---|---|
| Local mobile money wallet and bank account payments | T+0: within 10 minutes |
| Local card payments and direct MNO push payments | T+1: within 24 hours |
| International card and cross-border payments | T+2: 2 business days, held for risk checks |

Captured funds sit in "Pending Balance", then move to "Available Balance" (eligible for payout or auto-sweep). In the sandbox, T+1 and T+2 settle within 10 minutes. How to withdraw to our bank account, and any limits or minimums, are **not stated** (open question).

---

## 9. How this fits our backend and frontend

Existing pieces (from B1 and F8): a payment provider interface; a simulator provider with a signed webhook; `GET /public/payment-methods` with `currency`, `flow`, `fields`, `logo_url`; `POST /invoices/{id}/payments` returning a `next_action`; payment statuses including `cancelled` and `expired` and `expires_at`; `Idempotency-Key`; PayPal behind the same interface.

Proposed OneKhusa provider (behind the same interface):

1. **Provider name `onekhusa`**, enabled only when its environment variables are present. Sandbox by default. Live requires the same explicit live switch we use for PayPal (`PAYMENT_PROVIDER_MODE=live`).
2. **New flow kind `reference`** in `GET /public/payment-methods`, for methods paid by sending money to a number. Fields returned by the payment create call in `next_action`:
```json
{
  "type": "reference",
  "reference": {
    "account_number": "11005533",
    "amount": "8375000.00",
    "currency": "MWK",
    "expires_at": "2026-12-15T10:15:00.000Z",
    "instructions_key": "onekhusa_tan"
  }
}
```
   The frontend shows the TAN, the exact amount, a countdown, and instructions (Chichewa and English), and then polls `GET /payments/{id}` as it already does. It never marks anything paid itself.
3. **Methods offered through OneKhusa:** "Mobile money and bank transfer (pay with a reference number)" as one method, or one per connector if the connector list makes that clearer. Airtel Money and TNM Mpamba logos stay in the list of logos we supply.
4. **Create payment:** get token (cached), create our payment row with a provider reference (5 to 25 alphanumeric characters), call Request To Pay with `X-Idempotency-Key`, store the TAN and its expiry on the payment, return `next_action: reference`. Never log the access token, API secret or organisation ID.
5. **Webhook endpoint** `POST /webhooks/payments/onekhusa` (raw body, HMAC-SHA512, constant-time, either header spelling, per-event secret with fallback, return 200 immediately, enqueue a job, dedupe by `transactionReferenceNumber`).
6. **Expiry:** the existing expiry job marks a pending TAN payment `expired` after 15 minutes plus a small grace period, then makes a late `payrequest.success` confirm the payment (as we already do for the simulator).
7. **Reversals:** `payment.reversed` and `payrequest.reversed` create a reversal record and notify staff; payments are never silently reduced.
8. **Reconciliation job:** every few minutes, check pending payments older than a threshold through the transaction inquiry endpoint.
9. **Sandbox e2e:** a development-only helper (never in production) that calls `addFakeTransaction` for a given payment, so the frontend e2e and manual tests can complete the loop without a phone.
10. **Cards:** keep the simulator card step for development and add a real card provider only after OneKhusa confirms a card collection API (open question 5). Until then the card method is not offered in live.
11. **Money:** amounts stay decimal strings end to end; never convert through floating point.

---

## 10. Limits and operational rules

- Rate limit: **50 requests per second per merchant account**. Headers on limited requests: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (Unix time). HTTP 429 and error code E905: back off exponentially.
- Timeouts: set client timeouts (about 15 seconds) and treat E904, E953, 424 and 5xx as retryable with the **same** idempotency key.
- TAN lifetime: 15 minutes. If the customer needs more time, create a new attempt (new idempotency key, new TAN) and cancel the old one in our system.
- SDK: only a C# SDK is documented. We use plain HTTPS calls from Node with our own small client.
- Sandbox Airtel Money may be inactive in the documentation example; the sandbox connector list decides what we can simulate.

---

## 11. Open questions (ask OneKhusa support or test in the sandbox before building)

1. The exact method, path and JSON field names for Request To Pay initiate, and a full example request.
2. The transaction inquiry endpoint (to check a payment's status) and the full list of transaction status values, and which are final.
3. Webhook details: the exact signature and event header names, one secret per event or one for all, and IP addresses to allow.
4. Which connectors (Airtel Money, TNM Mpamba, banks) are active for our merchant account in sandbox and in live, and their ids.
5. Card payments: is there a card collection API or hosted checkout, and sandbox test cards? Are local and international cards both available to us?
6. The response on an idempotent replay, and on a reused key with a different body.
7. Fees: the schedule per channel for CM collections, and whether we can pass fees to customers in any flow.
8. Currencies: can the merchant account collect in USD?
9. Withdrawal of settled funds to our bank account: process, limits, minimums, timing.
10. Reversals: how often they happen, how we are told why, and what the customer's refund path is.
11. KYC list of documents for going live, and the time it takes.

---

## 12. Suggested build order

1. Create the sandbox account, keys, merchant account number and the webhook URL (a public tunnel such as the one OneKhusa can reach; localhost is not reachable). Put the values in the backend `.env` (never commit).
2. Answer open questions 1 to 3 in the sandbox with a small script (get token, list connectors, initiate, simulate, receive a webhook). Update this document with the verified paths and header names.
3. Implement the provider, webhook route, expiry and reconciliation behind the existing provider interface, with unit tests that use a mock of the OneKhusa API (no real calls in tests).
4. Add the `reference` flow to the frontend pay page, with the TAN countdown and instructions (English first, Chichewa from the owner).
5. Sandbox end-to-end with `addFakeTransaction`.
6. Go-live checklist: KYC, live keys, production webhook URLs, `PAYMENT_PROVIDER_MODE=live`, a small real payment, and a real reconciliation check.
