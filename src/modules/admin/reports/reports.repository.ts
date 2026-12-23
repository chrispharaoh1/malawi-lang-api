import { Prisma } from '@prisma/client';
import { STAFF_TASK_TYPES } from '../../../config/pipelines.js';
import { prisma } from '../../../lib/prisma.js';
import { FINISHED, OPEN_TASK, UNPAID_INVOICE } from '../dashboard/dashboard.repository.js';
import { TIME_GROUPS, type GroupBy, type TimeGroup } from './reports.catalogue.js';

/*
 * Admin reports: every query aggregates in SQL (no table is loaded into memory). Tables are read
 * a page at a time (LIMIT / OFFSET over the grouped or listed rows), the CSV export in batches.
 *
 * Status sets come from the admin dashboard (dashboard.repository.ts), so a report and the
 * dashboard always count the same things: FINISHED requests, OPEN_TASK tasks, UNPAID_INVOICE
 * invoices. Days, weeks (Monday first, as on the dashboard) and months are Malawi time.
 *
 * Draft projects (status 'draft') are never counted (Prompt B11b): not their requests, tasks,
 * deliveries, revisions, reviews or invoices. The dashboard leaves them out the same way.
 */

export type Row = Record<string, unknown>;

export interface ReportRange {
  /** YYYY-MM-DD, Malawi time, inclusive. */
  from: string;
  to: string;
  /** Start of "from" and end of "to" (exclusive) as instants. */
  start: Date;
  end: Date;
  now: Date;
  /** Today in Malawi, YYYY-MM-DD (compared with invoices.due_at, a date column). */
  today: string;
}

export interface ReportFilters {
  service?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  organisation?: string;
  linguist?: string;
  status?: string;
  currency?: string;
}

/** A group_by value, or "total" for one row over everything (the summary). */
export type Grouping = GroupBy | 'total';

export interface Slice {
  offset: number;
  limit: number;
}

/** A table read a page at a time. */
export interface TableQuery {
  count(): Promise<number>;
  fetch(slice: Slice): Promise<Row[]>;
}

/* ------------------------------------------------------------------------- */
/* SQL helpers                                                               */
/* ------------------------------------------------------------------------- */

const list = (values: readonly string[]) => Prisma.join(values.map((v) => Prisma.sql`${v}`));
const and = (conds: readonly Prisma.Sql[]) =>
  conds.length ? Prisma.join(conds, ' AND ') : Prisma.sql`TRUE`;
const inRange = (column: Prisma.Sql, r: ReportRange) =>
  Prisma.sql`${column} >= ${r.start} AND ${column} < ${r.end}`;

const FINISHED_SQL = list(FINISHED);
const OPEN_TASK_SQL = list(OPEN_TASK);
const UNPAID_SQL = list(UNPAID_INVOICE);
const STAFF_TASKS_SQL = list([...STAFF_TASK_TYPES]);
const CURRENCY_VALUES = (f: ReportFilters) =>
  f.currency ? Prisma.sql`(VALUES (${f.currency}))` : Prisma.sql`(VALUES ('MWK'), ('USD'))`;

const isTime = (g: Grouping): g is TimeGroup => (TIME_GROUPS as readonly string[]).includes(g);

/** "YYYY-MM-DD" of the day, week (Monday) or month a timestamp falls in, Malawi time. */
function bucket(column: Prisma.Sql, unit: TimeGroup): Prisma.Sql {
  if (!isTime(unit)) throw new Error(`Not a time group: ${String(unit)}`);
  return Prisma.sql`to_char(date_trunc(${Prisma.raw(`'${unit}'`)}, ${column} AT TIME ZONE 'Africa/Blantyre'), 'YYYY-MM-DD')`;
}

/** Every day, week or month of the range (so empty periods show as zero). */
function buckets(unit: TimeGroup, r: ReportRange): Prisma.Sql {
  if (!isTime(unit)) throw new Error(`Not a time group: ${String(unit)}`);
  return Prisma.sql`SELECT to_char(d, 'YYYY-MM-DD') AS key
    FROM generate_series(date_trunc(${Prisma.raw(`'${unit}'`)}, ${r.from}::timestamp),
                         ${r.to}::timestamp, ${`1 ${unit}`}::interval) d`;
}

const hoursBetween = (later: Prisma.Sql, earlier: Prisma.Sql) =>
  Prisma.sql`extract(epoch FROM (${later} - ${earlier})) / 3600.0`;
const round2 = (value: Prisma.Sql) => Prisma.sql`round((${value})::numeric, 2)::float8`;
const rate = (part: Prisma.Sql, whole: Prisma.Sql) =>
  Prisma.sql`round(100.0 * (${part}) / NULLIF(${whole}, 0), 1)::float8`;

interface GroupSql {
  key: Prisma.Sql;
  label: Prisma.Sql;
}

/** key and label of a grouping, from the expressions a report allows. */
function groupSql(
  g: Grouping,
  time: Prisma.Sql | null,
  options: Partial<Record<GroupBy, GroupSql>>,
): GroupSql {
  if (g === 'total') return { key: Prisma.sql`'total'`, label: Prisma.sql`'total'` };
  if (isTime(g)) {
    if (!time) throw new Error(`No time column for ${g}`);
    const b = bucket(time, g);
    return { key: b, label: b };
  }
  const found = options[g];
  if (!found) throw new Error(`Grouping ${g} not supported here`);
  return found;
}

const same = (sql: Prisma.Sql): GroupSql => ({ key: sql, label: sql });

/**
 * Zero-filled time rows: every period of the range (and every currency when `withCurrency`),
 * joined with the aggregated rows. `zero` columns default to 0, `plain` ones stay null.
 */
function fillTime(
  agg: Prisma.Sql,
  unit: TimeGroup,
  r: ReportRange,
  zero: readonly string[],
  plain: readonly string[],
  currencies: Prisma.Sql | null,
): Prisma.Sql {
  const cols = [
    ...zero.map((c) => Prisma.raw(`COALESCE(a.${c}, 0) AS ${c}`)),
    ...plain.map((c) => Prisma.raw(`a.${c} AS ${c}`)),
  ];
  if (currencies) {
    return Prisma.sql`SELECT b.key, b.key AS label, c.currency, ${Prisma.join(cols)}
      FROM (${buckets(unit, r)}) b CROSS JOIN ${currencies} AS c(currency)
      LEFT JOIN (${agg}) a ON a.key = b.key AND a.currency = c.currency`;
  }
  return Prisma.sql`SELECT b.key, b.key AS label, ${Prisma.join(cols)}
    FROM (${buckets(unit, r)}) b LEFT JOIN (${agg}) a ON a.key = b.key`;
}

