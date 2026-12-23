import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { BUSINESS_TIME_ZONE, todayIso } from '../../../common/dates.js';
import { CSV_BOM, csvLine, type CsvValue } from '../../../common/csv.js';
import { CURRENCIES, Decimal, formatMoney, type Currency } from '../../../common/money.js';
import { buildPage } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { TASK_TYPE_LABELS, type TaskType } from '../../../config/pipelines.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { malawiDayStart } from '../requests/requests.service.js';
import {
  FILTER_KEYS,
  REPORTS,
  REPORTS_BY_KEY,
  TIME_GROUPS,
  type FilterKey,
  type GroupBy,
  type ReportDef,
  type TableKey,
  type TimeGroup,
} from './reports.catalogue.js';
import {
  reportsRepository as repo,
  type Grouping,
  type ReportFilters,
  type ReportRange,
  type Row,
  type TableQuery,
} from './reports.repository.js';
import type { ReportQuery } from './reports.schema.js';

/*
 * Admin reports (Prompt B11). Rules shared by every report:
 * - Range: from and to are whole days in Malawi time, inclusive; default the last 30 days
 *   (today and the 29 days before); at most 24 months (400 REPORT_RANGE_TOO_LONG).
 * - A parameter the report does not take answers 400 REPORT_PARAMETER_NOT_SUPPORTED, so a
 *   filter is never silently ignored.
 * - Money is never added across currencies: every money value names its currency (summary
 *   items and series by unit, table rows by their currency column or the column's currency).
 * - Nothing is cached (responses carry Cache-Control: no-store).
 * - CSV: same columns and labels as the JSON table, every row (at most MAX_CSV_ROWS), audited
 *   as report.export.
 */

const DAY_MS = 86_400_000;
const MAX_RANGE_MONTHS = 24;
const DEFAULT_RANGE_DAYS = 30;
export const MAX_CSV_ROWS = 100_000;
const CSV_BATCH = 1000;

const CURRENCY_NOTE =
  'MWK and USD are never added together: each money value names its currency (the unit of a summary item or series, or the currency column of a row).';

/* ------------------------------------------------------------------------- */
/* Shapes                                                                    */
/* ------------------------------------------------------------------------- */

type ColumnType =
  'text' | 'count' | 'number' | 'percent' | 'hours' | 'money' | 'date' | 'datetime' | 'boolean';

interface Column {
  key: string;
  label: string;
  type: ColumnType;
  /** Money columns with a fixed currency; otherwise the row's "currency" column applies. */
  currency?: Currency;
}

type Unit = 'count' | 'percent' | 'hours' | 'number' | Currency;

interface SummaryItem {
  key: string;
  label: string;
  value: number | string | null;
  unit: Unit;
  currency?: Currency;
}

interface Series {
  key: string;
  label: string;
  unit: Unit;
  currency?: Currency;
  points: { x: string; y: number | string | null }[];
}

interface Built {
  summary: SummaryItem[];
  series: Series[];
  columns: Column[];
  query: TableQuery;
  notes?: string[];
}

interface Ctx {
  def: ReportDef;
  range: ReportRange;
  filters: ReportFilters;
  groupBy: GroupBy | null;
  table: TableKey;
  /** The time grouping of chart series: group_by when it is a period, else from the range. */
  seriesUnit: TimeGroup;
}

/* ------------------------------------------------------------------------- */
/* Labels                                                                    */
/* ------------------------------------------------------------------------- */

const GROUP_LABELS: Record<GroupBy, string> = {
  day: 'Day',
  week: 'Week starting',
  month: 'Month',
  status: 'Status',
  service: 'Service',
  language_pair: 'Language pair',
  organisation: 'Organisation or client',
  payment_method: 'Payment method',
  provider: 'Provider',
  linguist: 'Linguist',
  task_type: 'Task type',
  stage: 'Stage',
  reason_type: 'Reason type',
};

const STAGE_LABELS: Record<string, string> = {
  intake: 'Intake',
  work: 'Work',
  proofread: 'Proofread',
  review: 'Review',
  delivery: 'Delivery',
};

/** "airtel_money" -> "Airtel money". */
const humanize = (value: string) => {
  const text = value.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** The label shown for a group key. */
function groupLabel(groupBy: GroupBy | null, key: string, label: unknown): string {
  switch (groupBy) {
    case 'month':
      return key.slice(0, 7);
    case 'stage':
      return STAGE_LABELS[key] ?? key;
    case 'task_type':
      return TASK_TYPE_LABELS[key as TaskType]?.en ?? key;
    case 'status':
    case 'payment_method':
    case 'reason_type':
      return humanize(key);
    case 'provider':
      return key === 'none' ? 'None (manual)' : key;
    default:
      return typeof label === 'string' ? label : key;
  }
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (iso: string, days: number) =>
  isoDay(new Date(new Date(`${iso}T00:00:00.000Z`).getTime() + days * DAY_MS));
function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return isoDay(d);
}

const num = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Decimal) return value.toNumber();
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const money = (value: unknown) => formatMoney((value as Decimal | number | string | null) ?? 0);

/** The currencies a report shows: the currency filter, else both. */
const currenciesOf = (f: ReportFilters): Currency[] =>
  f.currency ? [f.currency as Currency] : [...CURRENCIES];

const count = (key: string, label: string, value: unknown): SummaryItem => ({
  key,
  label,
  value: num(value) ?? 0,
  unit: 'count',
});
const measure = (key: string, label: string, value: unknown, unit: Unit): SummaryItem => ({
  key,
  label,
  value: num(value),
  unit,
});

/** One summary item per currency for a money metric of rows that have a currency column. */
function moneyItems(rows: Row[], metric: string, label: string, f: ReportFilters): SummaryItem[] {
  return currenciesOf(f).map((currency) => ({
    key: `${metric}_${currency.toLowerCase()}`,
    label: `${label} (${currency})`,
    value: money(rows.find((r) => r.currency === currency)?.[metric]),
    unit: currency,
    currency,
  }));
}

