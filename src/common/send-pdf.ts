import type { Response } from 'express';

/** Sends a generated PDF as a download. */
export function sendPdf(res: Response, pdf: { buffer: Buffer; fileName: string }): void {
  res
    .status(200)
    .type('application/pdf')
    .setHeader('Content-Disposition', `attachment; filename="${pdf.fileName.replace(/"/g, '')}"`)
    .send(pdf.buffer);
}
