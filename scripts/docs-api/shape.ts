/*
 * Response shapes inferred from real responses (docs/api-reference/samples.json).
 *
 * A shape records, for every field path, the JSON types seen, how often the field was present,
 * string formats and (for enum-like fields) the values seen. Shapes from many responses are
 * merged. Used by the recorder (tests/setup/response-recorder.ts), the drift check, and the
 * generator (field tables, JSON Schema, TypeScript types).
 */

import type { JsonSchema } from './emit-ts.js';

export type JsonType = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object';

export interface ShapeNode {
  /** Sorted JSON types seen at this path. */
  types: JsonType[];
  /** Times this value was an object (to tell always-present fields from optional ones). */
  objects?: number;
  props?: Record<string, ShapeProp>;
  /** Element shape of arrays (absent when every array seen was empty). */
  items?: ShapeNode;
  /** Free-form object (settings values, audit data, localised maps...): keys not checked. */
  open?: true;
  /** String formats seen: uuid, date-time, date, decimal, email, uri. */
  formats?: string[];
  /** Values seen for enum-like fields (status, type...), at most MAX_VALUES. */
  values?: string[];
}

export interface ShapeProp extends ShapeNode {
  /** Times the field was present in an object. */
  seen: number;
}

/** Field names whose values are free-form JSON by design. */
export const OPEN_FIELDS = new Set([
  'options',
  'details',
  'before',
  'after',
  'before_data',
  'after_data',
  'metadata',
  'payload',
  'quality_flags',
  'provider_response',
  'evidence',
  'bill_to',
  'content',
  // Portfolio item body: free-form page content (blocks, cover_alt; older rows have intro).
  'body',
  'blocks',
  'variables',
  'value',
  'default',
  'options_schema',
  'schema',
  'config',
  'checks_detail',
  'answers',
  'meta',
  'data',
  'issues',
]);

const ENUM_FIELD =
  /(^|_)(status|type|kind|method|currency|role|scope|channel|priority|category|format|outcome|mode|level|tier|availability|source|unit|direction|decision|state|action|event)$/;
const MAX_VALUES = 20;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

const typeOf = (v: unknown): JsonType =>
  v === null
    ? 'null'
    : Array.isArray(v)
      ? 'array'
      : typeof v === 'object'
        ? 'object'
        : typeof v === 'number'
          ? 'number'
          : typeof v === 'boolean'
            ? 'boolean'
            : 'string';

export function stringFormat(s: string): string | null {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return 'uuid';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    return 'date-time';
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'date';
  if (/^-?\d+\.\d+$/.test(s)) return 'decimal';
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return 'email';
  if (/^https?:\/\//.test(s)) return 'uri';
  return null;
}

const addSorted = <T>(list: T[] | undefined, value: T, max = Infinity): T[] => {
  const out = list ? [...list] : [];
  if (!out.includes(value) && out.length < max) out.push(value);
  return out.sort();
};

/** A key that is data, not a field name (ids, language codes with dashes, labels). */
const dynamicKey = (key: string) => !IDENTIFIER.test(key) || /^[0-9a-f]{8}_/.test(key);

/** The shape of one JSON value. */
export function shapeOf(value: unknown, field = ''): ShapeNode {
  const t = typeOf(value);
  const node: ShapeNode = { types: [t] };
  if (t === 'object' && OPEN_FIELDS.has(field)) {
    node.open = true;
    return node;
  }
  if (t === 'string') {
    const f = stringFormat(value as string);
    if (f) node.formats = [f];
    if (ENUM_FIELD.test(field) && (value as string).length <= 40 && !f) {
      node.values = [value as string];
    }
  } else if (t === 'array') {
    const items = (value as unknown[]).map((v) => shapeOf(v, field));
    if (items.length > 0) node.items = items.reduce(mergeShapes);
  } else if (t === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.some(([k]) => dynamicKey(k))) {
      node.open = true;
      return node;
    }
    node.objects = 1;
    node.props = {};
    for (const [k, v] of entries) node.props[k] = { ...shapeOf(v, k), seen: 1 };
  }
  return node;
}