/** Sums a count metric over rows of every currency (counts may be added; money may not). */
const sumCount = (rows: Row[], metric: string) =>
  rows.reduce((total, r) => total + (num(r[metric]) ?? 0), 0);

function countSeries(rows: Row[], metric: string, label: string): Series {
  return {
    key: metric,
    label,
    unit: 'count',
    points: rows.map((r) => ({ x: String(r.key), y: num(r[metric]) ?? 0 })),
  };
}

/** One series per currency for a money metric (rows have key and currency). */
function moneySeries(rows: Row[], metric: string, label: string, f: ReportFilters): Series[] {
  return currenciesOf(f).map((currency) => ({
    key: `${metric}_${currency.toLowerCase()}`,
    label: `${label} (${currency})`,
    unit: currency,
    currency,
    points: rows
      .filter((r) => r.currency === currency)
      .map((r) => ({ x: String(r.key), y: money(r[metric]) })),
  }));
}

/** The group column first, then the report's columns. */
const groupColumn = (groupBy: GroupBy | null): Column[] =>
  groupBy ? [{ key: 'group', label: GROUP_LABELS[groupBy], type: 'text' }] : [];

const CURRENCY_COLUMN: Column = { key: 'currency', label: 'Currency', type: 'text' };

/** The grouping the table uses: group_by, or the report's default. */
const grouping = (ctx: Ctx): Grouping => ctx.groupBy ?? 'total';

/* ------------------------------------------------------------------------- */
/* Reports                                                                   */
/* ------------------------------------------------------------------------- */

