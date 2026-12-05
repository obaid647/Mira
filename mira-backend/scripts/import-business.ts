import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { parseConfigurationEnv } from '../src/config/env.js';
import { createDatabase } from '../src/config/database.js';
import { PostgresBookingLock } from '../src/modules/appointments/booking-lock.js';
import { ConfigurationService } from '../src/modules/configuration/configuration.service.js';
import { readOfficeFile } from '../src/modules/configuration/office.js';
import { exportAnswers } from '../src/modules/knowledge/document.js';
import { KnowledgeRepository } from '../src/modules/knowledge/knowledge.repository.js';
import { AppError } from '../src/utils/errors.js';

const commandNames = ['stage', 'preview', 'approve', 'publish', 'rollback', 'search-knowledge', 'export-knowledge', 'list-knowledge-gaps'] as const;
const options = {
  business: { type: 'string' }, workbook: { type: 'string' }, knowledge: { type: 'string' }, fixture: { type: 'boolean' },
  batch: { type: 'string' }, version: { type: 'string' }, approver: { type: 'string' }, evidence: { type: 'string' },
  hash: { type: 'string', multiple: true }, 'expected-active': { type: 'string' }, query: { type: 'string' },
  service: { type: 'string' }, output: { type: 'string' },
  limit: { type: 'string' },
} as const;
const required = (value: unknown, field: string, max = 500) => {
  const parsed = z.string().trim().min(1).max(max).safeParse(value);
  if (!parsed.success) throw new AppError('INVALID_ARGUMENT', 'Provide ' + field + '.', 400);
  return parsed.data;
};

try {
  const parsed = parseArgs({ options, allowPositionals: true });
  const command = z.enum(commandNames).safeParse(parsed.positionals[0]);
  if (!command.success || parsed.positionals.length !== 1) {
    throw new AppError('INVALID_ARGUMENT', 'Choose one command: ' + commandNames.join(', ') + '.', 400);
  }
  const args = parsed.values;
  const businessId = required(args.business, '--business', 128);
  const actor = required(process.env.CONFIGURATION_OPERATOR, 'CONFIGURATION_OPERATOR', 128);
  const env = parseConfigurationEnv(process.env);
  const db = createDatabase(env);
  db.lockPool.on('error', () => process.stderr.write('An idle configuration lock connection failed.\n'));
  try {
    const service = new ConfigurationService(db.prisma, new PostgresBookingLock(db.lockPool, env.BOOKING_LOCK_WAIT_MS), env.CONFIGURATION_ENVIRONMENT);
    let result: unknown;
    switch (command.data) {
      case 'stage': {
        const workbook = required(args.workbook, '--workbook', 4096);
        if (!/\.xlsx$/i.test(workbook) || (args.knowledge && !/\.docx$/i.test(args.knowledge))) {
          throw new AppError('INVALID_ARGUMENT', 'Use .xlsx for the workbook and .docx for knowledge.', 400);
        }
        const [workbookBytes, knowledgeBytes] = await Promise.all([
          readOfficeFile(workbook), args.knowledge ? readOfficeFile(args.knowledge) : undefined,
        ]);
        const batch = await service.stage(businessId, actor, workbookBytes, knowledgeBytes, args.fixture);
        result = batch;
        if (!batch.version) process.exitCode = 2;
        break;
      }
      case 'preview':
        result = await service.preview(businessId, required(args.batch, '--batch'));
        break;
      case 'approve': {
        const hashes = z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(2).safeParse(args.hash);
        if (!hashes.success) throw new AppError('INVALID_ARGUMENT', 'Supply one --hash for each source.', 400);
        result = await service.approve(businessId, required(args.version, '--version'), actor,
          required(args.approver, '--approver'), required(args.evidence, '--evidence'), hashes.data);
        break;
      }
      case 'publish':
      case 'rollback': {
        const expected = required(args['expected-active'], '--expected-active (use none before first publication)');
        result = await service.activate(businessId, required(args.version, '--version'), expected === 'none' ? null : expected,
          actor, command.data === 'publish' ? 'PUBLISH' : 'ROLLBACK');
        break;
      }
      case 'search-knowledge':
        result = await service.search(businessId, required(args.query, '--query'), args.service);
        break;
      case 'list-knowledge-gaps': {
        const limit = z.coerce.number().int().min(1).max(200).safeParse(args.limit ?? '50');
        if (!limit.success) throw new AppError('INVALID_ARGUMENT', 'Provide a limit between 1 and 200.', 400);
        if (!await db.prisma.business.findUnique({ where: { id: businessId }, select: { id: true } })) {
          throw new AppError('BUSINESS_NOT_FOUND', 'Business not found.', 404);
        }
        result = { gaps: await new KnowledgeRepository(db.prisma).listGaps(businessId, limit.data) };
        break;
      }
      case 'export-knowledge': {
        const output = required(args.output, '--output', 4096);
        if (!/\.docx$/i.test(output)) throw new AppError('INVALID_ARGUMENT', 'Use a .docx output path.', 400);
        const version = await service.activeKnowledge(businessId);
        if (!version.entries.length) throw new AppError('KNOWLEDGE_EMPTY', 'This version has no approved answers.', 409);
        await writeFile(output, await exportAnswers(version.entries), { flag: 'wx', mode: 0o600 });
        result = { versionId: version.id, entries: version.entries.length };
        break;
      }
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally { await db.close(); }
} catch (error) {
  let message = 'Configuration command failed. Check its arguments, file paths, and database access.';
  if (error instanceof AppError) message = error.code + ' ' + error.message;
  if (error instanceof z.ZodError) {
    const fields = [...new Set(error.issues.map(issue => issue.path.join('.')))];
    message = 'INVALID_CONFIGURATION_ENVIRONMENT Check these settings: ' + fields.join(', ') + '.';
  }
  process.stderr.write(message + '\n');
  process.exitCode = 1;
}
