/*
 * Notification templates (API_Endpoints.md, Admin > Notifications and templates).
 *
 * A template is the current (highest) version of one event, channel and language. Editing
 * changes that row in place and raises its version, which is also the optimistic-concurrency
 * token: PATCH sends the version it edited and gets 409 VERSION_CONFLICT when it is old.
 * Every change (create, edit, reset) adds a notification_template_history row, with an
 * "original" row first holding the text from before the first change, and is audited.
 *
 * Text rules (variables, lengths, SMS parts, safe HTML): services/notification-template-rules.
 * Chichewa text is only ever typed by staff: nothing here writes or suggests it, and only the
 * English templates have a default to reset to.
 */
import { AppError, NotFoundError } from '../../../common/errors.js';
import { maskEmail, maskPhone } from '../../../common/mask.js';
import { buildPage, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { logger } from '../../../lib/logger.js';
import { mailer } from '../../../lib/mailer.js';
import { smsProvider } from '../../../lib/sms.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import {
  NOTIFICATION_EVENTS,
  isEventKey,
  type EventDefinition,
  type EventKey,
} from '../../../services/notification-events.js';
import { templatesToSeed } from '../../../services/notification-template-defaults.js';
import {
  mustStayActive,
  renderSample,
  SAFE_TAGS,
  SMS_LIMITS,
  smsInfo,
  TEMPLATE_LIMITS,
  templateIssues,
  type TemplateChannel,
  type TemplateIssue,
} from '../../../services/notification-template-rules.js';
import {
  describeVariables,
  REQUIRED_VARIABLE_CHANNELS,
} from '../../../services/notification-template-variables.js';
import { notificationRepository } from '../../../services/notification.repository.js';
import { safeErrorMessage } from '../../../services/notification.service.js';
import { templateVariables } from '../../../services/template.service.js';
import {
  adminTemplatesRepository as repo,
  type HistoryRow,
  type TemplateRow,
} from './templates.repository.js';
import type {
  CreateTemplateBody,
  ListTemplatesQuery,
  PatchTemplateBody,
  PreviewTemplateBody,
  ResetTemplateBody,
  VersionsQuery,
} from './templates.schema.js';

const EDITED_ACTIONS = new Set(['create', 'edit']);

/** The English defaults by "code channel". */
const DEFAULTS = new Map(templatesToSeed().map((t) => [`${t.code} ${t.channel}`, t]));
const defaultFor = (row: Pick<TemplateRow, 'code' | 'channel' | 'languages'>) =>
  row.languages.code === 'en' ? DEFAULTS.get(`${row.code} ${row.channel}`) : undefined;

const notFound = () => new NotFoundError('Template not found');
const invalid = (issues: TemplateIssue[]) =>
  new AppError(422, 'TEMPLATE_INVALID', 'The template cannot be saved', { issues });
const conflict = (current: number) =>
  new AppError(409, 'VERSION_CONFLICT', 'Someone changed this template; reload it and try again', {
    current_version: current,
  });

/** Template channels the API manages (WhatsApp templates are not planned). */
const isTemplateChannel = (c: string): c is TemplateChannel =>
  c === 'email' || c === 'sms' || c === 'in_app';

function toTemplate(row: TemplateRow, last: HistoryRow | undefined) {
  const event = row.code as EventKey;
  return {
    id: row.id,
    event: row.code,
    channel: row.channel,
    language: row.languages.code,
    subject: row.channel === 'sms' ? null : row.subject,
    body: row.body,
    is_active: row.is_active,
    version: row.version,
    updated_at: row.updated_at.toISOString(),
    /** Who changed it last through the API; null when never changed (or by the seeder). */
    updated_by: last?.users ?? null,
    /** True while the latest change is a staff create or edit (the seeder leaves it alone). */
    is_edited: last ? EDITED_ACTIONS.has(last.action) : false,
    /** An English default exists to reset to. */
    has_default: defaultFor(row) !== undefined,
    variables: isEventKey(event) ? describeVariables(event, row.channel) : [],
  };
}

