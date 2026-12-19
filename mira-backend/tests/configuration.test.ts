import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { readOfficeArchive } from '../src/modules/configuration/office.js';
import { readWorkbook, validateWorkbook } from '../src/modules/configuration/workbook.js';
import { exportAnswers, readKnowledge } from '../src/modules/knowledge/document.js';
import { fixtureRows, makeKnowledge, makeWorkbook } from './fixtures/configuration.js';
import { parseConfigurationEnv, parseEnv } from '../src/config/env.js';

describe('Configuration CLI environment', () => {
  const database = { DATABASE_URL: 'postgresql://localhost:5432/mira', OPERATOR_API_KEY: 'test-operator-key-at-least-32-characters' };

  it('validates database settings independently of partial Google credentials', () => {
    const input = { ...database, GOOGLE_CLIENT_ID: 'partial' };
    expect(parseConfigurationEnv(input)).toMatchObject({ CONFIGURATION_ENVIRONMENT: 'live', DATABASE_SSL: true });
    expect(() => parseEnv(input)).toThrow(/Configure Google client credentials and encryption keyring together/);
    expect(parseConfigurationEnv({ DATABASE_URL: database.DATABASE_URL })).not.toHaveProperty('OPERATOR_API_KEY');
  });

  it('preserves connection validation for the operator CLI', () => {
    expect(() => parseConfigurationEnv({ DATABASE_URL: 'postgresql://localhost:6543/mira' })).toThrow(/session pooler/);
    expect(() => parseConfigurationEnv({ ...database, NODE_ENV: 'production', DATABASE_SSL: 'false' })).toThrow(/verified TLS/);
    expect(() => parseConfigurationEnv({ DATABASE_URL: 'invalid' })).toThrow(/DATABASE_URL/);
  });

  it('accepts only a canonical HTTPS origin for appointment verification links', () => {
    const origin = 'https://mira.example.test';
    expect(parseEnv({ ...database, APPOINTMENT_VERIFICATION_ORIGIN: origin }).APPOINTMENT_VERIFICATION_ORIGIN).toBe(origin);
    for (const invalid of ['http://mira.example.test', origin + '/', origin + '/verification', origin + '?redirect=1']) {
      expect(() => parseEnv({ ...database, APPOINTMENT_VERIFICATION_ORIGIN: invalid })).toThrow(/HTTPS origin/);
    }
  });
});

