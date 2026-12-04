import { analyseFile } from '../../services/file-processing.service.js';

/**
 * analyse-media: checksum and (with ffprobe) duration, sample rate and channels of a stored
 * file. Queued after every upload completes. TODO: virus scan; waveform and preview
 * (linguist-editor step). See src/services/file-processing.service.ts.
 */
export function analyseMedia(data: { fileId: string }) {
  return analyseFile(data.fileId);
}
