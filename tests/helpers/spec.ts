import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface SpecRow {
  method: string;
  /** As in API_Endpoints.md, relative to /api/v1 (e.g. /admin/tasks/{taskId}). */
  path: string;
  access: string;
  phase: number;
  line: number;
  /** The description column, as written. */
  purpose: string;
  /** The "### " heading the row is under. */
  section: string;
}

const SPEC = fileURLToPath(new URL('../../docs/API_Endpoints.md', import.meta.url));
const ROW = /^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \| (.*) \| ([^|]+) \| (\d) \|$/;

/** Every endpoint row of docs/API_Endpoints.md (method, path, purpose, access, phase). */
export function specRows(): SpecRow[] {
  let section = '';
  return readFileSync(SPEC, 'utf8')
    .split(/\r?\n/)
    .flatMap((text, i) => {
      const heading = /^#{2,4} (.+)$/.exec(text);
      if (heading) section = heading[1].trim();
      const m = ROW.exec(text);
      return m
        ? [
            {
              method: m[1],
              path: m[2],
              purpose: m[3].trim(),
              access: m[4].trim(),
              phase: Number(m[5]),
              line: i + 1,
              section,
            },
          ]
        : [];
    });
}
