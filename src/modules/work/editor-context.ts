import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/types.js';
import type { AuditContext } from '../../services/audit.service.js';
import { filesService } from '../files/files.service.js';
import { workRepository as repo } from './work.repository.js';

type OwnTask = NonNullable<Awaited<ReturnType<typeof repo.findOwn>>>;

/** Files the editor cannot play: answered as media null with the reason, not as an error. */
const UNPLAYABLE = new Set(['FILE_INFECTED', 'FILE_NOT_READY']);

/**
 * What the transcript and subtitle editors show next to the text, so they open with one call:
 *  - brief: the task instructions and client notes, with a summary of the glossaries and style
 *    guides (names and term counts; the terms and guide text are at GET /work/tasks/{id}/brief);
 *  - media: a short-lived stream URL of the source file (written to the audit log like every
 *    download), or null when there is no playable file.
 */
export async function editorContext(
  user: AuthUser,
  task: OwnTask,
  fileId: string | null,
  context: AuditContext,
) {
  const request = task.service_requests;
  const [glossaries, styleGuides, media] = await Promise.all([
    repo.glossaries({
      organisationId: request.projects.organisation_id,
      languageId: request.source_language_id,
    }),
    repo.styleGuides({
      serviceId: request.service_id,
      organisationId: request.projects.organisation_id,
    }),
    mediaFor(user, fileId, context),
  ]);
  return {
    brief: {
      instructions: task.instructions,
      client_notes: request.client_notes,
      glossaries: glossaries.map((g) => ({
        id: g.id,
        name: g.name,
        scope: g.organisation_id ? 'organisation' : 'global',
        term_count: g.glossary_terms.length,
      })),
      style_guides: styleGuides.map((s) => ({ id: s.id, title: s.title, scope: s.scope })),
    },
    media,
  };
}

async function mediaFor(user: AuthUser, fileId: string | null, context: AuditContext) {
  if (!fileId) return null;
  try {
    const signed = await filesService.signedUrl(user, fileId, 'stream', context);
    return { file_id: fileId, url: signed.url, expires_at: signed.expires_at };
  } catch (err) {
    if (err instanceof AppError && UNPLAYABLE.has(err.code)) return null;
    throw err;
  }
}