const BUILDERS: Record<string, (ctx: Ctx) => Promise<Built>> = {
  async 'requests-overview'(ctx) {
    const { range: r, filters: f } = ctx;
    const [total] = await repo.allRows(repo.requestsOverview(r, f, 'total'));
    const series = await repo.allRows(repo.requestsOverview(r, f, ctx.seriesUnit));
    return {
      summary: [
        count('requests', 'Requests created', total?.requests),
        count('open', 'Open now', total?.open),
        count('delivered', 'Delivered or completed', total?.delivered),
        count('cancelled', 'Cancelled', total?.cancelled),
        ...currenciesOf(f).map((c) => ({
          key: `value_${c.toLowerCase()}`,
          label: `Value (${c})`,
          value: money(total?.[`value_${c.toLowerCase()}`]),
          unit: c,
          currency: c,
        })),
      ],
      series: [countSeries(series, 'requests', 'Requests created')],
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'requests', label: 'Requests', type: 'count' },
        { key: 'open', label: 'Open', type: 'count' },
        { key: 'delivered', label: 'Delivered', type: 'count' },
        { key: 'cancelled', label: 'Cancelled', type: 'count' },
        ...currenciesOf(f).map((c): Column => ({
          key: `value_${c.toLowerCase()}`,
          label: `Value (${c})`,
          type: 'money',
          currency: c,
        })),
      ],
      query: repo.requestsOverview(r, f, grouping(ctx)),
    };
  },

  async turnaround(ctx) {
    const { range: r, filters: f } = ctx;
    const [[total], series, open] = await Promise.all([
      repo.allRows(repo.turnaround(r, f, 'total')),
      repo.allRows(repo.turnaround(r, f, ctx.seriesUnit)),
      repo.openLateCounts(r, f),
    ]);
    const summary = [
      count('delivered', 'Delivered', total?.delivered),
      measure('avg_hours', 'Average turnaround', total?.avg_hours, 'hours'),
      measure('median_hours', 'Median turnaround', total?.median_hours, 'hours'),
      measure('on_time_rate', 'On-time rate', total?.on_time_rate, 'percent'),
      count('late_delivered', 'Delivered late', total?.late),
      count('overdue_open', 'Open and past due now', open.overdue),
      count('at_risk', 'Open and due within 24 hours', open.at_risk),
    ];
    const seriesOut = [
      countSeries(series, 'delivered', 'Delivered'),
      countSeries(series, 'on_time', 'Delivered on time'),
    ];
    if (ctx.table === 'late') {
      return {
        summary,
        series: seriesOut,
        columns: [
          { key: 'reference', label: 'Request', type: 'text' },
          { key: 'project_reference', label: 'Project', type: 'text' },
          { key: 'service', label: 'Service', type: 'text' },
          { key: 'language_pair', label: 'Language pair', type: 'text' },
          { key: 'state', label: 'State', type: 'text' },
          { key: 'status', label: 'Status', type: 'text' },
          { key: 'created_at', label: 'Created', type: 'datetime' },
          { key: 'due_at', label: 'Due', type: 'datetime' },
          { key: 'delivered_at', label: 'First delivered', type: 'datetime' },
          { key: 'hours_past_due', label: 'Hours past due', type: 'hours' },
        ],
        query: repo.lateRequests(r, f),
      };
    }
    return {
      summary,
      series: seriesOut,
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'delivered', label: 'Delivered', type: 'count' },
        { key: 'avg_hours', label: 'Average hours', type: 'hours' },
        { key: 'median_hours', label: 'Median hours', type: 'hours' },
        { key: 'with_due_date', label: 'With a due date', type: 'count' },
        { key: 'on_time', label: 'On time', type: 'count' },
        { key: 'late', label: 'Late', type: 'count' },
        { key: 'on_time_rate', label: 'On-time rate', type: 'percent' },
      ],
      query: repo.turnaround(r, f, grouping(ctx)),
    };
  },

  async 'queue-by-stage'(ctx) {
    const { range: r, filters: f } = ctx;
    const [total] = await repo.allRows(repo.queueByStage(r, f, 'total'));
    return {
      summary: [
        count('open_tasks', 'Open tasks', total?.open_tasks),
        count('unassigned', 'Unassigned', total?.unassigned),
        measure('oldest_hours', 'Oldest open task', total?.oldest_hours, 'hours'),
      ],
      series: [],
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'open_tasks', label: 'Open tasks', type: 'count' },
        { key: 'unassigned', label: 'Unassigned', type: 'count' },
        { key: 'queued', label: 'Queued', type: 'count' },
        { key: 'in_progress', label: 'In progress', type: 'count' },
        { key: 'submitted', label: 'Awaiting review', type: 'count' },
        { key: 'returned', label: 'Returned', type: 'count' },
        { key: 'oldest_hours', label: 'Oldest (hours)', type: 'hours' },
        { key: 'oldest_task', label: 'Oldest task', type: 'text' },
      ],
      query: repo.queueByStage(r, f, grouping(ctx)),
    };
  },

  async revenue(ctx) {
    const { range: r, filters: f } = ctx;
    const [totals, now, series] = await Promise.all([
      repo.allRows(repo.revenue(r, f, 'total')),
      repo.outstandingNow(r, f),
      repo.allRows(repo.revenue(r, f, ctx.seriesUnit)),
    ]);
    const byService = ctx.groupBy === 'service';
    return {
      summary: [
        ...moneyItems(totals, 'invoiced', 'Invoiced', f),
        ...moneyItems(totals, 'paid', 'Paid', f),
        ...moneyItems(now, 'outstanding', 'Outstanding now', f),
        ...moneyItems(now, 'overdue', 'Overdue now', f),
        ...moneyItems(now, 'overdue_0_30', 'Overdue 0-30 days', f),
        ...moneyItems(now, 'overdue_31_60', 'Overdue 31-60 days', f),
        ...moneyItems(now, 'overdue_61_plus', 'Overdue 61+ days', f),
      ],
      series: [
        ...moneySeries(series, 'invoiced', 'Invoiced', f),
        ...moneySeries(series, 'paid', 'Paid', f),
      ],
      columns: [
        ...groupColumn(ctx.groupBy),
        ...(ctx.groupBy === 'organisation'
          ? [{ key: 'client_type', label: 'Client type', type: 'text' } as Column]
          : []),
        CURRENCY_COLUMN,
        {
          key: 'invoiced',
          label: byService ? 'Invoiced (lines before tax)' : 'Invoiced',
          type: 'money',
        },
        { key: 'invoices', label: 'Invoices', type: 'count' },
        { key: 'paid', label: 'Paid', type: 'money' },
        { key: 'payments', label: 'Payments', type: 'count' },
        { key: 'outstanding', label: 'Outstanding now', type: 'money' },
        { key: 'overdue', label: 'Overdue now', type: 'money' },
      ],
      query: repo.revenue(r, f, grouping(ctx)),
      notes: byService
        ? [
            'By service: invoice lines before discount and tax; payments cannot be split by service.',
          ]
        : [],
    };
  },

  async payments(ctx) {
    const { range: r, filters: f } = ctx;
    const [totals, series] = await Promise.all([
      repo.allRows(repo.payments(r, f, 'total')),
      repo.allRows(repo.payments(r, f, ctx.seriesUnit)),
    ]);
    const paid = sumCount(totals, 'paid');
    const finished =
      paid + ['failed', 'cancelled', 'expired'].reduce((t, k) => t + sumCount(totals, k), 0);
    return {
      summary: [
        count('attempts', 'Attempts', sumCount(totals, 'attempts')),
        count('paid', 'Paid', paid),
        count('failed', 'Failed', sumCount(totals, 'failed')),
        count('cancelled', 'Cancelled', sumCount(totals, 'cancelled')),
        count('expired', 'Expired', sumCount(totals, 'expired')),
        count('pending', 'Pending', sumCount(totals, 'pending')),
        measure(
          'success_rate',
          'Success rate',
          finished ? Math.round((1000 * paid) / finished) / 10 : null,
          'percent',
        ),
        ...moneyItems(totals, 'amount_paid', 'Amount paid', f),
      ],
      series: [
        countSeries(sumByKey(series, ['attempts', 'paid']), 'attempts', 'Attempts'),
        countSeries(sumByKey(series, ['attempts', 'paid']), 'paid', 'Paid'),
        ...moneySeries(series, 'amount_paid', 'Amount paid', f),
      ],
      columns: [
        ...groupColumn(ctx.groupBy),
        CURRENCY_COLUMN,
        { key: 'attempts', label: 'Attempts', type: 'count' },
        { key: 'paid', label: 'Paid', type: 'count' },
        { key: 'failed', label: 'Failed', type: 'count' },
        { key: 'cancelled', label: 'Cancelled', type: 'count' },
        { key: 'expired', label: 'Expired', type: 'count' },
        { key: 'pending', label: 'Pending', type: 'count' },
        { key: 'success_rate', label: 'Success rate', type: 'percent' },
        { key: 'amount_paid', label: 'Amount paid', type: 'money' },
      ],
      query: repo.payments(r, f, grouping(ctx)),
    };
  },

  async 'client-balances'(ctx) {
    const { range: r, filters: f } = ctx;
    const now = await repo.outstandingNow(r, f);
    return {
      summary: [
        ...moneyItems(now, 'outstanding', 'Outstanding', f),
        ...moneyItems(now, 'overdue', 'Overdue', f),
        // Per currency: a client owing in both currencies would otherwise count twice.
        ...currenciesOf(f).map((c) =>
          count(
            `clients_${c.toLowerCase()}`,
            `Clients with a balance (${c})`,
            now.find((r) => r.currency === c)?.clients,
          ),
        ),
        count('unpaid_invoices', 'Unpaid invoices', sumCount(now, 'unpaid_invoices')),
      ],
      series: [],
      columns: [
        { key: 'group', label: 'Organisation or client', type: 'text' },
        { key: 'client_type', label: 'Client type', type: 'text' },
        CURRENCY_COLUMN,
        { key: 'outstanding', label: 'Outstanding', type: 'money' },
        { key: 'overdue', label: 'Overdue', type: 'money' },
        { key: 'unpaid_invoices', label: 'Unpaid invoices', type: 'count' },
        { key: 'oldest_invoice', label: 'Oldest unpaid invoice', type: 'text' },
        { key: 'oldest_issued_at', label: 'Oldest issued', type: 'datetime' },
        { key: 'oldest_due_at', label: 'Oldest due', type: 'date' },
        { key: 'days_overdue', label: 'Most days overdue', type: 'number' },
      ],
      query: repo.clientBalances(r, f),
    };
  },

  async 'linguist-pay'(ctx) {
    const { range: r, filters: f } = ctx;
    const [totals, series] = await Promise.all([
      repo.allRows(repo.linguistPay(r, f, 'total')),
      repo.allRows(repo.linguistPay(r, f, ctx.seriesUnit)),
    ]);
    const summary = [
      count('tasks_completed', 'Tasks completed', sumCount(totals, 'tasks_completed')),
      count('no_pay_rate', 'Completed without a pay rate', sumCount(totals, 'no_pay_rate')),
      ...moneyItems(totals, 'earned', 'Earned', f),
      ...moneyItems(totals, 'paid', 'Paid', f),
      ...moneyItems(totals, 'owed', 'Owed', f),
    ];
    const seriesOut = moneySeries(series, 'earned', 'Earned', f);
    const notes = ['Pay rates from skills and settings are in MWK.'];
    if (ctx.table === 'no_pay_rate') {
      return {
        summary,
        series: seriesOut,
        columns: [
          { key: 'reference', label: 'Task', type: 'text' },
          { key: 'task_type', label: 'Task type', type: 'text' },
          { key: 'linguist', label: 'Linguist', type: 'text' },
          { key: 'request_reference', label: 'Request', type: 'text' },
          { key: 'service', label: 'Service', type: 'text' },
          CURRENCY_COLUMN,
          { key: 'approved_at', label: 'Approved', type: 'datetime' },
          { key: 'fix', label: 'Fix', type: 'text' },
        ],
        query: repo.noPayRateTasks(r, f),
        notes,
      };
    }
    return {
      summary,
      series: seriesOut,
      columns: [
        ...groupColumn(ctx.groupBy),
        CURRENCY_COLUMN,
        { key: 'tasks_completed', label: 'Tasks completed', type: 'count' },
        { key: 'earned', label: 'Earned', type: 'money' },
        { key: 'paid', label: 'Paid', type: 'money' },
        { key: 'owed', label: 'Owed', type: 'money' },
        { key: 'no_pay_rate', label: 'Without a pay rate', type: 'count' },
      ],
      query: repo.linguistPay(r, f, grouping(ctx)),
      notes,
    };
  },

  async 'linguist-workload'(ctx) {
    const { range: r, filters: f } = ctx;
    const [total] = await repo.allRows(repo.linguistWorkload(r, f, 'total'));
    return {
      summary: [
        count('open_tasks', 'Open tasks now', total?.open_tasks),
        count('completed', 'Tasks completed', total?.completed),
        measure('avg_hours', 'Average hours per task', total?.avg_hours, 'hours'),
        measure('return_rate', 'Return rate', total?.return_rate, 'percent'),
        measure('late_rate', 'Late rate', total?.late_rate, 'percent'),
      ],
      series: [],
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'open_tasks', label: 'Open tasks now', type: 'count' },
        { key: 'completed', label: 'Completed', type: 'count' },
        { key: 'avg_hours', label: 'Average hours', type: 'hours' },
        { key: 'reviews', label: 'Reviews', type: 'count' },
        { key: 'returned', label: 'Returned', type: 'count' },
        { key: 'return_rate', label: 'Return rate', type: 'percent' },
        { key: 'with_due_date', label: 'With a due date', type: 'count' },
        { key: 'late', label: 'Late', type: 'count' },
        { key: 'late_rate', label: 'Late rate', type: 'percent' },
      ],
      query: repo.linguistWorkload(r, f, grouping(ctx)),
    };
  },

  async 'quality-reviews'(ctx) {
    const { range: r, filters: f } = ctx;
    const [[total], series] = await Promise.all([
      repo.allRows(repo.qualityReviews(r, f, 'total')),
      repo.allRows(repo.qualityReviews(r, f, ctx.seriesUnit)),
    ]);
    const summary = [
      count('reviews', 'Reviews', total?.reviews),
      count('approved', 'Approved', total?.approved),
      count('returned', 'Returned', total?.returned),
      measure('return_rate', 'Return rate', total?.return_rate, 'percent'),
      measure(
        'avg_rounds_to_approval',
        'Average rounds before approval',
        total?.avg_rounds_to_approval,
        'number',
      ),
    ];
    const seriesOut = [
      countSeries(series, 'approved', 'Approved'),
      countSeries(series, 'returned', 'Returned'),
    ];
    if (ctx.table === 'return_reasons') {
      return {
        summary,
        series: seriesOut,
        columns: [
          { key: 'reason', label: 'Return reason', type: 'text' },
          { key: 'returned', label: 'Returned', type: 'count' },
          { key: 'share', label: 'Share of returns', type: 'percent' },
        ],
        query: repo.returnReasons(r, f),
      };
    }
    return {
      summary,
      series: seriesOut,
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'reviews', label: 'Reviews', type: 'count' },
        { key: 'approved', label: 'Approved', type: 'count' },
        { key: 'returned', label: 'Returned', type: 'count' },
        { key: 'reassigned', label: 'Reassigned', type: 'count' },
        { key: 'return_rate', label: 'Return rate', type: 'percent' },
        { key: 'avg_rounds_to_approval', label: 'Average rounds before approval', type: 'number' },
        { key: 'avg_accuracy', label: 'Average accuracy score', type: 'number' },
      ],
      query: repo.qualityReviews(r, f, grouping(ctx)),
    };
  },

  async revisions(ctx) {
    const { range: r, filters: f } = ctx;
    const [[total], series] = await Promise.all([
      repo.allRows(repo.revisions(r, f, 'total')),
      repo.allRows(repo.revisions(r, f, ctx.seriesUnit)),
    ]);
    return {
      summary: [
        count('requested', 'Revision requests', total?.requested),
        count('accepted', 'Accepted', total?.accepted),
        count('declined', 'Declined', total?.declined),
        count('open', 'Not answered yet', total?.open),
        measure(
          'avg_resolution_hours',
          'Average resolution time',
          total?.avg_resolution_hours,
          'hours',
        ),
      ],
      series: [countSeries(series, 'requested', 'Revision requests')],
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'requested', label: 'Requested', type: 'count' },
        { key: 'accepted', label: 'Accepted', type: 'count' },
        { key: 'declined', label: 'Declined', type: 'count' },
        { key: 'open', label: 'Not answered', type: 'count' },
        { key: 'billable', label: 'Billable', type: 'count' },
        { key: 'avg_resolution_hours', label: 'Average resolution hours', type: 'hours' },
      ],
      query: repo.revisions(r, f, grouping(ctx)),
    };
  },

  async customers(ctx) {
    const { range: r, filters: f } = ctx;
    // Only the revenue of top_clients has a currency; never ignore the filter silently.
    if (f.currency && ctx.table !== 'top_clients') {
      throw notSupported(ctx.def, 'currency', {
        table: ctx.table,
        supported_by_tables: ['top_clients'],
      });
    }
    const unit = (ctx.groupBy ?? 'month') as TimeGroup;
    const [[total], repeat, series] = await Promise.all([
      repo.allRows(repo.customers(r, 'total')),
      repo.repeatClients(r),
      repo.allRows(repo.customers(r, ctx.seriesUnit)),
    ]);
    const summary = [
      count('new_clients', 'New clients', total?.new_clients),
      count('active_clients', 'Active clients', total?.active_clients),
      count('repeat_clients', 'Repeat clients', repeat),
      count('enquiries_received', 'Enquiries received', total?.enquiries_received),
      count('enquiries_converted', 'Enquiries converted', total?.enquiries_converted),
      measure('conversion_rate', 'Conversion rate', total?.conversion_rate, 'percent'),
      count('tickets_opened', 'Tickets opened', total?.tickets_opened),
      count('tickets_closed', 'Tickets closed', total?.tickets_closed),
      measure(
        'median_first_response_hours',
        'Median first response',
        total?.median_first_response_hours,
        'hours',
      ),
    ];
    const seriesOut = [
      countSeries(series, 'new_clients', 'New clients'),
      countSeries(series, 'enquiries_received', 'Enquiries received'),
      countSeries(series, 'tickets_opened', 'Tickets opened'),
    ];
    if (ctx.table === 'top_clients') {
      return {
        summary,
        series: seriesOut,
        columns: [
          { key: 'group', label: 'Organisation or client', type: 'text' },
          { key: 'client_type', label: 'Client type', type: 'text' },
          CURRENCY_COLUMN,
          { key: 'revenue', label: 'Revenue (payments confirmed)', type: 'money' },
          { key: 'payments', label: 'Payments', type: 'count' },
        ],
        query: repo.topClients(r, f),
      };
    }
    return {
      summary,
      series: seriesOut,
      columns: [
        { key: 'group', label: GROUP_LABELS[unit], type: 'text' },
        { key: 'new_clients', label: 'New clients', type: 'count' },
        { key: 'active_clients', label: 'Active clients', type: 'count' },
        { key: 'enquiries_received', label: 'Enquiries received', type: 'count' },
        { key: 'enquiries_converted', label: 'Enquiries converted', type: 'count' },
        { key: 'conversion_rate', label: 'Conversion rate', type: 'percent' },
        { key: 'tickets_opened', label: 'Tickets opened', type: 'count' },
        { key: 'tickets_closed', label: 'Tickets closed', type: 'count' },
        { key: 'median_first_response_hours', label: 'Median first response hours', type: 'hours' },
      ],
      query: repo.customers(r, unit),
    };
  },

  async delivery(ctx) {
    const { range: r, filters: f } = ctx;
    const [[total], series] = await Promise.all([
      repo.allRows(repo.delivery(r, f, 'total')),
      repo.allRows(repo.delivery(r, f, ctx.seriesUnit)),
    ]);
    return {
      summary: [
        count('deliveries', 'Deliveries', total?.deliveries),
        count('files', 'Files delivered', total?.files),
        measure('files_per_delivery', 'Files per delivery', total?.files_per_delivery, 'number'),
        measure(
          'avg_hours_approval_to_delivery',
          'Last approval to delivery',
          total?.avg_hours_approval_to_delivery,
          'hours',
        ),
        measure(
          'avg_hours_delivery_to_client_approval',
          'Delivery to client approval',
          total?.avg_hours_delivery_to_client_approval,
          'hours',
        ),
        count('needed_revision', 'Needed a revision', total?.needed_revision),
        measure('revision_rate', 'Revision rate', total?.revision_rate, 'percent'),
      ],
      series: [countSeries(series, 'deliveries', 'Deliveries')],
      columns: [
        ...groupColumn(ctx.groupBy),
        { key: 'deliveries', label: 'Deliveries', type: 'count' },
        { key: 'files', label: 'Files', type: 'count' },
        { key: 'files_per_delivery', label: 'Files per delivery', type: 'number' },
        {
          key: 'avg_hours_approval_to_delivery',
          label: 'Approval to delivery (hours)',
          type: 'hours',
        },
        { key: 'client_approved', label: 'Client approved', type: 'count' },
        {
          key: 'avg_hours_delivery_to_client_approval',
          label: 'Delivery to client approval (hours)',
          type: 'hours',
        },
        { key: 'needed_revision', label: 'Needed a revision', type: 'count' },
        { key: 'revision_rate', label: 'Revision rate', type: 'percent' },
      ],
      query: repo.delivery(r, f, grouping(ctx)),
    };
  },

  async 'system-health'(ctx) {
    const r = ctx.range;
    const [messages, webhooks, files, jobsAvailable, maintenance] = await Promise.all([
      repo.notificationTotals(r),
      repo.allRows(repo.webhooks(r)),
      repo.allRows(repo.filesByScanStatus(r)),
      repo.jobsAvailable(),
      repo.maintenanceChanges(r).count(),
    ]);
    const jobs = jobsAvailable ? await repo.allRows(repo.jobFailures(r)) : null;
    const channel = (name: string, metric: 'sent' | 'failed') =>
      messages.find((m) => m.channel === name)?.[metric] ?? 0;
    const file = (status: string) => files.find((f) => f.scan_status === status);
    const summary = [
      count('emails_sent', 'Emails sent', channel('email', 'sent')),
      count('emails_failed', 'Emails failed', channel('email', 'failed')),
      count('sms_sent', 'SMS sent', channel('sms', 'sent')),
      count('sms_failed', 'SMS failed', channel('sms', 'failed')),
      count('whatsapp_sent', 'WhatsApp sent', channel('whatsapp', 'sent')),
      count('whatsapp_failed', 'WhatsApp failed', channel('whatsapp', 'failed')),
      count('webhook_failures', 'Payment webhook failures', sumCount(webhooks, 'failed')),
      count('files_pending', 'Files waiting for a scan', file('pending')?.files),
      count('files_infected', 'Infected files', file('infected')?.files),
      count('files_scan_failed', 'Files the scan failed on', file('failed')?.files),
      measure(
        'oldest_pending_hours',
        'Oldest pending scan',
        file('pending')?.oldest_pending_hours,
        'hours',
      ),
      {
        key: 'job_failures',
        label: 'Background job failures',
        value: jobs ? sumCount(jobs, 'failed') : null,
        unit: 'count' as const,
      },
      count('maintenance_changes', 'Maintenance mode changes', maintenance),
    ];
    const notes = jobs
      ? [
          'Background jobs: pg-boss keeps finished jobs for 1 to 24 hours, so older failures are not counted.',
        ]
      : [
          'Background jobs: the job tables do not exist yet (the worker has never run), so job failures are not known.',
        ];
    const tables: Record<string, { columns: Column[]; query: () => TableQuery }> = {
      notifications: {
        columns: [
          { key: 'event', label: 'Event', type: 'text' },
          { key: 'channel', label: 'Channel', type: 'text' },
          { key: 'sent', label: 'Sent', type: 'count' },
          { key: 'failed', label: 'Failed', type: 'count' },
          { key: 'queued', label: 'Queued', type: 'count' },
          { key: 'failure_rate', label: 'Failure rate', type: 'percent' },
        ],
        query: () => repo.notificationsByEvent(r),
      },
      webhooks: {
        columns: [
          { key: 'provider', label: 'Provider', type: 'text' },
          { key: 'received', label: 'Received', type: 'count' },
          { key: 'processed', label: 'Processed', type: 'count' },
          { key: 'failed', label: 'Failed', type: 'count' },
          { key: 'ignored', label: 'Ignored', type: 'count' },
        ],
        query: () => repo.webhooks(r),
      },
      files: {
        columns: [
          { key: 'scan_status', label: 'Scan status', type: 'text' },
          { key: 'files', label: 'Files', type: 'count' },
          { key: 'oldest_pending_hours', label: 'Oldest pending (hours)', type: 'hours' },
        ],
        query: () => repo.filesByScanStatus(r),
      },
      jobs: {
        columns: [
          { key: 'queue', label: 'Queue', type: 'text' },
          { key: 'failed', label: 'Failed', type: 'count' },
          { key: 'last_failed_at', label: 'Last failure', type: 'datetime' },
        ],
        query: () => (jobsAvailable ? repo.jobFailures(r) : EMPTY_TABLE),
      },
      maintenance: {
        columns: [
          { key: 'occurred_at', label: 'When', type: 'datetime' },
          { key: 'action', label: 'Change', type: 'text' },
          { key: 'enabled_after', label: 'On afterwards', type: 'boolean' },
        ],
        query: () => repo.maintenanceChanges(r),
      },
    };
    const chosen = tables[ctx.table] ?? tables.notifications;
    return { summary, series: [], columns: chosen.columns, query: chosen.query(), notes };
  },
};

