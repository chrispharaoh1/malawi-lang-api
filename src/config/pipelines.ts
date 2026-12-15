import { z } from 'zod';

/*
 * Task pipelines: the tasks POST /admin/requests/{id}/generate-tasks creates for a service.
 * There is no pipeline table; these defaults apply per service code and can be replaced by
 * the setting "tasks.pipeline.<service_code>" (a JSON array of steps, validated below; an
 * invalid setting falls back to the default).
 */

/** CHECK ck_tasks_task_type (docs/schema.sql). */
export const TASK_TYPES = [
  'intake_check',
  'transcribe',
  'translate',
  'proofread',
  'subtitle_timing',
  'script_check',
  'record',
  'edit_audio',
  'qa_review',
  'deliver',
] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/**
 * Names of the task types shown to people (blocked_by titles, unblock hints). ny null: no
 * Chichewa yet, English is used (docs/translations-todo.md).
 */
export const TASK_TYPE_LABELS: Record<TaskType, { en: string; ny: string | null }> = {
  intake_check: { en: 'Intake check', ny: null },
  transcribe: { en: 'Transcription', ny: null },
  translate: { en: 'Translation', ny: null },
  proofread: { en: 'Proofreading', ny: null },
  subtitle_timing: { en: 'Subtitle timing', ny: null },
  script_check: { en: 'Script check', ny: null },
  record: { en: 'Recording', ny: null },
  edit_audio: { en: 'Audio editing', ny: null },
  qa_review: { en: 'Quality review', ny: null },
  deliver: { en: 'Delivery', ny: null },
};

/** Task types done by staff; every other type is done by a linguist. */
export const STAFF_TASK_TYPES: ReadonlySet<TaskType> = new Set([
  'intake_check',
  'qa_review',
  'deliver',
]);
export const isStaffTaskType = (type: string) => STAFF_TASK_TYPES.has(type as TaskType);

/**
 * Which language of the request a linguist must hold a skill in for a task type:
 * source  the language of the original (transcribing, proofreading a transcript, recording);
 * target  the language translated into;
 * either  source or target.
 */
export const TASK_LANGUAGE_SIDE: Record<TaskType, 'source' | 'target' | 'either'> = {
  intake_check: 'either',
  transcribe: 'source',
  translate: 'target',
  proofread: 'source',
  subtitle_timing: 'source',
  script_check: 'source',
  record: 'source',
  edit_audio: 'either',
  qa_review: 'either',
  deliver: 'either',
};

export const pipelineStepSchema = z
  .object({
    task_type: z.enum(TASK_TYPES),
    instructions: z.string().trim().max(5000).nullable().optional(),
  })
  .strict();

/** A pipeline: steps in order (sequence 1, 2, ...); each task type at most once. */
export const pipelineSchema = z
  .array(pipelineStepSchema)
  .min(1)
  .max(20)
  .refine((steps) => new Set(steps.map((s) => s.task_type)).size === steps.length, {
    message: 'Each task type may appear only once',
  });

export interface PipelineStep {
  sequence: number;
  task_type: TaskType;
  instructions: string | null;
  staff_only: boolean;
}

const step = (task_type: TaskType, instructions: string) => ({ task_type, instructions });

const INTAKE = step(
  'intake_check',
  'Check the file plays, the languages and options are right, and the work can start.',
);
const QA = step('qa_review', 'Review the finished work against the order and the style guide.');
const DELIVER = step('deliver', 'Deliver the approved work to the client.');

export const DEFAULT_PIPELINES: Record<string, z.infer<typeof pipelineSchema>> = {
  transcription: [
    INTAKE,
    step('transcribe', 'Transcribe the audio following the requested options and style guide.'),
    step('proofread', 'Proofread the transcript against the audio.'),
    QA,
    DELIVER,
  ],
  translation: [
    INTAKE,
    step('translate', 'Translate the document following the glossary and style guide.'),
    step('proofread', 'Proofread the translation against the source.'),
    QA,
    DELIVER,
  ],
  subtitling: [
    INTAKE,
    step('transcribe', 'Transcribe the dialogue.'),
    step('subtitle_timing', 'Time the subtitles to the video.'),
    step('proofread', 'Proofread the timed subtitles.'),
    QA,
    DELIVER,
  ],
  voice_over: [
    INTAKE,
    step('script_check', 'Check the script for pronunciation and timing before recording.'),
    step('record', 'Record the script.'),
    step('edit_audio', 'Edit and master the recording.'),
    QA,
    DELIVER,
  ],
};

/** Numbered steps with the staff-only flag. */
export function toPipeline(steps: z.infer<typeof pipelineSchema>): PipelineStep[] {
  return steps.map((s, i) => ({
    sequence: i + 1,
    task_type: s.task_type,
    instructions: s.instructions ?? null,
    staff_only: isStaffTaskType(s.task_type),
  }));
}