describe('Phase 1 Office document validation', () => {
  it.each(['painting', 'bicycle'] as const)('parses a %s workbook without evaluating its audit formulas', async industry => {
    const rows = fixtureRows(industry, 'first');
    const result = validateWorkbook(readWorkbook(await readOfficeArchive(makeWorkbook(rows))));
    expect(result.diagnostics).toEqual([]);
    expect(result.configuration?.rates[0]).toMatchObject({ low_rate: '1.23456789', high_rate: '2.50' });
    expect(result.configuration?.quoteInputs[0]?.approved_default).toBe('0');
    expect(result.configuration?.business.estimates_enabled).toBe(industry === 'painting');
  });

  it('reports formulas, ambiguous aliases, missing foreign keys, and overlapping date intervals with source rows', async () => {
    const rows = fixtureRows('painting', 'first');
    rows.Services!.push(['S002', 'Other', 'Description', 'paint walls', 'true', 'false', 'MISSING']);
    rows.Pricing![1]![8] = '=1+2';
    rows.Pricing!.push(['R002', 'S001', 'LABOUR', 'Labour', 'per_unit', 'quantity', 'sq_ft_wall', '1', '2', '2026-01-01']);
    rows.Pricing!.push(['R003', 'S001', 'LABOUR', 'Labour', 'per_unit', 'quantity', 'sq_ft_wall', '1', '2', '2026-02-01']);
    const { diagnostics } = validateWorkbook(readWorkbook(await readOfficeArchive(makeWorkbook(rows))));
    expect(diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'Pricing', row: 2, message: expect.stringMatching(/formulas/i) }),
      expect.objectContaining({ source: 'Services', row: 3, message: expect.stringMatching(/ambiguous/) }),
      expect.objectContaining({ source: 'Services', row: 3, message: 'Unknown appointment type.' }),
      expect.objectContaining({ source: 'Pricing', row: 4, message: expect.stringMatching(/overlap/) }),
    ]));
  });

  it.each(['../unsafe.xml', 'word/embeddings/oleObject.bin', 'word/vbaProject.bin'])('rejects unsafe archive entry %s', async name => {
    await expect(readOfficeArchive(Buffer.from(zipSync({ [name]: strToU8('unsafe') })))).rejects.toMatchObject({ code: 'INVALID_OFFICE_FILE' });
  });

  it('rejects external Office relationships and document type declarations', async () => {
    for (const relations of ['<Relationships><Relationship TargetMode="External" Target="https://example.test"/></Relationships>',
      '<!DOCTYPE Relationships [<!ENTITY external SYSTEM "file:///etc/passwd">]><Relationships/>']) {
      await expect(readOfficeArchive(Buffer.from(zipSync({ 'word/_rels/document.xml.rels': strToU8(relations) }))))
        .rejects.toMatchObject({ code: 'INVALID_OFFICE_FILE' });
    }
  });

  it('rejects files beyond the compressed size limit before opening the archive', async () => {
    await expect(readOfficeArchive(Buffer.alloc(5 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: 'INVALID_OFFICE_FILE' });
  });

  it('indexes only labeled answers and exports an answer-only Word document', async () => {
    const doc = await makeKnowledge('first-kb', 'Clear the work area.');
    const { entries, diagnostics } = readKnowledge(await readOfficeArchive(doc), 'first-kb', new Set(['S001']));
    expect(diagnostics).toEqual([]);
    expect(entries.map(({ questionId, externalServiceId }) => [questionId, externalServiceId]))
      .toEqual([['FAQ01', undefined], ['FAQ02', 'S001'], ['FAQ04', undefined]]);
    expect(entries[2]?.questionAliases).toEqual(['How can I pay?']);
    const exported = (await readOfficeArchive(await exportAnswers(entries))).get('word/document.xml')!.toString('utf8');
    expect(exported).toContain('Clear the work area.');
    for (const excluded of ['Template instruction', 'NOT PROVIDED', 'FAQ01', 'What preparation', 'invent a warranty', 'How can I pay?']) {
      expect(exported).not.toContain(excluded);
    }
  });

  it('reports knowledge version mismatch, duplicate IDs, and workbook-owned topics', async () => {
    const bytes = await makeKnowledge('first-kb', 'Clear the work area.', [
      'FAQ01 | Question: Duplicate?', 'FAQ05 | Question: When are you open?', 'Topic: hours', 'Answer: Always.',
    ]);
    const { diagnostics } = readKnowledge(await readOfficeArchive(bytes), 'wrong-version', new Set(['S001']));
    expect(diagnostics.map(issue => issue.message)).toEqual(expect.arrayContaining([
      expect.stringMatching(/duplicate/), expect.stringMatching(/structured workbook/), expect.stringMatching(/match the workbook/),
    ]));
  });

  it('rejects contradictory coverage after normalizing a shared service and location', async () => {
    const rows = fixtureRows('bicycle', 'coverage');
    rows['Service Areas']!.push(['A1', 'CA', 'BC', 'Example City', 'A1-A', 'true', 'S001'],
      ['A2', 'CA', 'british  columbia', 'example city', 'a1a', 'false', 'S001']);
    const { diagnostics } = validateWorkbook(readWorkbook(await readOfficeArchive(makeWorkbook(rows))));
    expect(diagnostics).toContainEqual(expect.objectContaining({ source: 'Service Areas', row: 3, message: expect.stringMatching(/contradicts/) }));
  });
});
