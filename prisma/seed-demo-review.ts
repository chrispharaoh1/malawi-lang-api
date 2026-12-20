/**
 * Quality review demo data for db:seed:demo (Prompt B5). Idempotent: each project is found by
 * its "[DEMO] Review: ..." title and the individual client; an existing one is left alone, so
 * ids and statuses stay the same on every run.
 *
 *   subtitles in review     subtitling order (Chichewa -> English) for the individual client;
 *                           the subtitle_timing task is submitted by the demo translator, with
 *                           10 cues (three over 25 characters per second, one overlap) and a
 *                           Chichewa transcript, so cues show their source text
 *   transcript in review    transcription order (English); the transcribe task is submitted by
 *                           the demo transcriber (6 segments, 2 speakers)
 *   subtitles returned      like the first, but returned by the demo moderator with a reason
 *                           and two line comments (a quality_reviews row, round 1)
 *   subtitles to import     Chichewa subtitles of the same clip (Prompt B8): the transcribe
 *                           task is approved (7 Chichewa segments, two long enough to split),
 *                           the subtitle_timing task is in progress with the demo translator
 *                           and no track yet, so the editor can try "Import transcript"
 *                           (GET /work/subtitle-tracks/{id}/transcript-import)
 *
 * Media: a generated speech-like clip (20 seconds, 8 kHz mono WAV, 320 KB: synthetic vowel
 * sounds in phrases that follow the cue times; not intelligible speech, no licence needed)
 * with its waveform peaks, so the review page plays and draws it without ffmpeg.
 * The transcript and cue texts are placeholders for the owner to replace.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { waveformFile, waveformKey, WAVEFORM_DECODE_RATE } from '../src/lib/media-waveform.js';
import { storage, storageKeys } from '../src/lib/storage.js';
import { derivedFields } from '../src/modules/work/subtitle-checks.js';
import { encodeReview, saveSubmissionSnapshot } from '../src/services/task-review.service.js';

type Db = PrismaClient;
type Result = { table: string; inserted: number | string };

const DEMO = '[DEMO]';
const DAY = 86_400_000;
const CLIP_MS = 20_000;

export interface ReviewDemoInput {
  clientId: string;
  officerId: string;
  moderatorId: string;
  translatorId: string;
  transcriberId: string;
  services: Map<string, string>;
  languages: Map<string, string>;
}

/* ------------------------------------------------------------------------- */
/* Content                                                                   */
/* ------------------------------------------------------------------------- */

/** English cues: 2, 6 and 9 read faster than 25 characters per second; 5 overlaps 4. */
const CUES: [number, number, string][] = [
  [500, 2600, 'Good morning and welcome.'],
  [2700, 4600, 'Today we talk about farming\nin the Central Region.'],
  [4700, 6400, 'Many farmers grow maize.'],
  [6500, 8200, 'The rains came late this year.'],
  [8100, 9800, 'Some fields dried out.'],
  [9900, 11000, 'We asked a farmer from Dedza\nwhat she planted instead.'],
  [11100, 13000, 'She planted sweet potatoes.'],
  [13100, 14900, 'They need less water.'],
  [15000, 16500, 'Prices at the market went up\nby almost half.'],
  [16600, 19000, 'Thank you for listening.'],
];

/** The Chichewa transcript the cues translate (placeholder text). */
const NY_SEGMENTS: [number, number, string][] = [
  [500, 2600, 'Mwadzuka bwanji, takulandirani.'],
  [2700, 4600, "Lero tikambirana za ulimi m'chigawo chapakati."],
  [4700, 8100, 'Alimi ambiri amalima chimanga. Mvula inabwera mochedwa chaka chino.'],
  [8200, 9800, 'Minda ina inauma.'],
  [9900, 13000, "Tinafunsa mlimi wa ku Dedza zomwe anabzala m'malo mwake. Anabzala mbatata."],
  [13100, 16500, 'Zimafuna madzi ochepa. Mitengo ya kumsika inakwera pafupifupi theka.'],
  [16600, 19000, 'Zikomo pomvetsera.'],
];

/** English interview transcript, two speakers (0 = interviewer, 1 = farmer). */
const EN_SEGMENTS: [number, number, number, string][] = [
  [500, 2600, 0, 'Good morning. Thank you for meeting us today.'],
  [2700, 6400, 1, 'Good morning. I am happy to talk about our farm.'],
  [6500, 9800, 0, 'How did the late rains change your planting this year?'],
  [9900, 13000, 1, 'We planted sweet potatoes, because they need less water than maize.'],
  [13100, 16500, 0, 'And what happened to prices at the market?'],
  [16600, 19000, 1, 'They went up by almost half.'],
];

/* ------------------------------------------------------------------------- */
/* Generated speech-like audio and its waveform                              */
/* ------------------------------------------------------------------------- */

