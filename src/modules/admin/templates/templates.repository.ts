import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const templateSelect = {
  id: true,
  code: true,
  channel: true,
  subject: true,
  body: true,
  version: true,
  is_active: true,
  updated_at: true,
  language_id: true,
  languages: { select: { code: true } },
} satisfies Prisma.notification_templatesSelect;
export type TemplateRow = Prisma.notification_templatesGetPayload<{
  select: typeof templateSelect;
}>;

const historySelect = {
  id: true,
  template_id: true,
  version: true,
  action: true,
  subject: true,
  body: true,
  is_active: true,
  changed_fields: true,
  changed_at: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.notification_template_historySelect;
export type HistoryRow = Prisma.notification_template_historyGetPayload<{
  select: typeof historySelect;
}>;

export interface HistoryInput {
  templateId: string;
  version: number;
  action: 'original' | 'create' | 'edit' | 'reset';
  subject: string | null;
  body: string;
  isActive: boolean;
  changedFields: string[];
  changedBy: string | null;
  changedAt?: Date;
}

export const adminTemplatesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /** Language ids by code (en, ny). */
  async languageIds(): Promise<Map<string, string>> {
    const rows = await prisma.languages.findMany({
      where: { code: { in: ['en', 'ny'] } },
      select: { id: true, code: true },
    });
    return new Map(rows.map((r) => [r.code, r.id]));
  },

  /**
   * Every version matching the filters, highest version first (the service keeps the current
   * one of each event, channel and language). Small: about 40 events x 3 channels x 2
   * languages, plus older versions.
   */
  listVersions(where: Prisma.notification_templatesWhereInput) {
    return prisma.notification_templates.findMany({
      where,
      select: templateSelect,
      orderBy: [{ code: 'asc' }, { channel: 'asc' }, { version: 'desc' }],
    });
  },

  findById(id: string, db: Db = prisma) {
    return db.notification_templates.findUnique({ where: { id }, select: templateSelect });
  },

  /** The current (highest version) template of an event, channel and language, if any. */
  findCurrent(code: string, channel: string, languageId: string, db: Db = prisma) {
    return db.notification_templates.findFirst({
      where: { code, channel, language_id: languageId },
      orderBy: { version: 'desc' },
      select: templateSelect,
    });
  },

  /** The newest history entry of each template (who changed it last). */
  async latestChanges(templateIds: readonly string[]): Promise<Map<string, HistoryRow>> {
    if (templateIds.length === 0) return new Map();
    const rows = await prisma.notification_template_history.findMany({
      where: { template_id: { in: [...templateIds] } },
      select: historySelect,
      orderBy: [{ changed_at: 'desc' }, { version: 'desc' }],
      distinct: ['template_id'],
    });
    return new Map(rows.map((r) => [r.template_id, r]));
  },

  hasHistory(templateId: string, db: Db = prisma) {
    return db.notification_template_history
      .count({ where: { template_id: templateId } })
      .then((n) => n > 0);
  },

  async listHistory(templateId: string, page: { skip: number; take: number }) {
    const where = { template_id: templateId };
    const [rows, count] = await Promise.all([
      prisma.notification_template_history.findMany({
        where,
        select: historySelect,
        orderBy: [{ changed_at: 'desc' }, { version: 'desc' }],
        ...page,
      }),
      prisma.notification_template_history.count({ where }),
    ]);
    return { rows, count };
  },

  insertHistory(tx: Tx, h: HistoryInput) {
    return tx.notification_template_history.create({
      data: {
        template_id: h.templateId,
        version: h.version,
        action: h.action,
        subject: h.subject,
        body: h.body,
        is_active: h.isActive,
        changed_fields: h.changedFields,
        changed_by: h.changedBy,
        ...(h.changedAt && { changed_at: h.changedAt }),
      },
      select: { id: true },
    });
  },

  /**
   * Saves a change only if the template is still at `version` (optimistic concurrency).
   * Returns false when someone else changed it first.
   */
  async updateIfVersion(
    tx: Tx,
    id: string,
    version: number,
    data: { subject: string | null; body: string; isActive: boolean; variables: string[] },
  ): Promise<boolean> {
    const result = await tx.notification_templates.updateMany({
      where: { id, version },
      data: {
        subject: data.subject,
        body: data.body,
        is_active: data.isActive,
        variables: data.variables,
        version: version + 1,
        updated_at: new Date(),
      },
    });
    return result.count === 1;
  },

  create(
    tx: Tx,
    data: {
      code: string;
      channel: string;
      languageId: string;
      version: number;
      subject: string | null;
      body: string;
      isActive: boolean;
      variables: string[];
    },
  ) {
    return tx.notification_templates.create({
      data: {
        code: data.code,
        channel: data.channel,
        language_id: data.languageId,
        version: data.version,
        subject: data.subject,
        body: data.body,
        is_active: data.isActive,
        variables: data.variables,
      },
      select: templateSelect,
    });
  },

  /** The signed-in staff member's own addresses, for test sends. */
  staffContact(userId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: {
        email: true,
        email_verified_at: true,
        phone: true,
        phone_verified_at: true,
      },
    });
  },
};
