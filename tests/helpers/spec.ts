import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface SpecRow {
  method: string;
  /** As in API_Endpoints.md, relative to /api/v1 (e.g. /admin/tasks/{taskId}). */
  path: string;
  access: string;
  phase: number;
  line: number;
}

const SPEC = fileURLToPath(new URL('../../docs/API_Endpoints.md', import.meta.url));
const ROW = /^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \| .* \| ([^|]+) \| (\d) \|$/;

/** Every endpoint row of docs/API_Endpoints.md (method, path, access, phase). */
export function specRows(): SpecRow[] {
  return readFileSync(SPEC, 'utf8')
    .split(/\r?\n/)
    .flatMap((text, i) => {
      const m = ROW.exec(text);
      return m
        ? [{ method: m[1], path: m[2], access: m[3].trim(), phase: Number(m[4]), line: i + 1 }]
        : [];
    });
}
