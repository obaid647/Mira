import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { environment: 'node', restoreMocks: true, testTimeout: 15000,
  setupFiles: ['before', 'after'].includes(process.env.MIRA_PROFILE_RETELL ?? '') ? ['./tests/retell.profile.ts'] : [],
} });
