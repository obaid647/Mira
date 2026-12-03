import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/config/database.js';
import { demoBusiness, demoServices } from './demo-data.js';
import type { Prisma } from '../src/generated/prisma/client.js';
// Seeding stores a calendar ID but does not authenticate with Google; permit OAuth bootstrap.
const env = parseEnv(process.env), db = createDatabase(env);
try {
  const b = demoBusiness();
  await db.prisma.$transaction(async tx => {
    const data = { ...b, operatingHours: b.operatingHours as unknown as Prisma.InputJsonObject };
    await tx.business.upsert({ where: { id: b.id }, create: { ...data, googleConnection: { create: { scopes: [] } } }, update: {} });
    for (const s of demoServices(b.id)) await tx.service.upsert({ where: { id: s.id }, create: s, update: {} });
  });
  console.log('Created missing SAMPLE DATA records. Configure routing and OAuth through the operator API; existing settings are preserved.');
} catch { console.error('Seeding failed. Check the database connection, migrations, and environment configuration.'); process.exitCode = 1; }
finally { await db.close(); }