const EMPTY_TABLE: TableQuery = {
  count: () => Promise.resolve(0),
  fetch: () => Promise.resolve([]),
};

/** Adds count metrics of every currency per key (a count series is not per currency). */
function sumByKey(rows: Row[], metrics: readonly string[]): Row[] {
  const byKey = new Map<string, Row>();
  for (const row of rows) {
    const key = String(row.key);
    const into = byKey.get(key) ?? { key };
    for (const m of metrics) into[m] = (num(into[m]) ?? 0) + (num(row[m]) ?? 0);
    byKey.set(key, into);
  }
  return [...byKey.values()];
}

/* ------------------------------------------------------------------------- */
/* Parameters                                                                */
/* ------------------------------------------------------------------------- */

const FILTER_FIELDS: Record<FilterKey, keyof ReportQuery> = {
  service: 'service',
  source_language: 'source_language',
  target_language: 'target_language',
  organisation: 'organisation',
  linguist: 'linguist',
  status: 'status',
  currency: 'currency',
};

function notSupported(def: ReportDef, parameter: string, extra: Record<string, unknown> = {}) {
  return new AppError(
    400,
    'REPORT_PARAMETER_NOT_SUPPORTED',
    `The "${def.key}" report does not take "${parameter}"`,
    { parameter, ...extra },
  );
}

