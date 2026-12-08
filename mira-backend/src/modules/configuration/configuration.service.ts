import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type ImportClassification } from '../../generated/prisma/client.js';
import type { BookingLock } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { readKnowledge } from '../knowledge/document.js';
import { readOfficeArchive } from './office.js';
import { readWorkbook, validateWorkbook, type ImportedConfiguration } from './workbook.js';
import { serviceProfile, type ProfileDetails } from './configuration.policy.js';

const suppliedFixtures = new Set([
  '8d2c248d9d4eb72c4f5e1cfacee21d8c0f75a0d3b08f30469b03d6264cb47999',
  '6eb0522700bacc829704f89629278f776f3b6d6ec9bab748236f3840e187cdd1',
]);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const json = (value: object) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const notFound = () => new AppError('CONFIGURATION_NOT_FOUND', 'Configuration or import was not found for this business.', 404);
const conflict = (code: string, message: string) => new AppError(code, message, 409);
const sourceSummary = { kind: true, sha256: true } satisfies Prisma.ImportSourceSelect;
const versionSummary = { id: true, label: true, knowledgeLabel: true, approvedAt: true } satisfies Prisma.ConfigurationVersionSelect;

export class ConfigurationService {
  constructor(private db: PrismaClient, private lock: BookingLock, private environment: 'live' | 'sandbox') {}

  async stage(businessId: string, actor: string, workbookBytes: Buffer, knowledgeBytes?: Buffer, fixture = false) {
    const business = await this.db.business.findUnique({ where: { id: businessId }, select: { isSampleData: true } });
    if (!business) throw notFound();
    const files = [
      { kind: 'WORKBOOK' as const, bytes: workbookBytes, sha256: sha256(workbookBytes) },
      ...(knowledgeBytes ? [{ kind: 'KNOWLEDGE' as const, bytes: knowledgeBytes, sha256: sha256(knowledgeBytes) }] : []),
    ];
    const fingerprint = sha256(Buffer.from(files.map(file => file.sha256).join(':')));
    const key = { businessId_fingerprint: { businessId, fingerprint } };
    const alreadyStaged = await this.db.importBatch.findUnique({ where: key, select: { id: true } });
    if (alreadyStaged) return this.preview(businessId, alreadyStaged.id);
    const workbook = readWorkbook(await readOfficeArchive(workbookBytes));
    const { configuration, services, diagnostics } = validateWorkbook(workbook);
    const classification: ImportClassification = fixture || business.isSampleData || workbook.fixtureMarker
      || files.some(file => suppliedFixtures.has(file.sha256)) ? 'FIXTURE' : 'CLIENT';
    const knowledge = knowledgeBytes && readKnowledge(await readOfficeArchive(knowledgeBytes), configuration?.business.knowledge_version,
      new Set(services.map(service => service.service_id)));
    if (knowledge) diagnostics.push(...knowledge.diagnostics);
    else if (configuration?.business.knowledge_version) diagnostics.push({ source: 'Knowledge DOCX', message: 'Workbook declares a knowledge version but no DOCX was supplied.' });

    const batchId = await this.lock.withBusinessLock(businessId, async assertHeld => this.db.$transaction(async tx => {
      const existing = await tx.importBatch.findUnique({ where: key, select: { id: true } });
      if (existing) return existing.id;
      const knownVersion = configuration && await tx.configurationVersion.findUnique({
        where: { businessId_label: { businessId, label: configuration.business.configuration_version } }, select: { id: true },
      });
      if (knownVersion) diagnostics.push({ source: 'Business Info', field: 'configuration_version', message: 'This version label already belongs to different files.' });
      const batch = await tx.importBatch.create({ data: {
        businessId, actor, classification, fingerprint, diagnostics: json(diagnostics),
        sources: { createMany: { data: files.map(file => ({ ...file, bytes: new Uint8Array(file.bytes) })) } },
      }, select: { id: true } });
      if (configuration && !diagnostics.length) {
        const version = await tx.configurationVersion.create({ data: {
          businessId, batchId: batch.id, label: configuration.business.configuration_version,
          knowledgeLabel: configuration.business.knowledge_version, configuration: json(configuration),
        }, select: { id: true } });
        const serviceIds = new Map<string, string>();
        for (const row of services) {
          const { sourceRow, ...details } = row;
          const anchor = await tx.service.upsert({
            where: { businessId_externalId: { businessId, externalId: row.service_id } },
            create: { id: randomUUID(), businessId, externalId: row.service_id, name: row.service_id, description: '', aliases: [], active: false },
            update: {}, select: { id: true },
          });
          serviceIds.set(row.service_id, anchor.id);
          await tx.serviceProfile.create({ data: { versionId: version.id, businessId, serviceId: anchor.id, sourceRow, details: json(serviceProfile(configuration, details)) } });
        }
        if (knowledge?.entries.length) {
          await tx.knowledgeEntry.createMany({ data: knowledge.entries.map(({ externalServiceId, ...entry }) => ({
            ...entry, businessId, versionId: version.id, serviceId: externalServiceId ? serviceIds.get(externalServiceId)! : null,
          })) });
        }
      }
      assertHeld();
      return batch.id;
    }, { timeout: 30_000 }));
    return this.preview(businessId, batchId);
  }

