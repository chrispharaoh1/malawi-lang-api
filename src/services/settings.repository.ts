import { prisma } from '../lib/prisma.js';

export const settingsRepository = {
  /** The jsonb value of a settings row, or undefined when the key does not exist. */
  async findValue(key: string): Promise<unknown> {
    const row = await prisma.settings.findUnique({
      where: { setting_key: key },
      select: { value: true },
    });
    return row ? row.value : undefined;
  },
};