function toHistory(row: HistoryRow) {
  return {
    id: row.id,
    version: row.version,
    action: row.action,
    subject: row.subject,
    body: row.body,
    is_active: row.is_active,
    changed_fields: row.changed_fields,
    changed_by: row.users,
    changed_at: row.changed_at.toISOString(),
  };
}

const auditView = (t: {
  subject: string | null;
  body: string;
  is_active: boolean;
  version: number;
}) => ({
  subject: t.subject,
  body: t.body,
  is_active: t.is_active,
  version: t.version,
});

/** The current template with this id, or 404 (unknown id, an older version, or not managed). */
async function currentTemplate(
  id: string,
): Promise<TemplateRow & { event: EventKey; channel: TemplateChannel }> {
  const row = await repo.findById(id);
  if (!row || !isEventKey(row.code) || !isTemplateChannel(row.channel)) throw notFound();
  const current = await repo.findCurrent(row.code, row.channel, row.language_id);
  if (current?.id !== row.id) throw notFound();
  return { ...row, event: row.code, channel: row.channel };
}

async function withLastChange(row: TemplateRow) {
  const last = (await repo.latestChanges([row.id])).get(row.id);
  return toTemplate(row, last);
}

/**
 * Saves new text on the current template (edit or reset): in-place update guarded by the
 * version, history (with the original first) and the audit entry, in one transaction.
 */
async function saveChange(input: {
  row: TemplateRow;
  expectedVersion: number;
  next: { subject: string | null; body: string; isActive: boolean };
  action: 'edit' | 'reset';
  actorId: string;
  context: AuditContext;
}) {
  const { row, next } = input;
  const changedFields = [
    ...(next.subject !== row.subject ? ['subject'] : []),
    ...(next.body !== row.body ? ['body'] : []),
    ...(next.isActive !== row.is_active ? ['is_active'] : []),
  ];
  if (changedFields.length === 0) return row;
  const version = input.expectedVersion + 1;
  await repo.transaction(async (tx) => {
    if (!(await repo.hasHistory(row.id, tx))) {
      await repo.insertHistory(tx, {
        templateId: row.id,
        version: row.version,
        action: 'original',
        subject: row.subject,
        body: row.body,
        isActive: row.is_active,
        changedFields: [],
        changedBy: null,
        changedAt: row.updated_at,
      });
    }
    const saved = await repo.updateIfVersion(tx, row.id, input.expectedVersion, {
      ...next,
      variables: templateVariables(`${next.subject ?? ''} ${next.body}`),
    });
    if (!saved) {
      const now = await repo.findById(row.id, tx);
      throw conflict(now?.version ?? input.expectedVersion);
    }
    await repo.insertHistory(tx, {
      templateId: row.id,
      version,
      action: input.action,
      subject: next.subject,
      body: next.body,
      isActive: next.isActive,
      changedFields,
      changedBy: input.actorId,
    });
    await auditService.log({
      action:
        input.action === 'reset' ? 'notification_template.reset' : 'notification_template.update',
      entityType: 'notification_template',
      entityId: row.id,
      before: {
        ...auditView(row),
        event: row.code,
        channel: row.channel,
        language: row.languages.code,
      },
      after: {
        ...auditView({ subject: next.subject, body: next.body, is_active: next.isActive, version }),
        changed_fields: changedFields,
      },
      context: input.context,
      tx,
    });
  });
  return (await repo.findById(row.id))!;
}