  async preview(businessId: string, batchId: string) {
    const batch = await this.db.importBatch.findUnique({
      where: { id_businessId: { id: batchId, businessId } },
      include: {
        sources: { select: sourceSummary, orderBy: { kind: 'asc' } },
        versions: { include: { profiles: { select: { sourceRow: true, details: true }, orderBy: { sourceRow: 'asc' } },
          entries: { select: { questionId: true, question: true, questionAliases: true, answer: true, paragraph: true, section: true, profile: { select: { service: { select: { externalId: true } } } } }, orderBy: { questionId: 'asc' } } } },
      },
    });
    if (!batch) throw notFound();
    const { versions, ...metadata } = batch;
    return { ...metadata, version: versions[0] ?? null };
  }

  private assertClassification(classification: ImportClassification, sample: boolean) {
    if (classification === 'FIXTURE' && (this.environment !== 'sandbox' || !sample)) {
      throw conflict('FIXTURE_CONFIGURATION', 'Fixtures can only be activated for sample businesses in a sandbox deployment.');
    }
    if (sample && this.environment !== 'sandbox') throw conflict('FIXTURE_CONFIGURATION', 'Sample businesses cannot be activated in a live deployment.');
  }

  async approve(businessId: string, versionId: string, actor: string, approver: string, evidence: string, sourceHashes: string[]) {
    return this.lock.withBusinessLock(businessId, async assertHeld => this.db.$transaction(async tx => {
      const version = await tx.configurationVersion.findUnique({
        where: { id_businessId: { id: versionId, businessId } },
        include: { business: { select: { isSampleData: true } }, batch: { include: { sources: { select: sourceSummary, orderBy: { kind: 'asc' } } } } },
      });
      if (!version) throw notFound();
      this.assertClassification(version.batch.classification, version.business.isSampleData);
      const expected = version.batch.sources.map(source => source.sha256).sort();
      if (JSON.stringify(expected) !== JSON.stringify([...sourceHashes].sort())) throw conflict('APPROVAL_SOURCE_MISMATCH', 'Approval must identify all exact source hashes.');
      const approval = { actor, approver, evidence, sources: version.batch.sources, businessId };
      if (version.approvedAt) {
        const previous = version.approval as { actor: string; approver: string; evidence: string } | null;
        if (previous?.actor === actor && previous.approver === approver && previous.evidence === evidence) {
          return { id: version.id, approvedAt: version.approvedAt };
        }
        throw conflict('CONFIGURATION_ALREADY_APPROVED', 'This version already has a recorded approval.');
      }
      const result = await tx.configurationVersion.update({
        where: { id_businessId: { id: versionId, businessId } }, data: { approval: json(approval), approvedAt: new Date() },
        select: { id: true, approvedAt: true },
      });
      assertHeld();
      return result;
    }));
  }