function loadReport(key: string): ReportDef {
  const def = REPORTS_BY_KEY.get(key);
  if (!def) {
    throw new NotFoundError('There is no report with this key', {
      reason: 'REPORT_NOT_FOUND',
      reports: REPORTS.map((r) => r.key),
    });
  }
  return def;
}

/** from and to in Malawi time: default the last 30 days; at most 24 months. */
export function resolveRange(
  query: Pick<ReportQuery, 'from' | 'to'>,
  now = new Date(),
): ReportRange {
  const today = todayIso(now);
  const to = query.to ?? (query.from && query.from > today ? query.from : today);
  const from = query.from ?? addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  if (from > to) {
    throw new ValidationError('"from" must be on or before "to"', {
      issues: [{ path: 'to', code: 'invalid_value', message: '"from" must be on or before "to"' }],
    });
  }
  if (to >= addMonths(from, MAX_RANGE_MONTHS)) {
    throw new AppError(
      400,
      'REPORT_RANGE_TOO_LONG',
      `A report covers at most ${MAX_RANGE_MONTHS} months`,
      {
        from,
        to,
        max_months: MAX_RANGE_MONTHS,
        latest_to: addDays(addMonths(from, MAX_RANGE_MONTHS), -1),
      },
    );
  }
  return {
    from,
    to,
    start: malawiDayStart(from),
    end: new Date(malawiDayStart(to).getTime() + DAY_MS),
    now,
    today,
  };
}

