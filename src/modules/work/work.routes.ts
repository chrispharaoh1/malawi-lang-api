import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { requireLinguist } from './require-linguist.js';
import { subtitlesController as st } from './subtitles.controller.js';
import {
  bulkCuesBody,
  checkTrackBody,
  cueParams,
  insertCueBody,
  patchCueBody,
  subtitleExportQuery,
  trackIdParams,
} from './subtitles.schema.js';
import { transcriptsController as t } from './transcripts.controller.js';
import {
  bulkSaveBody,
  createSpeakerBody,
  exportQuery,
  insertSegmentBody,
  patchSegmentBody,
  patchSpeakerBody,
  segmentParams,
  speakerParams,
  transcriptIdParams,
} from './transcripts.schema.js';
import { workController as c } from './work.controller.js';
import { emptyBody, listWorkTasksQuery, patchProfileBody, taskIdParams } from './work.schema.js';

/**
 * API_Endpoints.md "Linguist Workspace": Tasks, profile and earnings, Transcript editor and
 * Subtitle editor
 * (Phase 1). Mounted at /work. Only tasks assigned to the signed-in linguist are visible;
 * others answer 404.
 *
 * TODO(phase-2): POST /tasks/{id}/accept, /decline and /time, GET /calendar,
 * PUT /availability, GET /performance, earnings, payouts and payout accounts,
 * POST /transcripts/{id}/segments/{segmentId}/split, /segments/merge and /find-replace.
 * TODO(phase-3): POST /transcripts/{id}/ai-draft.
 * TODO(phase-2): POST /subtitle-tracks/{id}/auto-segment and /import.
 */
export const workRouter = Router();
workRouter.use(authenticate, requireLinguist);

/* Tasks and profile ------------------------------------------------------ */

workRouter.get('/dashboard', c.dashboard);
workRouter.get('/tasks', validate({ query: listWorkTasksQuery }), c.list);
workRouter.get('/tasks/:taskId', validate({ params: taskIdParams }), c.get);
workRouter.post(
  '/tasks/:taskId/start',
  validate({ params: taskIdParams, body: emptyBody }),
  c.start,
);
workRouter.post(
  '/tasks/:taskId/submit',
  validate({ params: taskIdParams, body: emptyBody }),
  c.submit,
);
workRouter.get('/tasks/:taskId/files', validate({ params: taskIdParams }), c.files);
workRouter.get('/tasks/:taskId/brief', validate({ params: taskIdParams }), c.brief);
workRouter.get('/profile', c.profile);
workRouter.patch('/profile', validate({ body: patchProfileBody }), c.updateProfile);

/* Transcript editor -------------------------------------------------------- */

workRouter.get('/tasks/:taskId/transcript', validate({ params: taskIdParams }), t.open);
workRouter.put(
  '/transcripts/:transcriptId/segments',
  validate({ params: transcriptIdParams, body: bulkSaveBody }),
  t.bulkSave,
);
workRouter.post(
  '/transcripts/:transcriptId/segments',
  validate({ params: transcriptIdParams, body: insertSegmentBody }),
  t.insertSegment,
);
workRouter.patch(
  '/transcripts/:transcriptId/segments/:segmentId',
  validate({ params: segmentParams, body: patchSegmentBody }),
  t.updateSegment,
);
workRouter.delete(
  '/transcripts/:transcriptId/segments/:segmentId',
  validate({ params: segmentParams }),
  t.deleteSegment,
);
workRouter.get(
  '/transcripts/:transcriptId/speakers',
  validate({ params: transcriptIdParams }),
  t.listSpeakers,
);
workRouter.post(
  '/transcripts/:transcriptId/speakers',
  validate({ params: transcriptIdParams, body: createSpeakerBody }),
  t.createSpeaker,
);
workRouter.patch(
  '/transcripts/:transcriptId/speakers/:speakerId',
  validate({ params: speakerParams, body: patchSpeakerBody }),
  t.updateSpeaker,
);
workRouter.get(
  '/transcripts/:transcriptId/waveform',
  validate({ params: transcriptIdParams }),
  t.waveform,
);
workRouter.get(
  '/transcripts/:transcriptId/export',
  validate({ params: transcriptIdParams, query: exportQuery }),
  t.export,
);

/* Subtitle editor ---------------------------------------------------------- */

workRouter.get('/tasks/:taskId/subtitles', validate({ params: taskIdParams }), st.open);
workRouter.put(
  '/subtitle-tracks/:trackId/cues',
  validate({ params: trackIdParams, body: bulkCuesBody }),
  st.bulkSave,
);
workRouter.post(
  '/subtitle-tracks/:trackId/cues',
  validate({ params: trackIdParams, body: insertCueBody }),
  st.insertCue,
);
workRouter.patch(
  '/subtitle-tracks/:trackId/cues/:cueId',
  validate({ params: cueParams, body: patchCueBody }),
  st.updateCue,
);
workRouter.delete(
  '/subtitle-tracks/:trackId/cues/:cueId',
  validate({ params: cueParams }),
  st.deleteCue,
);
workRouter.post(
  '/subtitle-tracks/:trackId/check',
  validate({ params: trackIdParams, body: checkTrackBody }),
  st.check,
);
workRouter.get(
  '/subtitle-tracks/:trackId/transcript-import',
  validate({ params: trackIdParams }),
  st.transcriptImport,
);
workRouter.get(
  '/subtitle-tracks/:trackId/export',
  validate({ params: trackIdParams, query: subtitleExportQuery }),
  st.export,
);