  async activate(businessId: string, versionId: string, expectedActive: string | null, actor: string, action: 'PUBLISH' | 'ROLLBACK') {
    return this.lock.withBusinessLock(businessId, async assertHeld => this.db.$transaction(async tx => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { activeConfigurationId: true, isSampleData: true, googleConnection: { select: { status: true, selectedCalendarId: true } } },
      });
      const target = await tx.configurationVersion.findUnique({
        where: { id_businessId: { id: versionId, businessId } },
        include: { batch: { select: { classification: true, sources: { select: sourceSummary } } }, profiles: true },
      });
      if (!business || !target) throw notFound();
      const fixtureSource = target.batch.sources.some(source => suppliedFixtures.has(source.sha256));
      this.assertClassification(fixtureSource ? 'FIXTURE' : target.batch.classification, business.isSampleData);
      if (!target.approvedAt || !target.approval) throw conflict('CONFIGURATION_NOT_APPROVED', 'Approve this configuration before activation.');
      if (business.activeConfigurationId === versionId) return { activeVersionId: versionId, changed: false };
      if (business.activeConfigurationId !== expectedActive) throw conflict('STALE_CONFIGURATION', 'The active version changed. Preview the current version before retrying.');
      if (action === 'ROLLBACK' && !await tx.configurationActivation.findFirst({ where: { businessId, versionId }, select: { id: true } })) {
        throw conflict('CONFIGURATION_NEVER_PUBLISHED', 'Rollback requires a previously active version for this business.');
      }
      if (await tx.bookingAttempt.findFirst({ where: { businessId, state: { in: ['PREPARED', 'INSERTING'] } }, select: { bookingRequestId: true } }) || await tx.appointmentAction.count({where:{businessId,state:{in:['EXECUTING','UNCERTAIN','REVIEW']}}})) {
        throw conflict('UNRESOLVED_BOOKINGS', 'Reconcile unresolved bookings before activating a configuration.');
      }
      const config = target.configuration as unknown as ImportedConfiguration;
      const selected = business.googleConnection?.status === 'CONNECTED' ? business.googleConnection.selectedCalendarId : null;
      const scheduled = new Set(target.profiles.flatMap(profile => {
        const service = profile.details as unknown as ProfileDetails;
        return service.offered ? service.appointment_type_ids : [];
      }));
      for (const type of config.appointmentTypes) {
        if (type.calendar_ref && type.calendar_ref !== selected) throw conflict('CONFIGURATION_CALENDAR_MISMATCH', 'Use the business’s currently selected calendar.');
        if (scheduled.has(type.appointment_type_id) && type.ai_bookable && !selected) {
          throw conflict('CONFIGURATION_CALENDAR_REQUIRED', 'Connect and select a calendar before activating bookable appointment types.');
        }
      }
      await tx.service.updateMany({ where: { businessId, active: true }, data: { active: false } });
      for (const profile of target.profiles) {
        const service = profile.details as unknown as ProfileDetails;
        const { booking } = service;
        await tx.service.update({ where: { id_businessId: { id: profile.serviceId, businessId } }, data: {
          name: service.service_name, description: service.description, aliases: service.aliases, active: service.offered,
          emergencyEligible: service.emergency_eligible, durationMinutes: booking?.durationMinutes ?? null,
          bookingPolicy: booking ? {
            minimumNoticeMinutes: booking.minimumNoticeMinutes, bufferBeforeMinutes: booking.bufferBeforeMinutes,
            bufferAfterMinutes: booking.bufferAfterMinutes,
          } : Prisma.DbNull,
        } });
      }
      const settings = config.business;
      const wholeAreaRules = config.areas.every(row => row.supported && row.city && row.service_ids.length === 0 && !row.postal_prefix);
      const serviceArea = wholeAreaRules ? [...new Set(config.areas.map(row => [row.city, row.region, row.country].filter(Boolean).join(', ')))] : [];
      await tx.business.update({ where: { id: businessId }, data: {
        activeConfigurationId: versionId, publicationRevision: { increment: 1 },
        name: settings.business_name, phoneNumber: settings.public_phone ?? '', address: settings.public_address ?? '',
        timezone: settings.timezone, operatingHours: json(config.operatingHours), policies: {},
        serviceArea,
        minimumNoticeMinutes: settings.booking_notice_minutes, bookingHorizonDays: settings.booking_search_horizon_days,
        slotIntervalMinutes: settings.slot_interval_minutes, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
      } });
      await tx.configurationActivation.create({ data: {
        businessId, versionId, previousVersionId: business.activeConfigurationId, actor, action,
      } });
      assertHeld();
      return { activeVersionId: versionId, changed: true };
    }, { timeout: 30_000 }));
  }

  async activeKnowledge(businessId: string) {
    const business = await this.db.business.findUnique({
      where: { id: businessId },
      select: { isSampleData: true, activeConfiguration: { select: {
        ...versionSummary, batch: { select: { classification: true } },
        entries: { orderBy: { questionId: 'asc' }, select: {
          questionId: true, question: true, questionAliases: true, answer: true, section: true, paragraph: true, serviceId: true,
          profile: { select: { service: { select: { externalId: true } } } },
        } },
      } } },
    });
    if (!business?.activeConfiguration?.approvedAt) throw notFound();
    const { entries, batch, ...version } = business.activeConfiguration;
    this.assertClassification(batch.classification, business.isSampleData);
    return { ...version, entries };
  }

  async search(businessId: string, query: string, externalServiceId?: string) {
    const version = await this.activeKnowledge(businessId);
    const terms = query.normalize('NFKC').toLowerCase().trim().split(/\s+/);
    return { versionId: version.id, entries: version.entries.filter(entry => {
      if (entry.serviceId && (!externalServiceId || entry.profile?.service.externalId !== externalServiceId)) return false;
      const text = [entry.question, ...entry.questionAliases, entry.answer].join(' ').normalize('NFKC').toLowerCase();
      return entry.questionId.toLowerCase() === terms.join(' ') || terms.every(term => text.includes(term));
    }) };
  }
}
