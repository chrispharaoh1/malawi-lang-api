/*
 * Chapters of docs/api-reference and the hand-written UI notes per resource group.
 *
 * Screens are described in generic terms (e.g. "client project detail"); they are mapped to
 * wireframes later. Related endpoints are checked by the generator: a key that is not an
 * endpoint of the reference fails the run.
 */

export interface Chapter {
  file: string;
  title: string;
  intro: string;
}

export const CHAPTERS: Chapter[] = [
  {
    file: 'auth.md',
    title: 'Authentication and account',
    intro: 'Sign-up, sign-in, tokens, email verification, passwords and invitations.',
  },
  {
    file: 'public.md',
    title: 'Public website',
    intro: 'Unauthenticated catalogue, showcase content and website forms.',
  },
  {
    file: 'client.md',
    title: 'Client portal',
    intro:
      'Everything a signed-in client (and any signed-in user, for profile, notifications and messages) uses: projects, files, quotes, invoices, payments, deliverables, messages and support.',
  },
  {
    file: 'admin-requests-projects-quotes.md',
    title: 'Admin: dashboard, requests, projects, deliverables and quotes',
    intro: 'Staff intake and order management.',
  },
  {
    file: 'admin-tasks-quality.md',
    title: 'Admin: tasks, quality, glossaries and AI',
    intro: 'Work assignment, quality review and linguistic resources.',
  },
  {
    file: 'admin-clients-users-linguists.md',
    title: 'Admin: clients, users, roles and linguists',
    intro: 'Accounts, organisations, roles and permissions, linguist profiles, tags and notes.',
  },
  {
    file: 'admin-finance-pricing.md',
    title: 'Admin: finance and pricing',
    intro: 'Invoices, payments, proofs, refunds, payouts, services, languages and price rules.',
  },
  {
    file: 'admin-cms-voice.md',
    title: 'Admin: website content and voice artists',
    intro:
      'Pages, sections, media, portfolio, partners, testimonials, FAQs, team, stats and voice artists.',
  },
  {
    file: 'admin-support-audit-settings.md',
    title: 'Admin: support, audit, settings and reports',
    intro:
      'Support inbox, enquiries, conversations, audit log, settings, integrations, templates and reports.',
  },
  {
    file: 'work.md',
    title: 'Linguist workspace',
    intro:
      'Tasks assigned to the signed-in linguist and the transcript, subtitle, translation and voice-over editors.',
  },
  {
    file: 'webhooks-ops.md',
    title: 'Webhooks, operations and partner API',
    intro:
      'Payment provider webhooks, health and version checks, development-only routes and the (planned) partner API.',
  },
];

