import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/config/database.js';
import { demoBusiness, demoServices } from './demo-data.js';
import type { Prisma } from '../src/generated/prisma/client.js';
// Seeding stores a calendar ID but does not authenticate with Google; permit OAuth bootstrap.
const env = parseEnv(process.env), db = createDatabase(env);
try {
  if (env.CONFIGURATION_ENVIRONMENT !== 'sandbox') {
    throw new Error('Demo seeding requires CONFIGURATION_ENVIRONMENT=sandbox.');
  }
  const b = demoBusiness();
  await db.prisma.$transaction(async tx => {
    const data = { ...b, operatingHours: b.operatingHours as unknown as Prisma.InputJsonObject };
    const business = await tx.business.upsert({ where: { id: b.id }, create: { ...data, googleConnection: { create: { scopes: [] } } }, update: {} });
    if (!business.isSampleData || business.activeConfigurationId) return;
    for (const s of demoServices(b.id)) await tx.service.upsert({ where: { id: s.id }, create: s, update: {} });
  });
  console.log('Demo provisioning is ready. Publish sample data through the private business import CLI before testing Retell.');
} catch { console.error('Demo seeding failed. Check sandbox configuration, database access, and migrations.'); process.exitCode = 1; }
finally { await db.close(); }
