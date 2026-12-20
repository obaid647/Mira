import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { expect } from 'vitest';

// Exercise the committed SQL against populated Phase 3 tables on a separate disposable schema.
export async function verifyAppointmentUpgrade(pool: Pool, source: string, tenantIds: string[], appointmentId: string, estimateId: string) {
  if (!/^mira_test_[a-f0-9]+$/.test(source)) throw Error('Use the disposable integration schema');
  const target = 'upgrade_' + randomUUID().replaceAll('-', ''), client = await pool.connect();
  const migration = '202612080001_appointments';
  const sql = (name: string) => readFile('prisma/migrations/' + name + '/migration.sql', 'utf8');
  try {
    await client.query('CREATE SCHEMA ' + target);
    await client.query('SET search_path TO ' + target);
    const earlier = (await readdir('prisma/migrations')).filter(name => /^\d+_/.test(name) && name < migration).sort();
    for (const name of earlier) await client.query(await sql(name));
    // json_populate_record converts the source enums to the separate schema's enum types
    // and projects only columns present before this upgrade.
    const tables = ['Business', 'Service', 'ImportBatch', 'ConfigurationVersion', 'ServiceProfile', 'Customer', 'BookingAttempt',
      'Appointment', 'CallLog', 'PricingContext', 'PricingContextService', 'Estimate', 'EstimateLine'];
    for (const table of tables) {
      const row = table === 'Business' ? "to_jsonb(s) || '{\"activeConfigurationId\":null}'::jsonb" : 'to_jsonb(s)';
      const key = table === 'Business' ? 'id' : '"businessId"';
      await client.query('INSERT INTO "' + table + '" SELECT (jsonb_populate_record(NULL::"' + table + '",' + row + ')).* FROM ' + source + '."' + table + '" s WHERE ' + key + '=ANY($1)', [tenantIds]);
    }
    const before = (await client.query('SELECT to_jsonb(e) AS v FROM "Estimate" e WHERE id=$1', [estimateId])).rows;
    expect(before).toHaveLength(1);
    const lines = async () => (await client.query('SELECT to_jsonb(l) FROM "EstimateLine" l WHERE "estimateId"=$1 ORDER BY "rateId"', [estimateId])).rows;
    const beforeLines = await lines();
    expect(beforeLines.length).toBeGreaterThan(0);
    await client.query(await sql(migration));
    expect((await client.query('SELECT to_jsonb(e) AS v FROM "Estimate" e WHERE id=$1', [estimateId])).rows).toEqual(before);
    expect(await lines()).toEqual(beforeLines);
    expect((await client.query('SELECT a.status,a.revision,a."typeId", a."reservedStart"=b."reservedStart" AS reserved FROM "Appointment" a JOIN "BookingAttempt" b USING ("businessId","bookingRequestId") WHERE a.id=$1', [appointmentId])).rows)
      .toEqual([{ status: 'CONFIRMED', revision: 1, typeId: null, reserved: true }]);
    expect((await client.query('SELECT * FROM "AppointmentServiceItem" WHERE "appointmentId"=$1', [appointmentId])).rowCount).toBe(1);
    await client.query(`INSERT INTO "SmsNotification"(id,"appointmentId","businessId","eventKey",recipient,body,state,"twilioSid")
      SELECT id || ':accepted',id,"businessId",'booking-confirmation','+15195550123','fixture','ACCEPTED'::"SmsState",'SM-old'
        FROM "Appointment" WHERE id=$1
      UNION ALL
      SELECT id || ':pending',id,"businessId",'appointment-reminder','+15195550123','fixture','PENDING'::"SmsState",NULL
        FROM "Appointment" WHERE id=$1`, [appointmentId]);
    await client.query(await sql('202612140001_phase5_communications'));
    expect((await client.query('SELECT state,"twilioSid" FROM "SmsNotification" ORDER BY id')).rows).toEqual([
      { state: 'ACCEPTED', twilioSid: 'SM-old' }, { state: 'INVALIDATED', twilioSid: null },
    ]);
    await client.query(
      'INSERT INTO "SmsNotification"(id,"appointmentId","businessId","eventKey",recipient,body,state,"dispatchStartedAt") '
      + 'SELECT id || $2,id,"businessId",$3,\'+15195550123\',\'fixture\',$4::"SmsState",$5::timestamptz FROM "Appointment" WHERE id=$1',
      [appointmentId, ':scheduled', 'scheduled-update', 'SCHEDULED', null],
    );
    await client.query(
      'INSERT INTO "SmsNotification"(id,"appointmentId","businessId","eventKey",recipient,body,state,"dispatchStartedAt") '
      + 'SELECT id || $2,id,"businessId",$3,\'+15195550123\',\'fixture\',$4::"SmsState",$5::timestamptz FROM "Appointment" WHERE id=$1',
      [appointmentId, ':claimed', 'submitted-update', 'CLAIMED', new Date('2026-12-19T12:00:00Z')],
    );
    await client.query(await sql('202612190001_direct_retell'));
    expect((await client.query('SELECT state,"errorCode","eventKey" FROM "SmsNotification" ORDER BY id')).rows).toEqual([
      { state: 'ACCEPTED', errorCode: null, eventKey: 'booking-confirmation' },
      { state: 'UNKNOWN', errorCode: 'SUBMISSION_OUTCOME_UNKNOWN', eventKey: 'submitted-update' },
      { state: 'INVALIDATED', errorCode: 'CONSENT_EVIDENCE_MISSING', eventKey: 'appointment-reminder' },
      { state: 'SUPPRESSED', errorCode: 'OPTIONAL_SMS_RETIRED', eventKey: 'scheduled-update' },
    ]);
    expect((await client.query('SELECT to_jsonb(e) AS v FROM "Estimate" e WHERE id=$1', [estimateId])).rows).toEqual(before);
    expect((await client.query('SELECT relrowsecurity FROM pg_class WHERE oid=\'"SmsConsent"\'::regclass')).rows).toEqual([{ relrowsecurity: true }]);
    const insertAction = (id: string, evidence: string | null) => client.query(`
      INSERT INTO "AppointmentAction" (id, "businessId", "callLogId", "versionId", "publicationRevision",
        "requestId", kind, state, fingerprint, payload, evidence, "expiresAt")
      SELECT $2, "businessId", "callLogId", "versionId", "publicationRevision", $2,
        'CREATE_APPOINTMENT', 'UNCERTAIN', 'fixture-fingerprint', '{}', $3, now()
      FROM "Estimate" WHERE id = $1`, [estimateId, id, evidence]);
    await insertAction('existing-write', 'historical-evidence');
    await client.query(await sql('202612200001_direct_write_consent'));
    await insertAction('direct-write', null);
    expect((await client.query('SELECT id, state, evidence FROM "AppointmentAction" ORDER BY id')).rows).toEqual([
      { id: 'direct-write', state: 'UNCERTAIN', evidence: null },
      { id: 'existing-write', state: 'UNCERTAIN', evidence: 'historical-evidence' },
    ]);
  } finally {
    try {
      await client.query('ROLLBACK');
      await client.query('RESET search_path');
      await client.query('DROP SCHEMA IF EXISTS ' + target + ' CASCADE');
    }
    finally { client.release(); }
  }
}