const ADMIN: [RegExp, string][] = [
  [
    /^\/admin\/(dashboard|requests|projects|deliverables|quotes|saved-views|bundles)\b/,
    'admin-requests-projects-quotes.md',
  ],
  [
    /^\/admin\/(tasks|quality|glossaries|glossary-terms|style-guides|translation-memory|ai)\b/,
    'admin-tasks-quality.md',
  ],
  [
    /^\/admin\/(clients|organisations|users|roles|permissions|linguists|tags|data-requests|\{entityType\})/,
    'admin-clients-users-linguists.md',
  ],
  [
    /^\/admin\/(finance|invoices|payments|payment-proofs|refunds|payouts|promo-codes|tax-rates|wallets|services|languages|turnaround-options|price-rules|price-modifiers|pricing|exchange-rates)\b/,
    'admin-finance-pricing.md',
  ],
  [/^\/admin\/(cms|voice-artists|legal-documents|newsletter)\b/, 'admin-cms-voice.md'],
  [/^\/admin\//, 'admin-support-audit-settings.md'],
];

/** The chapter file of a path (spec style, relative to /api/v1 when under it). */
export function chapterOf(path: string, outsideApi: boolean): string {
  if (outsideApi) return 'webhooks-ops.md';
  if (/^\/(health|version|webhooks|partner|events)\b/.test(path)) return 'webhooks-ops.md';
  if (path.startsWith('/auth/')) return 'auth.md';
  if (path.startsWith('/public/')) return 'public.md';
  if (path.startsWith('/work/')) return 'work.md';
  if (path.startsWith('/admin/')) return ADMIN.find(([re]) => re.test(path))![1];
  return 'client.md';
}

export interface UiNote {
  /** Matches "METHOD /path" (spec style). First match wins. */
  match: RegExp;
  screen: string;
  notes?: string;
  related?: string[];
}

/** UI notes by resource group, most specific first. */
export const UI_NOTES: UiNote[] = [
  // Auth
  {
    match: /^POST \/auth\/register$/,
    screen: 'sign-up form',
    notes:
      'On 201 show "check your email"; the account can sign in before verifying, but some actions need a verified email.',
    related: ['POST /auth/verify-email', 'POST /auth/login'],
  },
  {
    match: /^POST \/auth\/(login|google)$/,
    screen: 'sign-in form',
    notes:
      'Keep the access token in memory and the refresh token in secure storage. After 10 failed attempts the account is locked for 15 minutes.',
    related: ['POST /auth/refresh', 'GET /me'],
  },
  {
    match: /^POST \/auth\/refresh$/,
    screen: 'no screen: token refresh in the API client',
    notes:
      'Call when any request returns 401 TOKEN_EXPIRED, then retry the original request once. Each refresh returns a new refresh token; the old one stops working. Queue concurrent requests behind one refresh.',
    related: ['POST /auth/login'],
  },
  {
    match: /^POST \/auth\/logout(-all)?$/,
    screen: 'account menu (sign out) and security settings (sign out everywhere)',
  },
  {
    match: /^POST \/auth\/verify-email/,
    screen: 'email verification landing page (link from the email)',
    related: ['POST /auth/verify-email/resend'],
  },
  {
    match: /^POST \/auth\/password\//,
    screen: 'forgot password and reset password pages',
    notes: 'Forgot always answers the same way, whether or not the email exists.',
  },
  {
    match: /^POST \/auth\/invitations\/accept$/,
    screen: 'accept invitation page (link from the invitation email)',
    related: ['POST /auth/login'],
  },
  { match: /^\w+ \/auth\//, screen: 'account security' },
  // Profile
  { match: /^\w+ \/me\/consents/, screen: 'privacy and consents settings' },
  {
    match: /^\w+ \/me\/(avatar|password)/,
    screen: 'profile settings',
    notes:
      'Avatars are at most 2 MB (AVATAR_MAX_BYTES = 2 097 152 bytes; png, jpg or webp); a larger file gets 413 FILE_TOO_LARGE, so check the size before sending.',
  },
  {
    match: /^\w+ \/me\b/,
    screen: 'profile settings and the app shell (name, avatar, roles, permissions)',
    notes:
      'GET /me after sign-in tells the UI the user type, roles and permissions; use it to choose the portal and hide actions the user cannot do. unread_counts.notifications feeds the bell, so no separate unread-count call is needed on start.',
  },
  {
    match: /^\w+ \/notifications/,
    screen: 'notification bell and notification list',
    notes: 'Poll unread-count (Phase 2 adds /events/stream).',
  },
  // Public
  {
    match: /^GET \/public\/config$/,
    screen:
      'app start (website and portals): currencies, file limits, contact details, which sign-in buttons to show (auth_methods)',
  },
  {
    match: /^\w+ \/public\/(services|languages|pricing|turnaround|price|estimate)/,
    screen: 'public services and pricing pages, price calculator',
  },
  {
    match:
      /^\w+ \/public\/(pages|portfolio|partners|testimonials|faqs|team|stats|voice-artists|blog|legal)/,
    screen: 'public website content pages',
  },
  {
    match: /^POST \/public\/uploads$/,
    screen: 'public forms with an attachment (quote request, audition)',
    notes: 'Upload first, then send the returned upload token with the form.',
  },
  {
    match: /^\w+ \/public\//,
    screen: 'public website forms',
    notes: 'May require a CAPTCHA token when CAPTCHA is enabled.',
  },
  // Client
  {
    match: /^GET \/dashboard\/client$/,
    screen: 'client dashboard',
    related: ['GET /projects', 'GET /invoices', 'GET /notifications/unread-count'],
  },
  { match: /^GET \/projects$/, screen: 'client project list' },
  {
    match: /^POST \/projects$/,
    screen: 'new project wizard, step 1 (project details)',
    related: [
      'GET /services/{code}/options-schema',
      'POST /service-requests/estimate',
      'POST /projects/{projectId}/service-requests',
      'POST /uploads',
      'POST /projects/{projectId}/submit',
    ],
  },
  {
    match: /^\w+ \/projects\/\{projectId\}\/(submit|cancel)$/,
    screen: 'new project wizard (final step) and client project detail',
    related: ['GET /projects/{projectId}'],
  },
  {
    match: /^\w+ \/projects\/\{projectId\}\/(timeline|summary)$/,
    screen: 'client project detail (activity and summary)',
  },
  {
    match: /^\w+ \/projects\/\{projectId\}\/files$/,
    screen: 'client project detail (files tab)',
    related: ['POST /uploads', 'GET /files/{fileId}/download'],
  },
  {
    match: /^\w+ \/projects\/\{projectId\}\/(quotes|quote-requests)$/,
    screen: 'client project detail (quotes tab)',
    related: ['GET /quotes/{quoteId}'],
  },
  {
    match: /^\w+ \/projects\/\{projectId\}\/conversation$/,
    screen: 'client project detail (messages tab)',
    related: [
      'GET /conversations/{conversationId}/messages',
      'POST /conversations/{conversationId}/messages',
    ],
  },
  {
    match: /^\w+ \/(projects\/\{projectId\}\/)?service-requests/,
    screen: 'new project wizard (services step) and client project detail (services)',
    notes: 'options follow the JSON Schema from GET /services/{code}/options-schema.',
    related: ['GET /services/{code}/options-schema', 'POST /service-requests/estimate'],
  },
  {
    match: /^\w+ \/services\//,
    screen: 'new project wizard (service options form)',
    notes: 'Render the service options form from this JSON Schema.',
  },
  {
    match: /^\w+ \/projects/,
    screen: 'client project detail',
    related: [
      'GET /projects/{projectId}/files',
      'GET /projects/{projectId}/quotes',
      'GET /projects/{projectId}/timeline',
      'GET /projects/{projectId}/conversation',
    ],
  },
  {
    match: /^\w+ \/uploads/,
    screen: 'file upload component (project wizard, project files, proofs, attachments)',
    notes:
      'Start, upload parts directly to the signed URLs (PUT), then complete. Resume by calling GET /uploads/{uploadId} to see which parts arrived.',
    related: [
      'POST /uploads',
      'POST /uploads/{uploadId}/parts',
      'POST /uploads/{uploadId}/complete',
    ],
  },
  {
    match: /^\w+ \/files\/\{fileId\}\/(download|stream)$/,
    screen: 'file list download and media player',
    notes: 'Open the returned short-lived URL straight away; do not store it.',
  },
  {
    match: /^\w+ \/files\/\{fileId\}\/waveform$/,
    screen: 'subtitle and transcript editors (waveform under the player)',
    related: ['GET /files/{fileId}/stream', 'GET /work/tasks/{taskId}/subtitles'],
    notes:
      'status "pending": ask again later (the analyse-media job runs after the upload); "unavailable": draw no waveform, the editor still works. When "ready", fetch waveform.url straight away (short-lived): BBC audiowaveform JSON v2, data = [min0, max0, min1, max1, ...] as 8-bit values, samples_per_second pairs per second.',
  },
  { match: /^\w+ \/files/, screen: 'client project detail (files tab)' },
  {
    match: /^\w+ \/quotes/,
    screen: 'client quote detail',
    notes: 'Accepting creates the invoice; go to the invoice and payment screen next.',
    related: ['GET /invoices/{invoiceId}', 'POST /invoices/{invoiceId}/payments'],
  },
  {
    match: /^\w+ \/invoices\/\{invoiceId\}\/payments$/,
    screen: 'client checkout (pay invoice)',
    notes:
      'Send an Idempotency-Key (a new UUID per payment attempt; reuse it when retrying the same attempt). Then follow next_action (redirect, approve_on_phone, upload_proof, wait, retry or none), polling poll_url every poll_after_seconds while it says so.',
    related: ['GET /payments/{paymentId}', 'POST /payments/{paymentId}/proof'],
  },
  {
    match: /^\w+ \/invoices/,
    screen: 'client invoice list and invoice detail',
    related: ['POST /invoices/{invoiceId}/payments', 'GET /invoices/{invoiceId}/pdf'],
  },
  {
    match: /^\w+ \/payments/,
    screen: 'client payment history and payment status page',
    related: ['GET /invoices/{invoiceId}'],
  },
  { match: /^\w+ \/wallet/, screen: 'client wallet' },
  {
    match: /^\w+ \/(service-requests\/\{requestId\}\/deliverables|deliverables|revisions)/,
    screen: 'client deliverable review (preview, approve or ask for changes)',
    notes:
      'GET /deliverables/{deliverableId} already includes the 20 newest revision requests; older ones: GET /deliverables/{deliverableId}/revisions.',
    related: [
      'GET /deliverables/{deliverableId}/content',
      'POST /deliverables/{deliverableId}/approve',
      'POST /deliverables/{deliverableId}/revisions',
    ],
  },
  {
    match: /^\w+ \/conversations/,
    screen: 'messages (conversation list and thread)',
    notes: 'Messages use cursor pagination: pass the returned cursor to load older messages.',
  },
  { match: /^\w+ \/support/, screen: 'client support tickets (list, new ticket, ticket thread)' },
  { match: /^\w+ \/organisation/, screen: 'organisation settings and team members' },
  { match: /^\w+ \/(bundles|events)/, screen: 'client portal' },
  // Admin
  { match: /^\w+ \/admin\/dashboard/, screen: 'admin dashboard (counts, alerts, workload)' },
  {
    match: /^\w+ \/admin\/requests\/\{requestId\}\/(generate-tasks|tasks)$/,
    screen: 'admin request detail (tasks panel)',
    related: ['GET /admin/tasks', 'POST /admin/tasks/{taskId}/assign'],
  },
  {
    match: /^\w+ \/admin\/requests\/\{requestId\}\/deliverables$/,
    screen: 'admin request detail (deliverables panel)',
    related: ['POST /admin/deliverables/{deliverableId}/publish', 'POST /uploads'],
  },
  {
    match: /^\w+ \/admin\/requests\/\{requestId\}/,
    screen: 'admin request detail',
    related: [
      'GET /admin/requests/{requestId}/history',
      'GET /admin/requests/{requestId}/deliverables',
    ],
  },
  { match: /^\w+ \/admin\/requests/, screen: 'admin request queue (list, filters, bulk actions)' },
  { match: /^\w+ \/admin\/deliverables/, screen: 'admin request detail (deliverables panel)' },
  {
    match: /^\w+ \/admin\/projects\/\{projectId\}\/quotes$/,
    screen: 'admin quote builder',
    related: ['POST /admin/pricing/test', 'POST /admin/quotes/{quoteId}/send'],
  },
  {
    match: /^\w+ \/admin\/projects/,
    screen: 'admin project list and admin project detail',
    related: ['GET /admin/projects/{projectId}', 'POST /admin/projects/{projectId}/status'],
  },
  {
    match: /^\w+ \/admin\/quotes/,
    screen: 'admin quote list and quote builder',
    related: ['POST /admin/quotes/{quoteId}/send'],
  },
  {
    match: /^\w+ \/admin\/(saved-views|bundles)/,
    screen: 'admin lists (saved filters) and service bundles',
  },
  {
    match: /^\w+ \/admin\/tasks/,
    screen: 'admin task board and task detail',
    notes:
      'To pick an assignee, call GET /admin/linguists?suitable_for_task={taskId}: only people the task can be assigned to, best first.',
    related: ['GET /admin/linguists', 'POST /admin/tasks/{taskId}/assign'],
  },
  { match: /^\w+ \/admin\/quality/, screen: 'admin quality review queue' },
  {
    match: /^\w+ \/admin\/(glossaries|glossary-terms|style-guides|translation-memory)/,
    screen: 'admin linguistic resources (glossaries, style guides, translation memory)',
  },
  { match: /^\w+ \/admin\/ai/, screen: 'admin AI settings, datasets and models' },
  {
    match: /^\w+ \/admin\/clients/,
    screen: 'admin client list and client detail',
    related: ['GET /admin/clients/{userId}/projects', 'GET /admin/clients/{userId}/invoices'],
  },
  { match: /^\w+ \/admin\/organisations/, screen: 'admin organisation detail' },
  {
    match: /^\w+ \/admin\/(roles|permissions)/,
    screen: 'admin roles and permissions editor',
    notes: 'Granting sensitive permissions asks for the current password (403 REAUTH_REQUIRED).',
    related: ['GET /admin/permissions'],
  },
  {
    match: /^\w+ \/admin\/users/,
    screen: 'admin staff users list and user detail',
    related: ['GET /admin/roles'],
  },
  {
    match: /^\w+ \/admin\/linguists/,
    screen: 'admin linguist directory, linguist profile and the assignee picker of a task',
  },
  {
    match: /^\w+ \/admin\/(tags|\{entityType\})/,
    screen:
      'tags and internal notes panel on admin detail pages (projects, requests, clients, tickets...)',
  },
  { match: /^\w+ \/admin\/data-requests/, screen: 'admin privacy requests' },
  {
    match: /^\w+ \/admin\/invoices\/\{invoiceId\}\/record-payment$/,
    screen: 'admin invoice detail (record a manual payment)',
    notes: 'Send an Idempotency-Key per attempt; large amounts ask for current_password.',
  },
  {
    match: /^\w+ \/admin\/(finance|invoices)/,
    screen: 'admin finance overview, invoice list and invoice detail',
  },
  {
    match: /^\w+ \/admin\/(payments|payment-proofs)/,
    screen: 'admin payments queue (confirm or reject payments and proofs)',
    notes: 'Large amounts ask for current_password (403 REAUTH_REQUIRED).',
  },
  {
    match: /^\w+ \/admin\/(refunds|payouts|promo-codes|tax-rates|wallets)/,
    screen: 'admin finance (refunds, payouts, promo codes, tax rates, wallets)',
  },
  {
    match:
      /^\w+ \/admin\/(services|languages|turnaround-options|price-rules|price-modifiers|pricing|exchange-rates)/,
    screen: 'admin pricing and catalogue settings',
    related: ['POST /admin/pricing/test'],
  },
  { match: /^\w+ \/admin\/cms\/media/, screen: 'admin media library' },
  { match: /^\w+ \/admin\/cms\/(pages|sections)/, screen: 'admin page editor (sections, publish)' },
  { match: /^\w+ \/admin\/cms/, screen: 'admin website content lists and editors' },
  {
    match: /^\w+ \/admin\/voice-artists/,
    screen: 'admin voice artist list and profile editor (samples, publish)',
  },
  {
    match: /^\w+ \/admin\/(legal-documents|newsletter)/,
    screen: 'admin legal documents and newsletter',
  },
  { match: /^\w+ \/admin\/support/, screen: 'admin support inbox and ticket detail' },
  { match: /^\w+ \/admin\/enquiries/, screen: 'admin enquiries inbox (website forms)' },
  { match: /^\w+ \/admin\/conversations/, screen: 'admin messages inbox' },
  { match: /^\w+ \/admin\/audit-logs/, screen: 'admin audit log (list and entry detail)' },
  {
    match: /^\w+ \/admin\/(settings|integrations|maintenance-mode)/,
    screen: 'admin system settings and integrations',
    notes: 'Some settings and integrations ask for current_password.',
  },
  {
    match: /^\w+ \/admin\/(notification-templates|notification-deliveries)/,
    screen: 'admin notification templates and delivery log',
  },
  { match: /^\w+ \/admin\/reports/, screen: 'admin reports' },
  // Work
  {
    match: /^\w+ \/work\/(dashboard|profile)/,
    screen: 'linguist dashboard and linguist profile',
    notes:
      'on_time_rate is a percentage from "0.00" to "100.00" (a decimal string with two places; show it with a % sign), or null before the first completed task.',
  },
  {
    match: /^\w+ \/work\/tasks\/\{taskId\}\/transcript$|^\w+ \/work\/transcripts/,
    screen: 'transcript editor',
    notes:
      'Opens with one call: the GET includes speakers, the brief summary and a stream URL of the media (renew it before media.expires_at). The auto-save (PUT segments) sends base_version, the last one received; 409 VERSION_CONFLICT means someone else saved first: details.current has the server state to merge with.',
    related: [
      'GET /work/tasks/{taskId}/transcript',
      'GET /work/transcripts/{transcriptId}/waveform',
      'GET /work/tasks/{taskId}/brief',
    ],
  },
  {
    match: /^\w+ \/work\/tasks\/\{taskId\}\/subtitles$|^\w+ \/work\/subtitle-tracks/,
    screen: 'subtitle editor',
    notes:
      'Opens with one call: the GET includes the brief summary and a stream URL of the media. The auto-save (PUT cues) sends base_version, the last one received; 409 VERSION_CONFLICT carries the server state in details.current.',
    related: ['GET /work/tasks/{taskId}/subtitles', 'POST /work/subtitle-tracks/{trackId}/check'],
  },
  {
    match: /^\w+ \/work\/tasks/,
    screen: 'linguist task list and task detail',
    related: [
      'GET /work/tasks/{taskId}/brief',
      'GET /work/tasks/{taskId}/files',
      'POST /work/tasks/{taskId}/start',
      'POST /work/tasks/{taskId}/submit',
    ],
  },
  { match: /^\w+ \/work\//, screen: 'linguist workspace' },
  // Operations
  { match: /^\w+ \/webhooks\//, screen: 'no screen: called by payment providers' },
  { match: /^\w+ \/(health|version)/, screen: 'no screen: monitoring and deployment checks' },
  {
    match: /^\w+ \/dev-storage/,
    screen:
      'no screen: development file storage (signed URLs point here when STORAGE_DRIVER=local)',
  },
  { match: /^\w+ \/partner\//, screen: 'no screen: partner systems (API key)' },
];