export const adminTemplatesService = {
  /** GET /admin/notification-templates: the current template of each event, channel, language. */
  async list(query: ListTemplatesQuery) {
    const languages = await repo.languageIds();
    const rows = await repo.listVersions({
      channel: query.channel ? query.channel : { in: ['email', 'sms', 'in_app'] },
      ...(query.event && { code: query.event }),
      ...(query.language && { language_id: languages.get(query.language) ?? '' }),
    });
    const seen = new Set<string>();
    const q = query.q?.toLowerCase();
    const current = rows.filter((r) => {
      const key = `${r.code} ${r.channel} ${r.language_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return isEventKey(r.code);
    });
    const matching = current.filter(
      (r) =>
        (query.is_active === undefined || r.is_active === query.is_active) &&
        (!q || [r.code, r.subject ?? '', r.body].some((text) => text.toLowerCase().includes(q))),
    );
    const last = await repo.latestChanges(matching.map((r) => r.id));
    return { results: matching.map((r) => toTemplate(r, last.get(r.id))) };
  },

  async get(id: string) {
    return withLastChange(await currentTemplate(id));
  },

  /** GET /admin/notification-templates/events: variables, placeholder syntax and limits. */
  events() {
    return {
      placeholder: {
        syntax: '{{name}}',
        name_pattern: '^[a-z][a-z0-9_]*$',
        spaces_inside_braces: true,
        logic: false,
        unknown_variable: 'refused when saving (422 TEMPLATE_INVALID)',
        escaping:
          'Values are HTML-escaped in email bodies. Subjects, SMS and in-app texts are plain text.',
      },
      formats: {
        email: { subject: 'plain text, one line', body: 'HTML (allowed tags only)' },
        sms: { subject: 'none', body: 'plain text' },
        in_app: { subject: 'title, plain text', body: 'plain text' },
      },
      limits: TEMPLATE_LIMITS,
      sms: SMS_LIMITS,
      email_html: {
        allowed_tags: SAFE_TAGS,
        link_attribute: 'href',
        link_schemes: ['https', 'http', 'mailto'],
      },
      required_variables_on: REQUIRED_VARIABLE_CHANNELS,
      results: (Object.keys(NOTIFICATION_EVENTS) as EventKey[]).map((event) => {
        const definition: EventDefinition = NOTIFICATION_EVENTS[event];
        return {
          event,
          audience: definition.audience,
          account: definition.account === true,
          title: definition.title,
          variables: describeVariables(event),
        };
      }),
    };
  },

  /** POST /admin/notification-templates: a language version (e.g. the first Chichewa one). */
  async create(user: AuthUser, body: CreateTemplateBody, context: AuditContext) {
    const languageId = (await repo.languageIds()).get(body.language);
    if (!languageId) throw new NotFoundError(`Language "${body.language}" not found`);
    const existing = await repo.findCurrent(body.event, body.channel, languageId);
    if (existing) {
      throw new AppError(409, 'TEMPLATE_EXISTS', 'This template exists; edit it instead', {
        id: existing.id,
      });
    }
    const subject = body.subject ?? null;
    const issues = templateIssues({
      event: body.event,
      channel: body.channel,
      subject,
      body: body.body,
    });
    if (issues.length) throw invalid(issues);
    const isActive = body.is_active ?? true;
    const row = await repo.transaction(async (tx) => {
      const created = await repo.create(tx, {
        code: body.event,
        channel: body.channel,
        languageId,
        version: 1,
        subject,
        body: body.body,
        isActive,
        variables: templateVariables(`${subject ?? ''} ${body.body}`),
      });
      await repo.insertHistory(tx, {
        templateId: created.id,
        version: 1,
        action: 'create',
        subject,
        body: body.body,
        isActive,
        changedFields: ['subject', 'body', 'is_active'],
        changedBy: user.id,
      });
      await auditService.log({
        action: 'notification_template.create',
        entityType: 'notification_template',
        entityId: created.id,
        before: null,
        after: {
          ...auditView({ subject, body: body.body, is_active: isActive, version: 1 }),
          event: body.event,
          channel: body.channel,
          language: body.language,
        },
        context,
        tx,
      });
      return created;
    });
    return withLastChange(row);
  },

  /** PATCH /admin/notification-templates/{id}. */
  async update(user: AuthUser, id: string, body: PatchTemplateBody, context: AuditContext) {
    const row = await currentTemplate(id);
    if (body.version !== row.version) throw conflict(row.version);
    const next = {
      subject: body.subject !== undefined ? body.subject : row.subject,
      body: body.body ?? row.body,
      isActive: body.is_active ?? row.is_active,
    };
    if (row.channel === 'sms' && body.subject === undefined) next.subject = null;
    const issues = templateIssues({
      event: row.event,
      channel: row.channel,
      subject: next.subject,
      body: next.body,
    });
    if (!next.isActive && mustStayActive(row.event, row.channel, row.languages.code)) {
      issues.push({
        path: 'is_active',
        code: 'required_template',
        message:
          'Account messages (verification, password reset, invitation) cannot be switched off in English',
      });
    }
    if (issues.length) throw invalid(issues);
    const saved = await saveChange({
      row,
      expectedVersion: body.version,
      next,
      action: 'edit',
      actorId: user.id,
      context,
    });
    return withLastChange(saved);
  },

  /** POST /admin/notification-templates/preview: sample data only, never customer data. */
  preview(body: PreviewTemplateBody) {
    const text = {
      event: body.event,
      channel: body.channel,
      subject: body.subject ?? null,
      body: body.body,
    };
    const issues = templateIssues(text);
    if (issues.length) throw invalid(issues);
    const rendered = renderSample(text);
    return {
      subject: rendered.subject,
      body: rendered.body,
      text: rendered.text,
      sms: body.channel === 'sms' ? smsInfo(rendered.body) : null,
    };
  },

  /**
   * POST /admin/notification-templates/{id}/test: the saved template, rendered with sample
   * values, sent only to the signed-in staff member's own verified email or phone through the
   * normal provider (in-app: a notification in their own panel). Audited.
   */
  async test(user: AuthUser, id: string, context: AuditContext) {
    const row = await currentTemplate(id);
    const rendered = renderSample({
      event: row.event,
      channel: row.channel,
      subject: row.subject,
      body: row.body,
    });
    const contact = await repo.staffContact(user.id);
    let to: string | null = null;
    try {
      if (row.channel === 'email') {
        if (!contact?.email || !contact.email_verified_at) {
          throw new AppError(
            409,
            'NO_EMAIL',
            'Your account has no verified email address to test with',
          );
        }
        await mailer().send({
          to: contact.email,
          subject: `[Test] ${rendered.subject ?? ''}`,
          html: rendered.body,
          text: rendered.text ?? rendered.body,
        });
        to = maskEmail(contact.email);
      } else if (row.channel === 'sms') {
        if (!contact?.phone || !contact.phone_verified_at) {
          throw new AppError(
            409,
            'NO_PHONE',
            'Your account has no verified phone number to test with',
          );
        }
        await smsProvider().send({
          to: contact.phone,
          text: rendered.body,
          event: `${row.code}_test`,
        });
        to = maskPhone(contact.phone);
      } else {
        await notificationRepository.createNotification({
          userId: user.id,
          eventType: row.code,
          title: `[Test] ${rendered.subject ?? ''}`.slice(0, 200),
          body: rendered.body,
          entityType: null,
          entityId: null,
          data: { test: true },
        });
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.warn(
        {
          event: 'notification_template.test_failed',
          template_id: row.id,
          error: safeErrorMessage(err),
        },
        'Template test send failed',
      );
      throw new AppError(502, 'SEND_FAILED', 'The test message could not be sent', {
        reason: safeErrorMessage(err),
      });
    }
    await auditService.log({
      action: 'notification_template.test',
      entityType: 'notification_template',
      entityId: row.id,
      after: { channel: row.channel, version: row.version, to },
      context,
    });
    return { sent: true, channel: row.channel, to };
  },

  /** POST /admin/notification-templates/{id}/reset: back to the English default. */
  async reset(user: AuthUser, id: string, body: ResetTemplateBody, context: AuditContext) {
    const row = await currentTemplate(id);
    const fallback = defaultFor(row);
    if (!fallback) {
      throw new AppError(
        409,
        'NO_DEFAULT',
        'Only English templates have a default; Chichewa text is typed by staff',
      );
    }
    if (body.version !== undefined && body.version !== row.version) throw conflict(row.version);
    const saved = await saveChange({
      row,
      expectedVersion: row.version,
      next: { subject: fallback.subject, body: fallback.body, isActive: true },
      action: 'reset',
      actorId: user.id,
      context,
    });
    return withLastChange(saved);
  },

  /** GET /admin/notification-templates/{id}/versions: newest first, with who and what. */
  async versions(id: string, query: VersionsQuery, url: string) {
    const row = await currentTemplate(id);
    const { rows, count } = await repo.listHistory(row.id, pageArgs(query));
    return buildPage(rows.map(toHistory), count, query, url);
  },
};
