/*
 * A small JSON Schema (draft 2020-12 subset, as produced by z.toJSONSchema and by
 * shapeToJsonSchema) to TypeScript emitter for docs/api-reference/types.
 *
 * Supported: type (single or list), null, enum, const, anyOf/oneOf (union), allOf
 * (intersection), objects (properties, required, additionalProperties), arrays (items,
 * prefixItems), string formats and descriptions as JSDoc. Anything else becomes `unknown`.
 */

export type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema | false;
  prefixItems?: JsonSchema[];
  format?: string;
  description?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  'x-observed-values'?: string[];
  [key: string]: unknown;
};

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const literal = (v: unknown) => JSON.stringify(v);
const key = (k: string) => (IDENT.test(k) ? k : JSON.stringify(k));

function dedupe(parts: string[]): string[] {
  return [...new Set(parts)];
}

function union(parts: string[]): string {
  const list = dedupe(parts.filter((p) => p !== 'never'));
  if (list.length === 0) return 'never';
  if (list.includes('unknown')) return 'unknown';
  // "me" | "none" | string is just string to TypeScript (the values are in the reference).
  const simple = list.includes('string') ? list.filter((p) => !/^"/.test(p)) : list;
  if (simple.length === 1) return simple[0];
  // A union inside a union needs no brackets; an intersection does.
  return simple.map((p) => (p.includes(' & ') && !p.startsWith('{') ? `(${p})` : p)).join(' | ');
}

/** Comment lines for a property: description, format, constraints, default. */
function docOf(s: JsonSchema): string[] {
  const out: string[] = [];
  if (s.description) out.push(s.description);
  const notes: string[] = [];
  if (s.format) notes.push(`format: ${s.format}`);
  if (s.minLength !== undefined) notes.push(`min length ${s.minLength}`);
  if (s.maxLength !== undefined) notes.push(`max length ${s.maxLength}`);
  if (s.minimum !== undefined) notes.push(`minimum ${s.minimum}`);
  if (s.exclusiveMinimum !== undefined)
    notes.push(`greater than ${JSON.stringify(s.exclusiveMinimum)}`);
  if (s.minItems !== undefined) notes.push(`min items ${JSON.stringify(s.minItems)}`);
  if (s.maxItems !== undefined) notes.push(`max items ${JSON.stringify(s.maxItems)}`);
  if (s.maximum !== undefined) notes.push(`maximum ${s.maximum}`);
  if (s.pattern) notes.push(`pattern ${s.pattern}`);
  if (s.default !== undefined) notes.push(`default ${JSON.stringify(s.default)}`);
  if (s['x-observed-values']?.length) {
    notes.push(`values seen: ${s['x-observed-values'].join(', ')}`);
  }
  if (notes.length) out.push(notes.join('; '));
  return out;
}

const pad = (n: number) => '  '.repeat(n);

/** The TypeScript type expression for a schema. */
export function tsType(s: JsonSchema | boolean | undefined, depth = 0): string {
  if (s === undefined || s === true) return 'unknown';
  if (s === false) return 'never';
  if (s.const !== undefined) return literal(s.const);
  if (s.enum) return union(s.enum.map(literal));
  if (s.anyOf || s.oneOf) return union((s.anyOf ?? s.oneOf)!.map((x) => tsType(x, depth)));
  if (s.allOf) {
    return dedupe(s.allOf.map((x) => tsType(x, depth)))
      .map((p) => (p.includes('|') ? `(${p})` : p))
      .join(' & ');
  }
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  if (types.length === 0) {
    return s.properties ? objectType(s, depth) : 'unknown';
  }
  return union(types.map((t) => single(t, s, depth)));
}

function single(t: string, s: JsonSchema, depth: number): string {
  switch (t) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      if (s.prefixItems) return `[${s.prefixItems.map((x) => tsType(x, depth)).join(', ')}]`;
      const item = tsType(s.items === undefined ? true : s.items, depth);
      return /^[\w.]+$|^\{|^"/.test(item) && !item.includes('|') ? `${item}[]` : `Array<${item}>`;
    }
    case 'object':
      return objectType(s, depth);
    default:
      return 'unknown';
  }
}

function objectType(s: JsonSchema, depth: number): string {
  const props = s.properties ?? {};
  const required = new Set(s.required ?? []);
  const lines: string[] = [];
  for (const [name, prop] of Object.entries(props)) {
    const doc = docOf(prop);
    if (doc.length === 1) lines.push(`${pad(depth + 1)}/** ${doc[0].replace(/\*\//g, '* /')} */`);
    else if (doc.length > 1) {
      lines.push(`${pad(depth + 1)}/**`);
      for (const d of doc) lines.push(`${pad(depth + 1)} * ${d.replace(/\*\//g, '* /')}`);
      lines.push(`${pad(depth + 1)} */`);
    }
    lines.push(
      `${pad(depth + 1)}${key(name)}${required.has(name) ? '' : '?'}: ${tsType(prop, depth + 1)};`,
    );
  }
  const extra = s.additionalProperties;
  if (extra && Object.keys(props).length === 0) {
    return `Record<string, ${tsType(extra, depth)}>`;
  }
  if (extra) {
    lines.push(`${pad(depth + 1)}[key: string]: unknown;`);
  }
  if (lines.length === 0) {
    return extra === false ? 'Record<string, never>' : 'Record<string, unknown>';
  }
  return `{\n${lines.join('\n')}\n${pad(depth)}}`;
}

/** `export type Name = ...;` with an optional JSDoc block. */
export function tsDeclaration(name: string, schema: JsonSchema, doc: string[] = []): string {
  const head = doc.length ? `/**\n${doc.map((d) => ` * ${d}`).join('\n')}\n */\n` : '';
  return `${head}export type ${name} = ${tsType(schema)};\n`;
}