/** A table over `inner`, ordered by `order` (columns of the inner rows). */
function table(inner: Prisma.Sql, order: Prisma.Sql): TableQuery {
  return {
    async count() {
      const rows = await prisma.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM (${inner}) q`;
      return rows[0]?.n ?? 0;
    },
    fetch(slice) {
      return prisma.$queryRaw<Row[]>`SELECT * FROM (${inner}) q ORDER BY ${order}
        LIMIT ${slice.limit} OFFSET ${slice.offset}`;
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Service requests                                                          */
/* ------------------------------------------------------------------------- */

/** A project that counts in reports (alias p): not draft. */
const COUNTED_PROJECT = Prisma.sql`p.status <> 'draft'`;

/** Requests of projects that are not deleted or draft (the dashboard's population). Alias sr. */
const REQUEST_JOINS = Prisma.sql`
  JOIN projects p ON p.id = sr.project_id AND p.deleted_at IS NULL AND ${COUNTED_PROJECT}
  JOIN services s ON s.id = sr.service_id
  LEFT JOIN languages ls ON ls.id = sr.source_language_id
  LEFT JOIN languages lt ON lt.id = sr.target_language_id`;

function requestConds(f: ReportFilters): Prisma.Sql[] {
  const c: Prisma.Sql[] = [];
  if (f.service) c.push(Prisma.sql`s.code = ${f.service}`);
  if (f.sourceLanguage) c.push(Prisma.sql`ls.code = ${f.sourceLanguage}`);
  if (f.targetLanguage) c.push(Prisma.sql`lt.code = ${f.targetLanguage}`);
  if (f.organisation) c.push(Prisma.sql`p.organisation_id = ${f.organisation}::uuid`);
  return c;
}

const SERVICE_GROUP: GroupSql = { key: Prisma.sql`s.code`, label: Prisma.sql`s.name` };
const PAIR_GROUP: GroupSql = {
  key: Prisma.sql`COALESCE(ls.code, '-') || COALESCE('>' || lt.code, '')`,
  label: Prisma.sql`COALESCE(ls.name, '-') || COALESCE(' → ' || lt.name, '')`,
};
const STAGE_SQL = Prisma.sql`CASE t.task_type
  WHEN 'intake_check' THEN 'intake' WHEN 'proofread' THEN 'proofread'
  WHEN 'qa_review' THEN 'review' WHEN 'deliver' THEN 'delivery' ELSE 'work' END`;
const LINGUIST_GROUP: GroupSql = {
  key: Prisma.sql`COALESCE(t.assignee_id::text, 'unassigned')`,
  label: Prisma.sql`COALESCE(u.full_name, 'Unassigned')`,
};
/** Organisation of an invoice, or its client when it has none (alias i, o, cu). */
const CLIENT_GROUP: GroupSql = {
  key: Prisma.sql`CASE WHEN i.organisation_id IS NULL THEN 'client:' || i.client_user_id::text
                       ELSE 'organisation:' || i.organisation_id::text END`,
  label: Prisma.sql`COALESCE(o.name, cu.full_name)`,
};
const CLIENT_JOINS = Prisma.sql`
  LEFT JOIN organisations o ON o.id = i.organisation_id
  JOIN users cu ON cu.id = i.client_user_id`;

const groupByClause = (g: Grouping, extra = '') =>
  g === 'total' && !extra ? Prisma.empty : Prisma.raw(`GROUP BY 1, 2${extra}`);

/** Order of a grouped table: periods in order, otherwise the biggest first. */
const orderOf = (g: Grouping, biggest: string, withCurrency = false) =>
  Prisma.raw(
    isTime(g)
      ? `key${withCurrency ? ', currency' : ''}`
      : `${withCurrency ? 'currency, ' : ''}${biggest} DESC NULLS LAST, label, key`,
  );

/* ------------------------------------------------------------------------- */
/* Overdue invoices (finance summary rule)                                   */
/* ------------------------------------------------------------------------- */

const balance = Prisma.sql`(i.total - i.amount_paid)`;
const unpaid = Prisma.sql`i.status IN (${UNPAID_SQL})`;
const overdueInvoice = (r: ReportRange) =>
  Prisma.sql`(${unpaid} AND (i.status = 'overdue' OR i.due_at < ${r.today}::date))`;
const daysOverdue = (r: ReportRange) =>
  Prisma.sql`GREATEST(COALESCE(${r.today}::date - i.due_at, 0), 0)`;

/** The invoice's project is not a draft (alias i). */
const INVOICE_COUNTED = Prisma.sql`EXISTS (SELECT 1 FROM projects ip
  WHERE ip.id = i.project_id AND ip.status <> 'draft')`;

function invoiceConds(f: ReportFilters): Prisma.Sql[] {
  const c: Prisma.Sql[] = [INVOICE_COUNTED];
  if (f.currency) c.push(Prisma.sql`i.currency = ${f.currency}`);
  if (f.organisation) c.push(Prisma.sql`i.organisation_id = ${f.organisation}::uuid`);
  if (f.service) {
    c.push(Prisma.sql`EXISTS (SELECT 1 FROM invoice_items fi
      JOIN service_requests fsr ON fsr.id = fi.service_request_id
      JOIN services fs ON fs.id = fsr.service_id
      WHERE fi.invoice_id = i.id AND fs.code = ${f.service})`);
  }
  return c;
}

/* ------------------------------------------------------------------------- */
/* Payments                                                                  */
/* ------------------------------------------------------------------------- */

/** Payment status -> outcome (payments report). */
const OUTCOME_SQL = Prisma.sql`CASE
  WHEN pm.status IN ('confirmed', 'refunded') THEN 'paid'
  WHEN pm.status IN ('failed', 'rejected') THEN 'failed'
  WHEN pm.status = 'cancelled' THEN 'cancelled'
  WHEN pm.status = 'expired' THEN 'expired'
  ELSE 'pending' END`;

/* ------------------------------------------------------------------------- */
/* Quality reviews                                                           */
/* ------------------------------------------------------------------------- */

/** The reviewer's reason: inside the review.v1 JSON document, or the plain text (see task-review). */
const REVIEW_REASON = Prisma.sql`NULLIF(btrim(CASE
  WHEN left(qr.comments, 21) = '{"format":"review.v1"' THEN qr.comments::jsonb ->> 'reason'
  ELSE qr.comments END), '')`;

/* ------------------------------------------------------------------------- */

export const reportsRepository = {
  /* Operations ------------------------------------------------------------- */

  requestsOverview(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`sr.created_at`, {
      status: same(Prisma.sql`sr.status`),
      service: SERVICE_GROUP,
      language_pair: PAIR_GROUP,
    });
    const conds = [inRange(Prisma.sql`sr.created_at`, r), ...requestConds(f)];
    if (f.status) conds.push(Prisma.sql`sr.status = ${f.status}`);
    if (f.currency) conds.push(Prisma.sql`sr.currency = ${f.currency}`);
    const agg = Prisma.sql`SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*)::int AS requests,
        count(*) FILTER (WHERE sr.status NOT IN (${FINISHED_SQL}))::int AS open,
        count(*) FILTER (WHERE sr.status IN ('delivered', 'completed'))::int AS delivered,
        count(*) FILTER (WHERE sr.status = 'cancelled')::int AS cancelled,
        COALESCE(sum(sr.line_total) FILTER (WHERE sr.currency = 'MWK'), 0) AS value_mwk,
        COALESCE(sum(sr.line_total) FILTER (WHERE sr.currency = 'USD'), 0) AS value_usd
      FROM service_requests sr ${REQUEST_JOINS}
      WHERE ${and(conds)} ${groupByClause(g)}`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['requests', 'open', 'delivered', 'cancelled', 'value_mwk', 'value_usd'],
          [],
          null,
        )
      : agg;
    return table(inner, orderOf(g, 'requests'));
  },

  /** Requests whose first delivery is in the range. */
  turnaround(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`fd.delivered_at`, {
      service: SERVICE_GROUP,
      language_pair: PAIR_GROUP,
    });
    // From the project's submission (the request's creation when the project has none).
    const hours = hoursBetween(
      Prisma.sql`fd.delivered_at`,
      Prisma.sql`COALESCE(p.submitted_at, sr.created_at)`,
    );
    const agg = Prisma.sql`WITH fd AS (
        SELECT d.service_request_id, min(d.delivered_at) AS delivered_at
          FROM deliverables d
         WHERE d.delivered_at IS NOT NULL
           AND d.service_request_id IN (SELECT service_request_id FROM deliverables
                                         WHERE ${inRange(Prisma.sql`delivered_at`, r)})
         GROUP BY 1
        HAVING ${inRange(Prisma.sql`min(d.delivered_at)`, r)})
      SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*)::int AS delivered,
        ${round2(Prisma.sql`avg(${hours})`)} AS avg_hours,
        ${round2(Prisma.sql`percentile_cont(0.5) WITHIN GROUP (ORDER BY (${hours})::float8)`)} AS median_hours,
        count(*) FILTER (WHERE sr.due_at IS NOT NULL)::int AS with_due_date,
        count(*) FILTER (WHERE fd.delivered_at <= sr.due_at)::int AS on_time,
        count(*) FILTER (WHERE fd.delivered_at > sr.due_at)::int AS late,
        ${rate(
          Prisma.sql`count(*) FILTER (WHERE fd.delivered_at <= sr.due_at)`,
          Prisma.sql`count(*) FILTER (WHERE sr.due_at IS NOT NULL)`,
        )} AS on_time_rate
      FROM fd JOIN service_requests sr ON sr.id = fd.service_request_id ${REQUEST_JOINS}
      WHERE ${and(requestConds(f))} ${groupByClause(g)}`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['delivered', 'with_due_date', 'on_time', 'late'],
          ['avg_hours', 'median_hours', 'on_time_rate'],
          null,
        )
      : agg;
    return table(inner, orderOf(g, 'delivered'));
  },

  /** Open requests now: past due_at (overdue) and due within 24 hours (at risk). */
  async openLateCounts(r: ReportRange, f: ReportFilters) {
    const in24h = new Date(r.now.getTime() + 86_400_000);
    const rows = await prisma.$queryRaw<{ overdue: number; at_risk: number }[]>`
      SELECT count(*) FILTER (WHERE sr.due_at < ${r.now})::int AS overdue,
             count(*) FILTER (WHERE sr.due_at >= ${r.now} AND sr.due_at <= ${in24h})::int AS at_risk
        FROM service_requests sr ${REQUEST_JOINS}
       WHERE sr.status NOT IN (${FINISHED_SQL}) AND ${and(requestConds(f))}`;
    return rows[0] ?? { overdue: 0, at_risk: 0 };
  },

  /** Late deliveries in the range, open requests past due and open requests due within 24 h. */
  lateRequests(r: ReportRange, f: ReportFilters): TableQuery {
    const in24h = new Date(r.now.getTime() + 86_400_000);
    const conds = and(requestConds(f));
    const cols = Prisma.sql`sr.id, sr.reference, p.reference AS project_reference,
      s.name AS service, ${PAIR_GROUP.label} AS language_pair, sr.status, sr.created_at, sr.due_at`;
    const inner = Prisma.sql`
      WITH fd AS (
        SELECT d.service_request_id, min(d.delivered_at) AS delivered_at
          FROM deliverables d
         WHERE d.delivered_at IS NOT NULL
           AND d.service_request_id IN (SELECT service_request_id FROM deliverables
                                         WHERE ${inRange(Prisma.sql`delivered_at`, r)})
         GROUP BY 1
        HAVING ${inRange(Prisma.sql`min(d.delivered_at)`, r)})
      SELECT ${cols}, 'late_delivered' AS state, 1 AS state_order, fd.delivered_at,
             ${round2(hoursBetween(Prisma.sql`fd.delivered_at`, Prisma.sql`sr.due_at`))} AS hours_past_due
        FROM fd JOIN service_requests sr ON sr.id = fd.service_request_id ${REQUEST_JOINS}
       WHERE fd.delivered_at > sr.due_at AND ${conds}
      UNION ALL
      SELECT ${cols}, 'overdue', 2, NULL::timestamptz,
             ${round2(hoursBetween(Prisma.sql`${r.now}::timestamptz`, Prisma.sql`sr.due_at`))}
        FROM service_requests sr ${REQUEST_JOINS}
       WHERE sr.status NOT IN (${FINISHED_SQL}) AND sr.due_at < ${r.now} AND ${conds}
      UNION ALL
      SELECT ${cols}, 'at_risk', 3, NULL::timestamptz,
             ${round2(hoursBetween(Prisma.sql`${r.now}::timestamptz`, Prisma.sql`sr.due_at`))}
        FROM service_requests sr ${REQUEST_JOINS}
       WHERE sr.status NOT IN (${FINISHED_SQL}) AND sr.due_at >= ${r.now}
         AND sr.due_at <= ${in24h} AND ${conds}`;
    return table(inner, Prisma.sql`state_order, due_at, reference`);
  },

  /** Open tasks now, per stage or task type. */
  queueByStage(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, null, {
      stage: same(STAGE_SQL),
      task_type: same(Prisma.sql`t.task_type`),
    });
    const conds = [Prisma.sql`t.status IN (${OPEN_TASK_SQL})`, ...requestConds(f)];
    if (f.linguist) conds.push(Prisma.sql`t.assignee_id = ${f.linguist}::uuid`);
    const agg = Prisma.sql`SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*)::int AS open_tasks,
        count(*) FILTER (WHERE t.assignee_id IS NULL)::int AS unassigned,
        count(*) FILTER (WHERE t.status = 'queued')::int AS queued,
        count(*) FILTER (WHERE t.status = 'in_progress')::int AS in_progress,
        count(*) FILTER (WHERE t.status = 'submitted')::int AS submitted,
        count(*) FILTER (WHERE t.status = 'returned')::int AS returned,
        ${round2(hoursBetween(Prisma.sql`${r.now}::timestamptz`, Prisma.sql`min(t.created_at)`))} AS oldest_hours,
        (array_agg(t.reference ORDER BY t.created_at, t.id))[1] AS oldest_task
      FROM tasks t JOIN service_requests sr ON sr.id = t.service_request_id ${REQUEST_JOINS}
      WHERE ${and(conds)} ${groupByClause(g)}`;
    if (g !== 'stage') return table(agg, orderOf(g, 'open_tasks'));
    // Every stage, in pipeline order, even when empty.
    const inner = Prisma.sql`SELECT st.key, st.key AS label, st.ord,
        COALESCE(a.open_tasks, 0) AS open_tasks, COALESCE(a.unassigned, 0) AS unassigned,
        COALESCE(a.queued, 0) AS queued, COALESCE(a.in_progress, 0) AS in_progress,
        COALESCE(a.submitted, 0) AS submitted, COALESCE(a.returned, 0) AS returned,
        a.oldest_hours, a.oldest_task
      FROM (VALUES ('intake', 1), ('work', 2), ('proofread', 3), ('review', 4), ('delivery', 5))
           AS st(key, ord)
      LEFT JOIN (${agg}) a ON a.key = st.key`;
    return table(inner, Prisma.sql`ord`);
  },

  /* Finance ---------------------------------------------------------------- */

  /**
   * Invoiced (issued in the range) and paid (confirmed in the range) per group and currency;
   * outstanding and overdue are the current balance of the invoices issued in the group.
   */
  revenue(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    if (g === 'service') return this.revenueByService(r, f);
    const invGroup = groupSql(g, Prisma.sql`i.issued_at`, { organisation: CLIENT_GROUP });
    const payGroup = groupSql(g, Prisma.sql`pm.confirmed_at`, { organisation: CLIENT_GROUP });
    const conds = invoiceConds(f);
    const inv = Prisma.sql`SELECT ${invGroup.key} AS key, ${invGroup.label} AS label, i.currency,
        sum(i.total) AS invoiced, count(*)::int AS invoices,
        COALESCE(sum(${balance}) FILTER (WHERE ${unpaid}), 0) AS outstanding,
        COALESCE(sum(${balance}) FILTER (WHERE ${overdueInvoice(r)}), 0) AS overdue
      FROM invoices i ${CLIENT_JOINS}
      WHERE i.status NOT IN ('draft', 'void') AND ${inRange(Prisma.sql`i.issued_at`, r)}
        AND ${and(conds)}
      GROUP BY 1, 2, 3`;
    const pay = Prisma.sql`SELECT ${payGroup.key} AS key, ${payGroup.label} AS label, pm.currency,
        sum(pm.amount) AS paid, count(*)::int AS payments
      FROM payments pm JOIN invoices i ON i.id = pm.invoice_id ${CLIENT_JOINS}
      WHERE pm.status = 'confirmed' AND ${inRange(Prisma.sql`pm.confirmed_at`, r)}
        AND ${and(conds)}
      GROUP BY 1, 2, 3`;
    const agg = Prisma.sql`SELECT COALESCE(inv.key, pay.key) AS key,
        COALESCE(inv.label, pay.label) AS label, COALESCE(inv.currency, pay.currency) AS currency,
        COALESCE(inv.invoiced, 0) AS invoiced, COALESCE(inv.invoices, 0) AS invoices,
        COALESCE(pay.paid, 0) AS paid, COALESCE(pay.payments, 0) AS payments,
        COALESCE(inv.outstanding, 0) AS outstanding, COALESCE(inv.overdue, 0) AS overdue
      FROM (${inv}) inv FULL JOIN (${pay}) pay ON pay.key = inv.key AND pay.currency = inv.currency`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['invoiced', 'invoices', 'paid', 'payments', 'outstanding', 'overdue'],
          [],
          CURRENCY_VALUES(f),
        )
      : agg;
    return table(inner, orderOf(g, 'invoiced', true));
  },

  /** Invoice lines per service (before discount and tax); payments cannot be split by service. */
  revenueByService(r: ReportRange, f: ReportFilters): TableQuery {
    const conds = [
      Prisma.sql`i.status NOT IN ('draft', 'void')`,
      inRange(Prisma.sql`i.issued_at`, r),
      INVOICE_COUNTED,
    ];
    if (f.currency) conds.push(Prisma.sql`i.currency = ${f.currency}`);
    if (f.organisation) conds.push(Prisma.sql`i.organisation_id = ${f.organisation}::uuid`);
    if (f.service) conds.push(Prisma.sql`s.code = ${f.service}`);
    const inner = Prisma.sql`SELECT COALESCE(s.code, 'other') AS key, COALESCE(s.name, 'Other') AS label,
        i.currency, sum(ii.line_total) AS invoiced, count(DISTINCT i.id)::int AS invoices,
        NULL::numeric AS paid, NULL::int AS payments,
        NULL::numeric AS outstanding, NULL::numeric AS overdue
      FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      LEFT JOIN service_requests sr ON sr.id = ii.service_request_id
      LEFT JOIN services s ON s.id = sr.service_id
      WHERE ${and(conds)}
      GROUP BY 1, 2, 3`;
    return table(inner, Prisma.sql`currency, invoiced DESC, label`);
  },

  /** Now: balance of every unpaid invoice per currency, overdue and its ageing. */
  async outstandingNow(r: ReportRange, f: ReportFilters) {
    const days = daysOverdue(r);
    const overdue = overdueInvoice(r);
    return prisma.$queryRaw<Row[]>`
      SELECT i.currency,
             COALESCE(sum(${balance}), 0) AS outstanding,
             count(*)::int AS unpaid_invoices,
             COALESCE(sum(${balance}) FILTER (WHERE ${overdue}), 0) AS overdue,
             COALESCE(sum(${balance}) FILTER (WHERE ${overdue} AND ${days} <= 30), 0) AS overdue_0_30,
             COALESCE(sum(${balance}) FILTER (WHERE ${overdue} AND ${days} BETWEEN 31 AND 60), 0) AS overdue_31_60,
             COALESCE(sum(${balance}) FILTER (WHERE ${overdue} AND ${days} > 60), 0) AS overdue_61_plus,
             count(DISTINCT ${CLIENT_GROUP.key})::int AS clients
        FROM invoices i
       WHERE ${unpaid} AND ${and(invoiceConds(f))}
       GROUP BY 1`;
  },

  payments(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`pm.initiated_at`, {
      payment_method: same(Prisma.sql`pm.method`),
      provider: same(Prisma.sql`COALESCE(pm.provider, 'none')`),
    });
    const conds = [inRange(Prisma.sql`pm.initiated_at`, r), INVOICE_COUNTED];
    if (f.currency) conds.push(Prisma.sql`pm.currency = ${f.currency}`);
    if (f.organisation) conds.push(Prisma.sql`i.organisation_id = ${f.organisation}::uuid`);
    if (f.status) conds.push(Prisma.sql`${OUTCOME_SQL} = ${f.status}`);
    const agg = Prisma.sql`SELECT ${grp.key} AS key, ${grp.label} AS label, pm.currency,
        count(*)::int AS attempts,
        count(*) FILTER (WHERE ${OUTCOME_SQL} = 'paid')::int AS paid,
        count(*) FILTER (WHERE ${OUTCOME_SQL} = 'failed')::int AS failed,
        count(*) FILTER (WHERE ${OUTCOME_SQL} = 'cancelled')::int AS cancelled,
        count(*) FILTER (WHERE ${OUTCOME_SQL} = 'expired')::int AS expired,
        count(*) FILTER (WHERE ${OUTCOME_SQL} = 'pending')::int AS pending,
        ${rate(
          Prisma.sql`count(*) FILTER (WHERE ${OUTCOME_SQL} = 'paid')`,
          Prisma.sql`count(*) FILTER (WHERE ${OUTCOME_SQL} <> 'pending')`,
        )} AS success_rate,
        COALESCE(sum(pm.amount) FILTER (WHERE ${OUTCOME_SQL} = 'paid'), 0) AS amount_paid
      FROM payments pm JOIN invoices i ON i.id = pm.invoice_id
      WHERE ${and(conds)}
      GROUP BY 1, 2, 3`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['attempts', 'paid', 'failed', 'cancelled', 'expired', 'pending', 'amount_paid'],
          ['success_rate'],
          CURRENCY_VALUES(f),
        )
      : agg;
    return table(inner, orderOf(g, 'attempts', true));
  },

  /** Now: unpaid balance per organisation (or client) and currency, with the oldest invoice. */
  clientBalances(r: ReportRange, f: ReportFilters): TableQuery {
    const overdue = overdueInvoice(r);
    const inner = Prisma.sql`SELECT ${CLIENT_GROUP.key} AS key, ${CLIENT_GROUP.label} AS label,
        i.currency,
        sum(${balance}) AS outstanding,
        COALESCE(sum(${balance}) FILTER (WHERE ${overdue}), 0) AS overdue,
        count(*)::int AS unpaid_invoices,
        (array_agg(i.reference ORDER BY i.issued_at NULLS LAST, i.created_at, i.id))[1] AS oldest_invoice,
        (array_agg(i.issued_at ORDER BY i.issued_at NULLS LAST, i.created_at, i.id))[1] AS oldest_issued_at,
        (array_agg(i.due_at ORDER BY i.issued_at NULLS LAST, i.created_at, i.id))[1] AS oldest_due_at,
        max(${daysOverdue(r)}) FILTER (WHERE ${overdue}) AS days_overdue
      FROM invoices i ${CLIENT_JOINS}
      WHERE ${unpaid} AND ${and(invoiceConds(f))}
      GROUP BY 1, 2, 3`;
    return table(inner, Prisma.sql`currency, outstanding DESC, label, key`);
  },

  /* Linguists -------------------------------------------------------------- */

  linguistPay(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`t.approved_at`, {
      linguist: LINGUIST_GROUP,
      task_type: same(Prisma.sql`t.task_type`),
    });
    const agg = Prisma.sql`SELECT ${grp.key} AS key, ${grp.label} AS label, t.currency,
        count(*)::int AS tasks_completed,
        COALESCE(sum(t.pay_amount), 0) AS earned,
        COALESCE(sum(pi.amount) FILTER (WHERE lp.id IS NOT NULL), 0) AS paid,
        COALESCE(sum(t.pay_amount), 0)
          - COALESCE(sum(pi.amount) FILTER (WHERE lp.id IS NOT NULL), 0) AS owed,
        count(*) FILTER (WHERE t.pay_rate IS NULL)::int AS no_pay_rate
      ${this.completedTasksFrom(r, f)}
      GROUP BY 1, 2, 3`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['tasks_completed', 'earned', 'paid', 'owed', 'no_pay_rate'],
          [],
          CURRENCY_VALUES(f),
        )
      : agg;
    return table(inner, orderOf(g, 'tasks_completed', true));
  },

  /** FROM ... WHERE of linguist tasks approved in the range (linguist pay). */
  completedTasksFrom(r: ReportRange, f: ReportFilters): Prisma.Sql {
    const conds = [
      Prisma.sql`t.status = 'approved'`,
      inRange(Prisma.sql`t.approved_at`, r),
      Prisma.sql`t.task_type NOT IN (${STAFF_TASKS_SQL})`,
    ];
    if (f.linguist) conds.push(Prisma.sql`t.assignee_id = ${f.linguist}::uuid`);
    if (f.service) conds.push(Prisma.sql`s.code = ${f.service}`);
    if (f.currency) conds.push(Prisma.sql`t.currency = ${f.currency}`);
    return Prisma.sql`FROM tasks t
      JOIN service_requests sr ON sr.id = t.service_request_id
      JOIN projects p ON p.id = sr.project_id AND ${COUNTED_PROJECT}
      JOIN services s ON s.id = sr.service_id
      LEFT JOIN users u ON u.id = t.assignee_id
      LEFT JOIN payout_items pi ON pi.task_id = t.id
      LEFT JOIN linguist_payouts lp ON lp.id = pi.payout_id AND lp.status = 'paid'
      WHERE ${and(conds)}`;
  },

  /** Completed linguist tasks without a pay rate (NO_PAY_RATE), oldest first. */
  noPayRateTasks(r: ReportRange, f: ReportFilters): TableQuery {
    const inner = Prisma.sql`SELECT t.id AS task_id, t.reference, t.task_type,
        u.full_name AS linguist, sr.reference AS request_reference, s.name AS service,
        t.currency, t.approved_at
      ${this.completedTasksFrom(r, f)} AND t.pay_rate IS NULL`;
    return table(inner, Prisma.sql`approved_at, reference`);
  },

  linguistWorkload(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, null, {
      linguist: LINGUIST_GROUP,
      task_type: same(Prisma.sql`t.task_type`),
    });
    const done = Prisma.sql`(t.status = 'approved' AND ${inRange(Prisma.sql`t.approved_at`, r)})`;
    const started = Prisma.sql`COALESCE(t.started_at, t.assigned_at)`;
    const conds = [
      Prisma.sql`t.task_type NOT IN (${STAFF_TASKS_SQL})`,
      Prisma.sql`t.assignee_id IS NOT NULL`,
      Prisma.sql`(t.status IN (${OPEN_TASK_SQL}) OR ${done} OR rv.task_id IS NOT NULL)`,
    ];
    if (f.linguist) conds.push(Prisma.sql`t.assignee_id = ${f.linguist}::uuid`);
    if (f.service) conds.push(Prisma.sql`s.code = ${f.service}`);
    const inner = Prisma.sql`WITH rv AS (
        SELECT qr.task_id,
               count(*) FILTER (WHERE qr.decision IN ('approved', 'returned')) AS reviews,
               count(*) FILTER (WHERE qr.decision = 'returned') AS returned
          FROM quality_reviews qr
         WHERE ${inRange(Prisma.sql`qr.reviewed_at`, r)}
         GROUP BY 1)
      SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*) FILTER (WHERE t.status IN (${OPEN_TASK_SQL}))::int AS open_tasks,
        count(*) FILTER (WHERE ${done})::int AS completed,
        ${round2(
          Prisma.sql`avg(${hoursBetween(Prisma.sql`t.submitted_at`, started)})
            FILTER (WHERE ${done} AND t.submitted_at IS NOT NULL AND ${started} IS NOT NULL)`,
        )} AS avg_hours,
        COALESCE(sum(rv.reviews), 0)::int AS reviews,
        COALESCE(sum(rv.returned), 0)::int AS returned,
        ${rate(Prisma.sql`sum(rv.returned)`, Prisma.sql`sum(rv.reviews)`)} AS return_rate,
        count(*) FILTER (WHERE ${done} AND t.due_at IS NOT NULL)::int AS with_due_date,
        count(*) FILTER (WHERE ${done} AND t.submitted_at > t.due_at)::int AS late,
        ${rate(
          Prisma.sql`count(*) FILTER (WHERE ${done} AND t.submitted_at > t.due_at)`,
          Prisma.sql`count(*) FILTER (WHERE ${done} AND t.due_at IS NOT NULL)`,
        )} AS late_rate
      FROM tasks t
      JOIN service_requests sr ON sr.id = t.service_request_id
      JOIN projects p ON p.id = sr.project_id AND p.deleted_at IS NULL AND ${COUNTED_PROJECT}
      JOIN services s ON s.id = sr.service_id
      LEFT JOIN users u ON u.id = t.assignee_id
      LEFT JOIN rv ON rv.task_id = t.id
      WHERE ${and(conds)} ${groupByClause(g)}`;
    return table(inner, orderOf(g, 'open_tasks'));
  },

  /* Quality ---------------------------------------------------------------- */

  qualityReviews(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`qr.reviewed_at`, {
      service: SERVICE_GROUP,
      task_type: same(Prisma.sql`t.task_type`),
      linguist: LINGUIST_GROUP,
    });
    const agg = Prisma.sql`SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*) FILTER (WHERE qr.decision IN ('approved', 'returned'))::int AS reviews,
        count(*) FILTER (WHERE qr.decision = 'approved')::int AS approved,
        count(*) FILTER (WHERE qr.decision = 'returned')::int AS returned,
        count(*) FILTER (WHERE qr.decision = 'reassigned')::int AS reassigned,
        ${rate(
          Prisma.sql`count(*) FILTER (WHERE qr.decision = 'returned')`,
          Prisma.sql`count(*) FILTER (WHERE qr.decision IN ('approved', 'returned'))`,
        )} AS return_rate,
        ${round2(Prisma.sql`avg(qr.round) FILTER (WHERE qr.decision = 'approved')`)} AS avg_rounds_to_approval,
        ${round2(Prisma.sql`avg(qr.accuracy_score)`)} AS avg_accuracy
      ${this.reviewsFrom(r, f)} ${groupByClause(g)}`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['reviews', 'approved', 'returned', 'reassigned'],
          ['return_rate', 'avg_rounds_to_approval', 'avg_accuracy'],
          null,
        )
      : agg;
    return table(inner, orderOf(g, 'reviews'));
  },

  reviewsFrom(r: ReportRange, f: ReportFilters): Prisma.Sql {
    const conds = [inRange(Prisma.sql`qr.reviewed_at`, r)];
    if (f.service) conds.push(Prisma.sql`s.code = ${f.service}`);
    if (f.linguist) conds.push(Prisma.sql`t.assignee_id = ${f.linguist}::uuid`);
    return Prisma.sql`FROM quality_reviews qr
      JOIN tasks t ON t.id = qr.task_id
      JOIN service_requests sr ON sr.id = t.service_request_id
      JOIN projects p ON p.id = sr.project_id AND ${COUNTED_PROJECT}
      JOIN services s ON s.id = sr.service_id
      LEFT JOIN users u ON u.id = t.assignee_id
      WHERE ${and(conds)}`;
  },

  /** Return reasons by text (case and surrounding spaces ignored), most frequent first. */
  returnReasons(r: ReportRange, f: ReportFilters): TableQuery {
    // The text shown is the first one given (not min(), which depends on the collation).
    const inner = Prisma.sql`SELECT lower(COALESCE(x.reason, '')) AS key,
        COALESCE((array_agg(x.reason ORDER BY x.reviewed_at, x.id))[1], '') AS reason,
        count(*)::int AS returned,
        round(100.0 * count(*) / sum(count(*)) OVER (), 1)::float8 AS share
      FROM (SELECT ${REVIEW_REASON} AS reason, qr.reviewed_at, qr.id ${this.reviewsFrom(r, f)}
              AND qr.decision = 'returned') x
      GROUP BY 1`;
    return table(inner, Prisma.sql`returned DESC, key`);
  },

  revisions(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`rr.created_at`, {
      service: SERVICE_GROUP,
      reason_type: same(Prisma.sql`rr.reason_type`),
    });
    const conds = [inRange(Prisma.sql`rr.created_at`, r), ...requestConds(f)];
    const agg = Prisma.sql`SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*)::int AS requested,
        count(*) FILTER (WHERE rr.status IN ('in_progress', 'resolved'))::int AS accepted,
        count(*) FILTER (WHERE rr.status = 'rejected')::int AS declined,
        count(*) FILTER (WHERE rr.status = 'open')::int AS open,
        count(*) FILTER (WHERE rr.is_billable)::int AS billable,
        ${round2(
          Prisma.sql`avg(${hoursBetween(Prisma.sql`rr.resolved_at`, Prisma.sql`rr.created_at`)})
            FILTER (WHERE rr.status IN ('resolved', 'rejected') AND rr.resolved_at IS NOT NULL)`,
        )} AS avg_resolution_hours
      FROM revision_requests rr
      JOIN deliverables d ON d.id = rr.deliverable_id
      JOIN service_requests sr ON sr.id = d.service_request_id ${REQUEST_JOINS}
      WHERE ${and(conds)} ${groupByClause(g)}`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['requested', 'accepted', 'declined', 'open', 'billable'],
          ['avg_resolution_hours'],
          null,
        )
      : agg;
    return table(inner, orderOf(g, 'requested'));
  },

  /* Customers -------------------------------------------------------------- */

  /** Clients, enquiries and tickets per period (or one "total" row). */
  customers(r: ReportRange, g: TimeGroup | 'total'): TableQuery {
    const key = (column: Prisma.Sql) => (g === 'total' ? Prisma.sql`'total'` : bucket(column, g));
    const keys = g === 'total' ? Prisma.sql`SELECT 'total' AS key` : buckets(g, r);
    const grouped = g === 'total' ? Prisma.empty : Prisma.sql`GROUP BY 1`;
    const inner = Prisma.sql`SELECT b.key, b.key AS label,
        COALESCE(nc.n, 0) AS new_clients, COALESCE(ac.n, 0) AS active_clients,
        COALESCE(en.received, 0) AS enquiries_received,
        COALESCE(en.converted, 0) AS enquiries_converted,
        ${rate(Prisma.sql`COALESCE(en.converted, 0)`, Prisma.sql`COALESCE(en.received, 0)`)} AS conversion_rate,
        COALESCE(op.n, 0) AS tickets_opened, COALESCE(cl.n, 0) AS tickets_closed,
        op.median_first_response_hours
      FROM (${keys}) b
      LEFT JOIN (SELECT ${key(Prisma.sql`u.created_at`)} AS key, count(*)::int AS n
                   FROM users u
                  WHERE u.user_type = 'client' AND ${inRange(Prisma.sql`u.created_at`, r)}
                  ${grouped}) nc ON nc.key = b.key
      LEFT JOIN (SELECT ${key(Prisma.sql`p.submitted_at`)} AS key,
                        count(DISTINCT p.client_user_id)::int AS n
                   FROM projects p
                  WHERE p.deleted_at IS NULL AND ${COUNTED_PROJECT}
                    AND ${inRange(Prisma.sql`p.submitted_at`, r)}
                  ${grouped}) ac ON ac.key = b.key
      LEFT JOIN (SELECT ${key(Prisma.sql`e.created_at`)} AS key, count(*)::int AS received,
                        count(*) FILTER (WHERE e.status = 'converted'
                                            OR e.converted_project_id IS NOT NULL)::int AS converted
                   FROM enquiries e
                  WHERE e.status <> 'spam' AND ${inRange(Prisma.sql`e.created_at`, r)}
                  ${grouped}) en ON en.key = b.key
      LEFT JOIN (SELECT ${key(Prisma.sql`st.created_at`)} AS key, count(*)::int AS n,
                        ${round2(
                          Prisma.sql`percentile_cont(0.5) WITHIN GROUP (ORDER BY
                            (${hoursBetween(Prisma.sql`st.first_responded_at`, Prisma.sql`st.created_at`)})::float8)`,
                        )} AS median_first_response_hours
                   FROM support_tickets st
                  WHERE ${inRange(Prisma.sql`st.created_at`, r)}
                  ${grouped}) op ON op.key = b.key
      LEFT JOIN (SELECT ${key(Prisma.sql`st.resolved_at`)} AS key, count(*)::int AS n
                   FROM support_tickets st
                  WHERE ${inRange(Prisma.sql`st.resolved_at`, r)}
                  ${grouped}) cl ON cl.key = b.key`;
    return table(inner, Prisma.sql`key`);
  },

  /** Active clients in the range with two or more submitted projects up to its end. */
  async repeatClients(r: ReportRange): Promise<number> {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT p.client_user_id FROM projects p
         WHERE p.deleted_at IS NULL AND ${COUNTED_PROJECT}
           AND ${inRange(Prisma.sql`p.submitted_at`, r)}
         GROUP BY 1) a
       WHERE (SELECT count(*) FROM projects p2
               WHERE p2.client_user_id = a.client_user_id AND p2.deleted_at IS NULL
                 AND p2.status <> 'draft'
                 AND p2.submitted_at < ${r.end}) >= 2`;
    return rows[0]?.n ?? 0;
  },

  /** Payments confirmed in the range per organisation (or client) and currency. */
  topClients(r: ReportRange, f: ReportFilters): TableQuery {
    const conds = [
      Prisma.sql`pm.status = 'confirmed'`,
      inRange(Prisma.sql`pm.confirmed_at`, r),
      INVOICE_COUNTED,
    ];
    if (f.currency) conds.push(Prisma.sql`pm.currency = ${f.currency}`);
    const inner = Prisma.sql`SELECT ${CLIENT_GROUP.key} AS key, ${CLIENT_GROUP.label} AS label,
        pm.currency, sum(pm.amount) AS revenue, count(*)::int AS payments
      FROM payments pm JOIN invoices i ON i.id = pm.invoice_id ${CLIENT_JOINS}
      WHERE ${and(conds)}
      GROUP BY 1, 2, 3`;
    return table(inner, Prisma.sql`currency, revenue DESC, label, key`);
  },

  /* Delivery --------------------------------------------------------------- */

  delivery(r: ReportRange, f: ReportFilters, g: Grouping): TableQuery {
    const grp = groupSql(g, Prisma.sql`dl.delivered_at`, { service: SERVICE_GROUP });
    const toDelivery = hoursBetween(Prisma.sql`dl.delivered_at`, Prisma.sql`la.approved_at`);
    const toApproval = hoursBetween(Prisma.sql`dl.client_approved_at`, Prisma.sql`dl.delivered_at`);
    const agg = Prisma.sql`WITH dl AS (
        SELECT d.service_request_id, d.delivered_at, count(*)::int AS files,
               max(d.client_approved_at) AS client_approved_at,
               bool_or(EXISTS (SELECT 1 FROM revision_requests rr
                                WHERE rr.deliverable_id = d.id)) AS needed_revision
          FROM deliverables d
         WHERE ${inRange(Prisma.sql`d.delivered_at`, r)}
         GROUP BY 1, 2)
      SELECT ${grp.key} AS key, ${grp.label} AS label,
        count(*)::int AS deliveries,
        sum(dl.files)::int AS files,
        ${round2(Prisma.sql`avg(dl.files)`)} AS files_per_delivery,
        ${round2(Prisma.sql`avg(${toDelivery}) FILTER (WHERE la.approved_at IS NOT NULL)`)} AS avg_hours_approval_to_delivery,
        count(*) FILTER (WHERE dl.client_approved_at IS NOT NULL)::int AS client_approved,
        ${round2(Prisma.sql`avg(${toApproval}) FILTER (WHERE dl.client_approved_at IS NOT NULL)`)} AS avg_hours_delivery_to_client_approval,
        count(*) FILTER (WHERE dl.needed_revision)::int AS needed_revision,
        ${rate(Prisma.sql`count(*) FILTER (WHERE dl.needed_revision)`, Prisma.sql`count(*)`)} AS revision_rate
      FROM dl
      JOIN service_requests sr ON sr.id = dl.service_request_id ${REQUEST_JOINS}
      LEFT JOIN LATERAL (
        SELECT max(t.approved_at) AS approved_at FROM tasks t
         WHERE t.service_request_id = sr.id AND t.task_type <> 'deliver'
           AND t.approved_at <= dl.delivered_at) la ON TRUE
      WHERE ${and(requestConds(f))} ${groupByClause(g)}`;
    const inner = isTime(g)
      ? fillTime(
          agg,
          g,
          r,
          ['deliveries', 'files', 'client_approved', 'needed_revision'],
          [
            'files_per_delivery',
            'avg_hours_approval_to_delivery',
            'avg_hours_delivery_to_client_approval',
            'revision_rate',
          ],
          null,
        )
      : agg;
    return table(inner, orderOf(g, 'deliveries'));
  },

  /* System health ---------------------------------------------------------- */

  notificationsByEvent(r: ReportRange): TableQuery {
    const inner = Prisma.sql`SELECT COALESCE(n.event_type, nt.code, 'unknown') AS event, nd.channel,
        count(*) FILTER (WHERE nd.status IN ('sent', 'delivered'))::int AS sent,
        count(*) FILTER (WHERE nd.status IN ('failed', 'bounced'))::int AS failed,
        count(*) FILTER (WHERE nd.status = 'queued')::int AS queued,
        ${rate(
          Prisma.sql`count(*) FILTER (WHERE nd.status IN ('failed', 'bounced'))`,
          Prisma.sql`count(*) FILTER (WHERE nd.status <> 'queued')`,
        )} AS failure_rate
      FROM notification_deliveries nd
      LEFT JOIN notifications n ON n.id = nd.notification_id
      LEFT JOIN notification_templates nt ON nt.id = nd.template_id
      WHERE nd.channel IN ('email', 'sms', 'whatsapp') AND ${inRange(Prisma.sql`nd.created_at`, r)}
      GROUP BY 1, 2`;
    return table(inner, Prisma.sql`failed DESC, event, channel`);
  },

  async notificationTotals(r: ReportRange) {
    return prisma.$queryRaw<{ channel: string; sent: number; failed: number }[]>`
      SELECT nd.channel,
             count(*) FILTER (WHERE nd.status IN ('sent', 'delivered'))::int AS sent,
             count(*) FILTER (WHERE nd.status IN ('failed', 'bounced'))::int AS failed
        FROM notification_deliveries nd
       WHERE nd.channel IN ('email', 'sms', 'whatsapp') AND ${inRange(Prisma.sql`nd.created_at`, r)}
       GROUP BY 1`;
  },

  webhooks(r: ReportRange): TableQuery {
    const inner = Prisma.sql`SELECT w.provider,
        count(*)::int AS received,
        count(*) FILTER (WHERE w.status = 'processed')::int AS processed,
        count(*) FILTER (WHERE w.status = 'failed')::int AS failed,
        count(*) FILTER (WHERE w.status = 'ignored')::int AS ignored
      FROM webhook_events w
      WHERE ${inRange(Prisma.sql`w.created_at`, r)}
      GROUP BY 1`;
    return table(inner, Prisma.sql`failed DESC, provider`);
  },

  /** Uploaded files created in the range by scan status; oldest pending is measured now. */
  filesByScanStatus(r: ReportRange): TableQuery {
    const live = Prisma.sql`f.upload_status = 'complete' AND f.deleted_at IS NULL`;
    const inner = Prisma.sql`SELECT st.key AS scan_status, st.ord,
        COALESCE(a.n, 0) AS files,
        CASE WHEN st.key = 'pending' THEN (
          SELECT ${round2(hoursBetween(Prisma.sql`${r.now}::timestamptz`, Prisma.sql`min(f.created_at)`))}
            FROM files f WHERE ${live} AND f.scan_status = 'pending') END AS oldest_pending_hours
      FROM (VALUES ('pending', 1), ('clean', 2), ('infected', 3), ('failed', 4)) AS st(key, ord)
      LEFT JOIN (SELECT f.scan_status, count(*)::int AS n FROM files f
                  WHERE ${live} AND ${inRange(Prisma.sql`f.created_at`, r)}
                  GROUP BY 1) a ON a.scan_status = st.key`;
    return table(inner, Prisma.sql`ord`);
  },

  /** pg-boss keeps its jobs in schema "pgboss" (created by the worker); absent until it ran. */
  async jobsAvailable(): Promise<boolean> {
    const rows = await prisma.$queryRaw<{ t: string | null }[]>`
      SELECT to_regclass('pgboss.job')::text AS t`;
    return Boolean(rows[0]?.t);
  },

  jobFailures(r: ReportRange): TableQuery {
    const inner = Prisma.sql`SELECT j.name AS queue, count(*)::int AS failed,
        max(j.created_on) AS last_failed_at
      FROM pgboss.job j
      WHERE j.state = 'failed' AND ${inRange(Prisma.sql`j.created_on`, r)}
      GROUP BY 1`;
    return table(inner, Prisma.sql`failed DESC, queue`);
  },

  maintenanceChanges(r: ReportRange): TableQuery {
    const inner = Prisma.sql`SELECT a.id::text AS id, a.occurred_at, a.action,
        CASE a.after_data ->> 'enabled' WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END
          AS enabled_after
      FROM audit_logs a
      WHERE a.action IN ('maintenance.enable', 'maintenance.disable', 'maintenance.update')
        AND ${inRange(Prisma.sql`a.occurred_at`, r)}`;
    return table(inner, Prisma.sql`occurred_at DESC, id DESC`);
  },

  /** Every row of a grouped query, for summaries and chart series (at most ~750 rows). */
  async allRows(query: TableQuery): Promise<Row[]> {
    return query.fetch({ offset: 0, limit: 1000 });
  },
};