/** Small deterministic PRNG (mulberry32), so every run makes the same clip. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Vowel formants (F1, F2 in Hz). */
const VOWELS: [number, number][] = [
  [730, 1090],
  [270, 2290],
  [300, 870],
  [530, 1840],
  [570, 840],
];

/**
 * 8 kHz mono 16-bit samples: syllables (vowel-like harmonic sounds with a pitch glide) inside
 * each phrase, silence between phrases.
 */
export function speechLikeSamples(phrases: readonly [number, number][], seed: number): Int16Array {
  const rate = WAVEFORM_DECODE_RATE;
  const out = new Int16Array(Math.round((CLIP_MS / 1000) * rate));
  const random = prng(seed);
  for (const [startMs, endMs] of phrases) {
    let t = startMs + 40;
    while (t < endMs - 120) {
      const length = Math.min(120 + random() * 120, endMs - t);
      const [f1, f2] = VOWELS[Math.floor(random() * VOWELS.length)];
      const f0 = 110 + random() * 70;
      const glide = (random() - 0.5) * 30;
      const loudness = 0.35 + random() * 0.3;
      const first = Math.round((t / 1000) * rate);
      const count = Math.round((length / 1000) * rate);
      for (let i = 0; i < count && first + i < out.length; i += 1) {
        const pos = i / count;
        const pitch = f0 + glide * pos;
        let value = 0;
        for (let k = 1; k * pitch < rate / 2; k += 1) {
          const f = k * pitch;
          const gain =
            Math.exp(-(((f - f1) / 120) ** 2)) + 0.6 * Math.exp(-(((f - f2) / 160) ** 2)) + 0.02;
          value += gain * Math.sin((2 * Math.PI * f * i) / rate);
        }
        const envelope = Math.sin(Math.PI * pos) ** 0.6;
        out[first + i] = Math.max(
          -32767,
          Math.min(32767, Math.round(value * envelope * loudness * 9000)),
        );
      }
      t += length + 30 + random() * 60;
    }
  }
  return out;
}