/** Checks the parameters against the report: nothing it does not take is accepted. */
function resolveContext(def: ReportDef, query: ReportQuery, now: Date): Ctx {
  for (const filter of FILTER_KEYS) {
    if (query[FILTER_FIELDS[filter]] !== undefined && !def.filters.includes(filter)) {
      throw notSupported(def, filter, { supported_filters: def.filters });
    }
  }
  if (query.status !== undefined && !def.status_values?.includes(query.status)) {
    throw new ValidationError('Not a status this report knows', {
      issues: [
        {
          path: 'status',
          code: 'invalid_value',
          message: `Allowed: ${(def.status_values ?? []).join(', ')}`,
        },
      ],
    });
  }
  let groupBy: GroupBy | null = def.group_by?.default ?? null;
  if (query.group_by !== undefined) {
    if (!def.group_by || !def.group_by.options.includes(query.group_by)) {
      throw notSupported(def, 'group_by', {
        value: query.group_by,
        allowed: def.group_by?.options ?? [],
      });
    }
    groupBy = query.group_by;
  }
  const table = query.table ?? def.tables[0].key;
  if (!def.tables.some((t) => t.key === table)) {
    throw notSupported(def, 'table', { value: table, allowed: def.tables.map((t) => t.key) });
  }
  const range = resolveRange(query, now);
  const isTimeGroup = (g: GroupBy | null): g is TimeGroup =>
    g !== null && (TIME_GROUPS as readonly string[]).includes(g);
  const days = Math.round((range.end.getTime() - range.start.getTime()) / DAY_MS);
  const seriesUnit: TimeGroup = isTimeGroup(groupBy)
    ? groupBy
    : days <= 62
      ? 'day'
      : days <= 366
        ? 'week'
        : 'month';
  return {
    def,
    range,
    groupBy,
    table,
    seriesUnit,
    filters: {
      service: query.service,
      sourceLanguage: query.source_language,
      targetLanguage: query.target_language,
      organisation: query.organisation,
      linguist: query.linguist,
      status: query.status,
      currency: query.currency,
    },
  };
}

