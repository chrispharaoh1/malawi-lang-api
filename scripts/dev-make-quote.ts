/**
 * DEVELOPMENT ONLY: npm run dev:make-quote -- <projectId>
 *
 * Makes a "sent" quote from the project's service requests (line totals copied, the default
 * tax rate applied if one exists, valid for 14 days) and moves the project and its requests
 * to quote_sent through the status machine. Stands in for the admin quote screens, which
 * come in a later step. Refuses to run when NODE_ENV=production.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { makeQuote } from './lib/make-quote.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to run: dev:make-quote is a development helper, not for production.');
  process.exit(1);
}

const projectId = process.argv[2];
if (!projectId || !/^[0-9a-f-]{36}$/i.test(projectId)) {
  console.error('Usage: npm run dev:make-quote -- <projectId>');
  process.exit(1);
}

const prisma = new PrismaClient();
try {
  const quote = await makeQuote(prisma, projectId);
  console.log(
    JSON.stringify(
      {
        quote_id: quote.id,
        reference: quote.reference,
        version: quote.version,
        subtotal: quote.subtotal,
        tax_rate_percent: quote.taxRatePercent,
        tax_total: quote.taxTotal,
        total: `${quote.total} ${quote.currency}`,
        valid_until: quote.validUntil,
      },
      null,
      2,
    ),
  );
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
