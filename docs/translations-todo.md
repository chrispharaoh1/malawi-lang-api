# Missing Chichewa (ny) translations

These texts are shown to clients but have no Chichewa version yet. Their `ny` value is
`null`, so the API falls back to English for `Accept-Language: ny`. Please fill in the
**Chichewa** column. A developer then copies each translation into the place listed under
"Where".

## Status labels (project and service request)

Where: `src/modules/projects/status-display.ts` (`STATUS_LABELS`, `ENTITY_LABELS`).
Used in project lists, project detail, the timeline and the client dashboard.

| Key | English | Chichewa |
|---|---|---|
| draft | Draft | |
| submitted | Submitted | |
| under_review | Under review | |
| quote_sent | Quote sent | |
| awaiting_payment | Awaiting payment | |
| queued | Queued | |
| in_progress | In progress | |
| quality_review | Quality review | |
| delivered | Delivered | |
| revision_requested | Revision requested | |
| completed | Completed | |
| on_hold | On hold | |
| cancelled | Cancelled | |
| refunded | Refunded | |
| project (entity) | Project | |
| service_request (entity) | Service request | |

The timeline label combines them, for example "Project: Submitted".

## Service options (project wizard)

Where: `prisma/seed-demo.ts` (`SERVICE_OPTIONS_SCHEMAS`), which fills `services.options_schema`.
If the seed has already run, also update the `services.options_schema` rows (for example from
the admin pricing screens once they exist).

### Shared fields (transcription and subtitling)

| Field / choice | English | Chichewa |
|---|---|---|
| difficulty (label) | Audio quality | |
| difficulty: normal | Clear audio | |
| difficulty: difficult | Difficult (noise, accents, overlap) | |
| difficulty (help) | Difficult audio takes longer and costs more. | |
| speakers (label) | Number of speakers | |
| speakers (help) | Three or more speakers may cost extra. | |

### Transcription

| Field / choice | English | Chichewa |
|---|---|---|
| timestamps (label) | Timestamps | |
| timestamps: none | No timestamps | |
| timestamps: 30s | Every 30 seconds | |
| verbatim (label) | Verbatim (keep every um, ah and repetition) | |
| output_format (label) | Output format | |
| output_format: docx | Word (.docx) | |
| output_format: txt | Plain text (.txt) | |
| output_format: pdf | PDF | |

### Translation

| Field / choice | English | Chichewa |
|---|---|---|
| document_type (label) | Document type | |
| document_type: general | General | |
| document_type: legal | Legal | |
| document_type: medical | Medical or health | |
| document_type: technical | Technical | |
| document_type: marketing | Marketing | |
| document_type: academic | Academic | |
| keep_formatting (label) | Keep the original layout and formatting | |
| difficulty (label) | Text difficulty | |
| difficulty: normal | Standard text | |
| difficulty: difficult | Specialist or hard to read | |
| difficulty (help) | Specialist or hard-to-read text costs more. | |

### Subtitling

| Field / choice | English | Chichewa |
|---|---|---|
| subtitle_format (label) | Subtitle format | |
| subtitle_format: srt | SubRip (.srt) | |
| subtitle_format: vtt | WebVTT (.vtt) | |
| subtitle_format: burned_in | Burned into the video | |
| caption_type (label) | Captions | |
| caption_type: subtitles | Subtitles (speech only) | |
| caption_type: closed_captions | Closed captions (speech and sounds) | |
| caption_type (help) | The caption language is the target language you choose. | |

### Voice-over

| Field / choice | English | Chichewa |
|---|---|---|
| voice_gender (label) | Voice | |
| voice_gender: female | Female | |
| voice_gender: male | Male | |
| voice_gender: any | No preference | |
| tone (label) | Tone | |
| tone: conversational | Conversational | |
| tone: warm | Warm | |
| tone: energetic | Energetic | |
| tone: formal | Formal | |
| usage (label) | Where it will be used | |
| usage: broadcast | Radio or TV broadcast | |
| usage: other | Online, internal or other | |
| usage (help) | Broadcast use includes a licence fee. | |