/** Reports cover the whole business: only scope "all" of reports:view opens them. */
function requireAllScope(scope: Scope): void {
  if (scope !== 'all') {
    throw new AppError(
      403,
      'PERMISSION_DENIED',
      'Reports need the "reports:view" permission for all records',
      { permission: 'reports:view', scope, required_scope: 'all' },
    );
  }
}

/* ------------------------------------------------------------------------- */
/* Rows                                                                      */
/* ------------------------------------------------------------------------- */

/** "2026-12-23T14:05:00+02:00": an instant in Malawi time (no daylight saving). */
function malawiTime(value: Date): string {
  return `${new Date(value.getTime() + 2 * 3_600_000).toISOString().slice(0, 19)}+02:00`;
}

/** A database value as text (strings, numbers, decimals, dates). */
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Decimal) return value.toString();
  return JSON.stringify(value);
}

const asDate = (value: unknown): Date | null =>
  value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;

/** A raw row as the table shows it: the report's columns plus `key` (JSON only). */
function shapeRow(ctx: Ctx, columns: Column[], raw: Row): Row {
  const out: Row = {};
  const key = raw.key === undefined ? undefined : text(raw.key);
  // Tables that do not follow group_by (client balances, top clients) show the plain label.
  const usesGroupBy = ctx.def.tables.find((t) => t.key === ctx.table)?.uses_group_by ?? false;
  for (const col of columns) {
    const value = raw[col.key];
    switch (col.key) {
      case 'group':
        out.group = groupLabel(usesGroupBy ? ctx.groupBy : null, key ?? '', raw.label);
        continue;
      case 'client_type':
        out.client_type = key?.startsWith('organisation:') ? 'organisation' : 'individual';
        continue;
      case 'fix':
        out.fix = `PATCH /admin/tasks/${String(raw.task_id)}`;
        continue;
      default:
        break;
    }
    if (value === null || value === undefined) {
      out[col.key] = null;
      continue;
    }
    switch (col.type) {
      case 'money':
        out[col.key] = money(value);
        break;
      case 'count':
      case 'number':
      case 'percent':
      case 'hours':
        out[col.key] = num(value);
        break;
      case 'datetime':
        out[col.key] = asDate(value)?.toISOString() ?? null;
        break;
      case 'date':
        out[col.key] = asDate(value)?.toISOString().slice(0, 10) ?? null;
        break;
      case 'boolean':
        out[col.key] = Boolean(value);
        break;
      default:
        out[col.key] = text(value);
    }
  }
  // Ids for links on screen (not CSV columns): the group key (organisation:<id>, client:<id>,
  // a linguist id, a service code...), the task of a NO_PAY_RATE row, the late request.
  if (key !== undefined) out.key = key;
  if (raw.task_id !== undefined) out.task_id = raw.task_id;
  if (raw.id !== undefined && ctx.table === 'late') out.id = raw.id;
  return out;
}

