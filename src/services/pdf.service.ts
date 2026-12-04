import PDFDocument from 'pdfkit';

/*
 * Simple A4 documents (quotes, invoices, receipts), generated on request and never stored.
 * TODO: embed a Unicode font (e.g. Noto Sans). PDFKit's built-in Helvetica only covers
 * Latin-1, so letters such as "ŵ" in names would not print correctly.
 */

export interface PdfLine {
  description: string;
  quantity: string;
  unitPrice: string;
  lineTotal: string;
}

export interface PdfDocumentInput {
  businessName: string;
  /** e.g. "Quote", "Invoice", "Receipt". */
  title: string;
  reference: string;
  /** Label/value pairs under the title (date, project, status, valid until, ...). */
  details: readonly [string, string][];
  /** Who the document is for (lines of text). */
  billTo?: readonly string[];
  items?: readonly PdfLine[];
  currency: string;
  /** Label/value pairs at the bottom right; the last one is printed in bold. */
  totals: readonly [string, string][];
  notes?: string | null;
}

const LEFT = 50;
const RIGHT = 545;

function render(doc: PDFKit.PDFDocument, input: PdfDocumentInput): void {
  doc.font('Helvetica-Bold').fontSize(18).text(input.businessName, LEFT, 50);
  doc.font('Helvetica').fontSize(14).text(`${input.title} ${input.reference}`, LEFT, 78);
  doc.moveDown(1);

  doc.fontSize(10);
  for (const [label, value] of input.details) {
    doc.font('Helvetica-Bold').text(`${label}: `, { continued: true });
    doc.font('Helvetica').text(value);
  }

  if (input.billTo?.length) {
    doc.moveDown(0.8);
    doc.font('Helvetica-Bold').text('Bill to');
    doc.font('Helvetica');
    for (const line of input.billTo) doc.text(line);
  }

  if (input.items?.length) {
    doc.moveDown(1);
    const columns = { description: LEFT, quantity: 330, unitPrice: 395, lineTotal: 470 };
    let y = doc.y;
    doc.font('Helvetica-Bold');
    doc.text('Description', columns.description, y, { width: 270 });
    doc.text('Qty', columns.quantity, y, { width: 60, align: 'right' });
    doc.text('Unit price', columns.unitPrice, y, { width: 70, align: 'right' });
    doc.text(`Total (${input.currency})`, columns.lineTotal, y, { width: 75, align: 'right' });
    y = doc.y + 4;
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).stroke();
    doc.font('Helvetica');
    for (const item of input.items) {
      y += 6;
      if (y > 740) {
        doc.addPage();
        y = 50;
      }
      doc.text(item.description, columns.description, y, { width: 270 });
      const rowEnd = doc.y;
      doc.text(item.quantity, columns.quantity, y, { width: 60, align: 'right' });
      doc.text(item.unitPrice, columns.unitPrice, y, { width: 70, align: 'right' });
      doc.text(item.lineTotal, columns.lineTotal, y, { width: 75, align: 'right' });
      y = Math.max(rowEnd, doc.y);
    }
    doc
      .moveTo(LEFT, y + 4)
      .lineTo(RIGHT, y + 4)
      .stroke();
    doc.y = y + 10;
  }

  doc.moveDown(0.5);
  input.totals.forEach(([label, value], i) => {
    const last = i === input.totals.length - 1;
    const y = doc.y;
    doc.font(last ? 'Helvetica-Bold' : 'Helvetica');
    doc.text(label, 330, y, { width: 135, align: 'right' });
    doc.text(`${value} ${input.currency}`, 470, y, { width: 75, align: 'right' });
  });

  if (input.notes) {
    doc.moveDown(1.5);
    doc.font('Helvetica-Bold').text('Notes', LEFT);
    doc.font('Helvetica').text(input.notes, LEFT, undefined, { width: RIGHT - LEFT });
  }
}

/** Renders the document to a Buffer (application/pdf). */
export function renderPdf(input: PdfDocumentInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      info: { Title: `${input.title} ${input.reference}`, Author: input.businessName },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    render(doc, input);
    doc.end();
  });
}

/** "2026-12-04" from a Date (UTC date part). */
export const pdfDate = (date: Date | null | undefined): string =>
  date ? date.toISOString().slice(0, 10) : '-';
