import express from 'express';
import { PrismaClient } from '@prisma/client';
 
export const prisma = new PrismaClient();
export const app = express();
 
app.use(express.json());
 
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});
 
app.get('/health/ready', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'ready', database: 'connected' });
  } catch {
    res.status(503).json({ status: 'not_ready', database: 'unreachable' });
  }
});