/** One CSV line of a shaped row: same columns, dates in Malawi time. */
function csvValues(columns: Column[], row: Row): CsvValue[] {
  return columns.map((col) => {
    const value = row[col.key];
    if (value === null || value === undefined) return null;
    switch (col.type) {
      case 'money':
        return { decimal: text(value) };
      case 'count':
      case 'number':
      case 'percent':
      case 'hours':
        return typeof value === 'number' ? value : text(value);
      case 'datetime':
        return malawiTime(new Date(text(value)));
      case 'boolean':
        return value ? 'yes' : 'no';
      default:
        return text(value);
    }
  });
}

/* ------------------------------------------------------------------------- */

export const reportsService = {
  catalogue(scope: Scope) {
    requireAllScope(scope);
    return {
      results: REPORTS.map((r) => ({
        key: r.key,
        title: r.title,
        group: r.group,
        description: r.description,
        uses_range: r.uses_range,
        filters: r.filters,
        status_values: r.status_values ?? null,
        group_by: r.group_by,
        tables: r.tables,
        definitions: r.definitions,
      })),
      time_zone: BUSINESS_TIME_ZONE,
      default_range_days: DEFAULT_RANGE_DAYS,
      max_range_months: MAX_RANGE_MONTHS,
      max_csv_rows: MAX_CSV_ROWS,
    };
  },

  async report(scope: Scope, key: string, query: ReportQuery, url: string, now = new Date()) {
    requireAllScope(scope);
    const def = loadReport(key);
    const ctx = resolveContext(def, query, now);
    const built = await BUILDERS[def.key](ctx);
    const offset = (query.page - 1) * query.page_size;
    const [total, rows] = await Promise.all([
      built.query.count(),
      built.query.fetch({ offset, limit: query.page_size }),
    ]);
    const page = buildPage([], total, query, url);
    return {
      key: def.key,
      title: def.title,
      group: def.group,
      from: ctx.range.from,
      to: ctx.range.to,
      time_zone: BUSINESS_TIME_ZONE,
      uses_range: def.uses_range,
      generated_at: now.toISOString(),
      group_by: ctx.groupBy,
      table: ctx.table,
      filters: Object.fromEntries(
        FILTER_KEYS.flatMap((k) => {
          const v = query[FILTER_FIELDS[k]];
          return v === undefined ? [] : [[k, v]];
        }),
      ),
      currency_notes: [CURRENCY_NOTE, ...(built.notes ?? [])],
      summary: built.summary,
      series: built.series,
      columns: built.columns,
      rows: rows.map((row) => shapeRow(ctx, built.columns, row)),
      pagination: {
        count: total,
        page: query.page,
        page_size: query.page_size,
        next: page.next,
        previous: page.previous,
      },
    };
  },

  /**
   * CSV of the report's table (every row, in batches). Audited as report.export (who, which
   * report, range, filters, rows) before the first byte is sent. 422 REPORT_TOO_LARGE above
   * MAX_CSV_ROWS rows.
   */
  async exportCsv(
    user: AuthUser,
    scope: Scope,
    key: string,
    query: ReportQuery,
    context: AuditContext,
    now = new Date(),
  ) {
    requireAllScope(scope);
    const def = loadReport(key);
    const ctx = resolveContext(def, query, now);
    const built = await BUILDERS[def.key](ctx);
    const rows = await built.query.count();
    if (rows > MAX_CSV_ROWS) {
      throw new AppError(
        422,
        'REPORT_TOO_LARGE',
        `The export would have ${rows} rows; at most ${MAX_CSV_ROWS} can be exported. Choose a shorter range or more filters.`,
        { rows, max_rows: MAX_CSV_ROWS },
      );
    }
    const isDefaultTable = ctx.table === def.tables[0].key;
    const fileName = `report-${def.key}${isDefaultTable ? '' : `-${ctx.table}`}-${ctx.range.from}-${ctx.range.to}.csv`;
    await auditService.log({
      action: 'report.export',
      entityType: 'report',
      entityId: null,
      before: null,
      after: {
        report: def.key,
        table: ctx.table,
        group_by: ctx.groupBy,
        from: ctx.range.from,
        to: ctx.range.to,
        filters: Object.fromEntries(
          FILTER_KEYS.flatMap((k) => {
            const v = query[FILTER_FIELDS[k]];
            return v === undefined ? [] : [[k, v]];
          }),
        ),
        rows,
        exported_by: user.id,
      },
      context,
    });
    const columns = built.columns;
    async function* lines(): AsyncGenerator<string> {
      yield CSV_BOM + csvLine(columns.map((c) => c.label));
      for (let offset = 0; offset < rows; offset += CSV_BATCH) {
        const batch = await built.query.fetch({ offset, limit: CSV_BATCH });
        if (batch.length === 0) break;
        yield batch.map((raw) => csvLine(csvValues(columns, shapeRow(ctx, columns, raw)))).join('');
      }
    }
    return { fileName, rows, lines: lines() };
  },
};