function wavOf(samples: Int16Array): Buffer {
  const rate = WAVEFORM_DECODE_RATE;
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** The same peaks the analyse-media job makes (80 samples per min/max pair, 8 bits). */
function peaksOf(samples: Int16Array) {
  const per = WAVEFORM_DECODE_RATE / 100;
  const data: number[] = [];
  for (let i = 0; i < samples.length; i += per) {
    let min = samples[i];
    let max = samples[i];
    for (let j = i; j < Math.min(i + per, samples.length); j += 1) {
      if (samples[j] < min) min = samples[j];
      if (samples[j] > max) max = samples[j];
    }
    data.push(Math.trunc(min / 256), Math.trunc(max / 256));
  }
  return waveformFile(data, samples.length);
}

/** Stores the clip and its peaks; the files row records the waveform as ready. */
async function speechClip(
  db: Db,
  projectId: string,
  uploadedBy: string,
  phrases: readonly [number, number][],
  seed: number,
) {
  const samples = speechLikeSamples(phrases, seed);
  const body = wavOf(samples);
  const peaks = peaksOf(samples);
  const id = randomUUID();
  const name = 'demo-interview.wav';
  const key = storageKeys.project(projectId, id, name);
  await storage().putObject(key, body, 'audio/wav');
  await storage().putObject(
    waveformKey(id),
    Buffer.from(JSON.stringify(peaks)),
    'application/json',
  );
  const data = {
    id,
    project_id: projectId,
    uploaded_by: uploadedBy,
    kind: 'source',
    original_name: name,
    storage_key: key,
    mime_type: 'audio/wav',
    size_bytes: BigInt(body.length),
    duration_seconds: CLIP_MS / 1000,
    checksum_sha256: createHash('sha256').update(body).digest('hex'),
    upload_status: 'complete',
    scan_status: 'clean',
    quality_flags: {
      waveform: {
        status: 'ready',
        length: peaks.length,
        duration_ms: peaks.duration_ms,
        samples_per_second: peaks.samples_per_second,
        generated_at: new Date().toISOString(),
      },
    },
  } satisfies Prisma.filesUncheckedCreateInput;
  return db.files.create({ data, select: { id: true } });
}

/* ------------------------------------------------------------------------- */
/* Orders                                                                    */
/* ------------------------------------------------------------------------- */

type Kind =
  'subtitles-submitted' | 'subtitles-returned' | 'transcript-submitted' | 'subtitles-import';

const TITLES: Record<Kind, string> = {
  'subtitles-submitted': `${DEMO} Review: subtitled interview (in review)`,
  'subtitles-returned': `${DEMO} Review: subtitled interview (changes requested)`,
  'transcript-submitted': `${DEMO} Review: interview transcript (in review)`,
  'subtitles-import': `${DEMO} Subtitles: import the transcript (in progress)`,
};

async function history(
  db: Db,
  taskId: string,
  steps: readonly [string | null, string, string, Date, string?][],
) {
  for (const [from, to, by, at, reason] of steps) {
    await db.status_history.create({
      data: {
        entity_type: 'task',
        entity_id: taskId,
        from_status: from,
        to_status: to,
        changed_by: by,
        reason: reason ?? null,
        changed_at: at,
      },
    });
  }
}

async function seedOrder(db: Db, kind: Kind, input: ReviewDemoInput): Promise<boolean> {
  const title = TITLES[kind];
  if (
    await db.projects.findFirst({
      where: { title, client_user_id: input.clientId },
      select: { id: true },
    })
  ) {
    return false;
  }
  const subtitles = kind !== 'transcript-submitted';
  // Chichewa subtitles of Chichewa speech: the transcript can be imported as cues.
  const importing = kind === 'subtitles-import';
  const service = subtitles ? 'subtitling' : 'transcription';
  const linguistId = subtitles ? input.translatorId : input.transcriberId;
  const now = Date.now();
  const at = (days: number, hours = 0) => new Date(now - days * DAY - hours * 3_600_000);

  const project = await db.projects.create({
    data: {
      client_user_id: input.clientId,
      title,
      status: 'in_progress',
      currency: 'MWK',
      total_amount: '6000.00',
      submitted_at: at(6),
      assigned_officer_id: input.officerId,
    } satisfies Prisma.projectsUncheckedCreateInput,
    select: { id: true },
  });
  const phrases = (subtitles ? CUES : EN_SEGMENTS).map(([s, e]) => [s, e] as [number, number]);
  const file = await speechClip(db, project.id, input.clientId, phrases, subtitles ? 7 : 11);
  const source = input.languages.get(subtitles ? 'ny' : 'en')!;
  const target = subtitles && !importing ? input.languages.get('en')! : null;
  const request = await db.service_requests.create({
    data: {
      project_id: project.id,
      service_id: input.services.get(service)!,
      file_id: file.id,
      source_language_id: source,
      target_language_id: target,
      status: 'in_progress',
      priority: kind === 'subtitles-submitted' ? 'high' : 'normal',
      quantity: '1.000',
      unit: subtitles ? 'video_minute' : 'audio_minute',
      unit_price: '6000.0000',
      line_total: '6000.00',
      currency: 'MWK',
      assigned_officer_id: input.officerId,
    } satisfies Prisma.service_requestsUncheckedCreateInput,
    select: { id: true },
  });

  // Pipeline: earlier steps approved, the reviewed step submitted (or returned), later queued.
  const steps = subtitles
    ? ['intake_check', 'transcribe', 'subtitle_timing', 'proofread', 'qa_review', 'deliver']
    : ['intake_check', 'transcribe', 'proofread', 'qa_review', 'deliver'];
  const reviewed = subtitles ? 'subtitle_timing' : 'transcribe';
  const reviewedIndex = steps.indexOf(reviewed);
  let reviewedId = '';
  for (const [i, type] of steps.entries()) {
    const staff = ['intake_check', 'qa_review', 'deliver'].includes(type);
    const done = i < reviewedIndex;
    const isReviewed = i === reviewedIndex;
    const status = done
      ? 'approved'
      : isReviewed
        ? kind === 'subtitles-returned'
          ? 'returned'
          : importing
            ? 'in_progress'
            : 'submitted'
        : 'queued';
    const assignee = staff
      ? done
        ? input.officerId
        : null
      : done || isReviewed
        ? linguistId
        : null;
    const task = await db.tasks.create({
      data: {
        service_request_id: request.id,
        task_type: type,
        sequence: i + 1,
        status,
        assignee_id: assignee,
        assigned_at: assignee ? at(5) : null,
        started_at: done || isReviewed ? at(4) : null,
        submitted_at: (isReviewed && !importing) || (done && !staff) ? at(1) : null,
        approved_at: done ? at(2) : null,
        due_at: new Date(now + 3 * DAY),
        pay_unit: staff ? null : subtitles ? 'video_minute' : 'audio_minute',
        pay_rate: staff ? null : '500.0000',
        pay_amount: staff ? null : '500.00',
        currency: 'MWK',
      } satisfies Prisma.tasksUncheckedCreateInput,
      select: { id: true },
    });
    if (isReviewed) reviewedId = task.id;
  }

  // The transcript (Chichewa for the subtitles: their source text; English for the transcript).
  const transcript = await db.transcripts.create({
    data: {
      service_request_id: request.id,
      file_id: file.id,
      language_id: source,
      style: 'clean',
      version: 1,
      status: 'draft',
      origin: 'human',
      created_by: linguistId,
    } satisfies Prisma.transcriptsUncheckedCreateInput,
    select: { id: true },
  });
  if (subtitles) {
    for (const [seq, [start, end, text]] of NY_SEGMENTS.entries()) {
      await db.transcript_segments.create({
        data: {
          transcript_id: transcript.id,
          seq: seq + 1,
          start_ms: start,
          end_ms: end,
          text,
          edited_by: linguistId,
        },
      });
    }
  } else {
    const speakers = [];
    for (const label of ['Interviewer', 'Farmer']) {
      speakers.push(
        await db.transcript_speakers.create({
          data: { transcript_id: transcript.id, label },
          select: { id: true },
        }),
      );
    }
    for (const [seq, [start, end, speaker, text]] of EN_SEGMENTS.entries()) {
      await db.transcript_segments.create({
        data: {
          transcript_id: transcript.id,
          speaker_id: speakers[speaker].id,
          seq: seq + 1,
          start_ms: start,
          end_ms: end,
          text,
          edited_by: linguistId,
        },
      });
    }
  }
  await db.transcripts.update({
    where: { id: transcript.id },
    data: {
      word_count: (subtitles ? NY_SEGMENTS : EN_SEGMENTS)
        .map((s) => s[s.length - 1] as string)
        .join(' ')
        .split(/\s+/).length,
    },
  });

  // The subtitle track (English) with derived fields, as the editor stores them.
  const cueIds: string[] = [];
  // (None for the import demo: the editor creates the track when it opens.)
  if (subtitles && !importing) {
    const track = await db.subtitle_tracks.create({
      data: {
        service_request_id: request.id,
        language_id: target!,
        track_type: 'subtitles',
        format: 'srt',
        version: 1,
        status: 'draft',
      } satisfies Prisma.subtitle_tracksUncheckedCreateInput,
      select: { id: true },
    });
    const plain = CUES.map(([start_ms, end_ms, text], i) => ({
      seq: i + 1,
      start_ms,
      end_ms,
      text,
    }));
    for (const [i, cue] of plain.entries()) {
      const derived = derivedFields(cue, plain[i - 1]);
      const row = await db.subtitle_cues.create({
        data: {
          track_id: track.id,
          seq: cue.seq,
          start_ms: cue.start_ms,
          end_ms: cue.end_ms,
          text: cue.text,
          char_count: derived.char_count,
          reading_speed_cps: derived.reading_speed_cps,
          warnings: derived.warnings,
        },
        select: { id: true },
      });
      cueIds.push(row.id);
    }
  }

  // History of the reviewed task: started, submitted (round 1), and returned for the third.
  const steps2: [string | null, string, string, Date, string?][] = [
    [null, 'queued', input.officerId, at(5)],
    ['queued', 'in_progress', linguistId, at(4)],
  ];
  if (importing) {
    await history(db, reviewedId, steps2);
    return true;
  }
  steps2.push(['in_progress', 'submitted', linguistId, at(1)]);
  const returnReason =
    'Please fix the reading speed and the overlap marked on the lines, then submit again.';
  if (kind === 'subtitles-returned') {
    steps2.push(['submitted', 'returned', input.moderatorId, at(0, 3), returnReason]);
  }
  await history(db, reviewedId, steps2);
  // What the reviewer compares the next round with.
  await saveSubmissionSnapshot({
    taskId: reviewedId,
    kind: subtitles ? 'subtitles' : 'transcript',
    requestId: request.id,
    fileId: file.id,
  });
  if (kind === 'subtitles-returned') {
    const lineComments = [
      {
        target_type: 'cue' as const,
        target_id: cueIds[1],
        text: 'Too fast to read (26 characters per second): split it into two cues.',
      },
      {
        target_type: 'cue' as const,
        target_id: cueIds[4],
        text: 'Starts before the previous cue ends: move the start to 8.3 s.',
      },
    ];
    await db.quality_reviews.create({
      data: {
        task_id: reviewedId,
        reviewer_id: input.moderatorId,
        decision: 'returned',
        comments: encodeReview({ round: 1, reason: returnReason, comments: lineComments }),
        round: 1,
        line_comments: lineComments,
        reviewed_at: at(0, 3),
      } satisfies Prisma.quality_reviewsUncheckedCreateInput,
    });
  }
  return true;
}

/** The review orders, and the transcript-import order, for the individual client. */
export async function seedReviewDemo(db: Db, input: ReviewDemoInput): Promise<Result> {
  let created = 0;
  for (const kind of [
    'subtitles-submitted',
    'transcript-submitted',
    'subtitles-returned',
    'subtitles-import',
  ] as const) {
    if (await seedOrder(db, kind, input)) created += 1;
  }
  return { table: 'projects (quality review demo)', inserted: created };
}