/** Merges two shapes of the same path. */
export function mergeShapes(a: ShapeNode, b: ShapeNode): ShapeNode {
  const out: ShapeNode = { types: [...new Set([...a.types, ...b.types])].sort() };
  if (a.open || b.open) {
    out.open = true;
    return out;
  }
  const formats = [...new Set([...(a.formats ?? []), ...(b.formats ?? [])])].sort();
  if (formats.length) out.formats = formats;
  let values: string[] | undefined;
  for (const v of [...(a.values ?? []), ...(b.values ?? [])])
    values = addSorted(values, v, MAX_VALUES);
  if (values) out.values = values;
  if (a.items || b.items) {
    out.items = a.items && b.items ? mergeShapes(a.items, b.items) : (a.items ?? b.items);
  }
  if (a.props || b.props) {
    out.objects = (a.objects ?? 0) + (b.objects ?? 0);
    out.props = {};
    for (const key of new Set([...Object.keys(a.props ?? {}), ...Object.keys(b.props ?? {})])) {
      const pa = a.props?.[key];
      const pb = b.props?.[key];
      out.props[key] =
        pa && pb ? { ...mergeShapes(pa, pb), seen: pa.seen + pb.seen } : { ...(pa ?? pb)! };
    }
    // Many different keys across responses: a map, not a record.
    if (Object.keys(out.props).length > 80) {
      delete out.props;
      delete out.objects;
      out.open = true;
    }
  }
  return out;
}

/** A field is always present when it was in every object seen at its parent. */
export const alwaysPresent = (parent: ShapeNode, prop: ShapeProp) =>
  (parent.objects ?? 0) > 0 && prop.seen >= (parent.objects ?? 0);

/**
 * Differences between a live value and the documented shape that matter for the UI: a new
 * field, or a type never documented. Harmless widening is allowed: null where a value was
 * documented, a field that is missing, new enum values, anything under a free-form field.
 */
export function driftOf(value: unknown, node: ShapeNode, path = '$'): string[] {
  if (node.open) return [];
  const t = typeOf(value);
  if (t === 'null') return [];
  if (!node.types.includes(t)) {
    // Documented only as null: its type was never observed, so anything is accepted.
    if (node.types.length === 1 && node.types[0] === 'null') return [];
    return [`${path}: is ${t}, documented as ${node.types.join(' | ')}`];
  }
  if (t === 'array') {
    if (!node.items) return [];
    return (value as unknown[]).flatMap((v, i) =>
      i < 50 ? driftOf(v, node.items!, `${path}[]`) : [],
    );
  }
  if (t === 'object') {
    if (!node.props) return [];
    const out: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const prop = node.props[k];
      if (!prop) out.push(`${path}.${k}: new field, not documented`);
      else out.push(...driftOf(v, prop, `${path}.${k}`));
    }
    return out;
  }
  return [];
}

/** JSON Schema (draft 2020-12 subset) of an inferred shape. */
export function shapeToJsonSchema(node: ShapeNode): JsonSchema {
  if (node.open) return { description: 'Free-form JSON' };
  const variants: JsonSchema[] = [];
  for (const t of node.types) {
    if (t === 'null') variants.push({ type: 'null' });
    else if (t === 'array') {
      variants.push({ type: 'array', items: node.items ? shapeToJsonSchema(node.items) : {} });
    } else if (t === 'object') {
      const props = node.props ?? {};
      variants.push({
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(props).map(([k, p]) => [k, shapeToJsonSchema(p)]),
        ),
        required: Object.entries(props)
          .filter(([, p]) => alwaysPresent(node, p))
          .map(([k]) => k),
      });
    } else {
      const s: JsonSchema = { type: t };
      if (t === 'string' && node.formats?.length === 1) s.format = node.formats[0];
      if (t === 'string' && node.values?.length) s['x-observed-values'] = node.values;
      variants.push(s);
    }
  }
  if (variants.length === 0) return {};
  return variants.length === 1 ? variants[0] : { anyOf: variants };
}
