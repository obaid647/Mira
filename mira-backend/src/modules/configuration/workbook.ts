import { z } from 'zod';
import { DateTime } from 'luxon';
import { hoursSchema } from '../businesses/business.schema.js';
import { normalizeServiceText } from '../services/service.matcher.js';
import { child, containedText, internalPart, parseXml } from './office.js';
import { AppError } from '../../utils/errors.js';
import { normalizePlace, normalizePostal } from '../service-area/coverage.js';

export interface ImportDiagnostic { source: string; row?: number; field?: string; message: string }
export interface SourceRow { row: number; cells: Map<string, string> }

const ignoredTabs = new Set(['Start Here', 'Rate Audit', 'Quote Check', 'Math Tests']);
const invalidWorkbook = () => new AppError('INVALID_WORKBOOK', 'Use an XLSX workbook with the v1 data sheets.', 400);

export function readWorkbook(archive: Map<string, Buffer>) {
  const workbook = archive.get('xl/workbook.xml');
  const relationships = archive.get('xl/_rels/workbook.xml.rels');
  if (!workbook || !relationships) throw invalidWorkbook();
  const sheets = child(parseXml(workbook), 'sheets');
  if (!sheets) throw invalidWorkbook();
  const targets = new Map(parseXml(relationships).children.map(rel => [rel.attributes.Id, rel.attributes.Target]));
  const shared = archive.get('xl/sharedStrings.xml');
  const strings = shared ? parseXml(shared).children.map(el => containedText(el, 't')) : [];
  const output = new Map<string, SourceRow[]>();
  const sheetNames = new Set<string>();
  const diagnostics: ImportDiagnostic[] = [];
  let fixtureMarker = false;
  for (const sheet of sheets.children) {
    const source = sheet.attributes.name;
    const target = targets.get(sheet.attributes['r:id']);
    if (!source || !target || sheetNames.has(source)) throw invalidWorkbook();
    sheetNames.add(source);
    if (ignoredTabs.has(source) && source !== 'Start Here') continue;
    const part = archive.get(internalPart('xl', target));
    if (!part) throw invalidWorkbook();
    const data = child(parseXml(part), 'sheetData');
    if (!data) throw invalidWorkbook();
    const rows: SourceRow[] = [];
    const rowNumbers = new Set<number>();
    for (const el of data.children) {
      const row = Number(el.attributes.r);
      if (!Number.isSafeInteger(row) || row < 1 || row > 1_048_576 || rowNumbers.has(row)) throw invalidWorkbook();
      rowNumbers.add(row);
      const cells = new Map<string, string>();
      const columns = new Set<string>();
      for (const cell of el.children) {
        const ref = cell.attributes.r ?? '';
        const col = /^[A-Z]{1,3}/.exec(ref)?.[0];
        if (!col || ref !== col + row || columns.has(col)) throw invalidWorkbook();
        columns.add(col);
        if (child(cell, 'f')) {
          if (!ignoredTabs.has(source)) diagnostics.push({ source, row, field: ref, message: 'Formulas are forbidden in imported cells.' });
          continue;
        }
        const raw = child(cell, 'v')?.text ?? '';
        const type = cell.attributes.t ?? 'n';
        let value: string | undefined;
        switch (type) {
          case 's': value = /^\d+$/.test(raw) ? strings[Number(raw)] : undefined; break;
          case 'inlineStr': value = containedText(cell, 't'); break;
          case 'b': value = raw === '1' ? 'true' : raw === '0' ? 'false' : undefined; break;
          case 'n':
          case 'str':
          case 'd': value = raw; break;
        }
        if (value === undefined || value.length > 10_000) {
          if (!ignoredTabs.has(source)) diagnostics.push({ source, row, field: ref, message: 'Unsupported cell value.' });
          continue;
        }
        if (value.trim()) cells.set(col, value.trim());
      }
      if (cells.size) rows.push({ row, cells });
      if (rows.length > 10_000) throw invalidWorkbook();
    }
    if (source === 'Start Here') {
      fixtureMarker = rows.slice(0, 2).some(row => [...row.cells.values()].some(value => /\bdemo only\b|\bfictional test data\b|\bsandbox use only\b/i.test(value)));
    } else output.set(source, rows);
  }
  return { sheets: output, diagnostics, fixtureMarker };
}

const text = (max = 500) => z.string().trim().min(1).max(max);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const list = (item: z.ZodString) => z.string().transform(v => v.split(';').map(value => value.trim())).pipe(z.array(item).max(100)).optional().transform(v => v ?? []);
const bool = z.enum(['true', 'false']).transform(value => value === 'true');
const flag = bool.optional().transform(value => value ?? false);
const whole = (min: number, max: number) => z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));
const decimal = z.string().regex(/^\d{1,12}(?:\.\d{1,8})?$/, 'Use a nonnegative decimal with at most 8 decimal places.');
const signedDecimal = z.string().regex(/^-?\d{1,12}(?:\.\d{1,8})?$/, 'Use a decimal with at most 8 decimal places.');
const date = z.iso.date();
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
const currencies = new Set(Intl.supportedValuesOf('currency'));
const exact = (value: string) => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole! + fraction.padEnd(8, '0'));
};

const info = z.object({
  schema_version: z.literal('1'), configuration_version: id, knowledge_version: id.optional(),
  business_name: text(200), public_phone: phone.optional(), public_email: z.email().optional(),
  public_address: text(1000).optional(), marketing_email: z.email().optional(),
  timezone: text(100).refine(value => DateTime.now().setZone(value).isValid && /^[A-Za-z][A-Za-z0-9_+\-/]+$/.test(value), 'Use an IANA timezone.'),
  currency: z.string().refine(value => currencies.has(value), 'Use a supported ISO 4217 currency.'),
  estimates_enabled: flag, direct_booking_enabled: flag, lead_capture_enabled: flag, service_area_check_enabled: flag,
  verification_required: flag, transfer_enabled: flag, reminders_enabled: flag,
  sms_updates_enabled: flag, staff_followup_enabled: flag, marketing_redirection_enabled: flag,
  reminder_lead_minutes: whole(1, 525600).optional(),
  staff_sms_destinations: z.string().transform(value => value.split(';').map(item => item.trim()))
    .pipe(z.array(phone).max(10)).transform(values => [...new Set(values)]).optional(),
  staff_term: text(60).optional(), callback_within_minutes: whole(1, 10080).optional(),
  transfer_phone: phone.optional(),
  booking_search_horizon_days: whole(1, 365).optional().transform(v => v ?? 30),
  booking_notice_minutes: whole(0, 525600).optional().transform(v => v ?? 120),
  slot_interval_minutes: whole(1, 1440).optional().transform(v => v ?? 15),
  estimate_tax_policy: z.enum(['included', 'excluded']).optional(),
  estimate_tax_rate_percent: decimal.refine(value => exact(value) <= exact('100'), 'Use a tax percentage from 0 to 100.').optional(),
  estimate_rounding: z.literal('project_half_up').optional(),
  minimum_project_charge: decimal.optional(),
}).strict();

const service = z.object({
  service_id: id, service_name: text(200), aliases: list(text(200)), description: text(2000),
  offered: bool, inclusions: text(2000).optional(), exclusions: text(2000).optional(), restrictions: text(2000).optional(),
  manual_quote_required: bool, estimates_enabled: bool.optional(), appointment_type_ids: list(id), emergency_eligible: flag,
}).strict();
const rate = z.object({
  rate_id: id, service_id: id, component_key: id, component: text(200), pricing_method: z.enum(['flat', 'per_unit', 'hourly']),
  quantity_field_id: id.optional(), unit: id.optional(), low_rate: decimal, high_rate: decimal,
  effective_from: date, effective_to: date.optional(), materials_included: bool.optional(), notes: text(2000).optional(),
}).strict();
const quoteInput = z.object({
  service_id: id, field_id: id, label: text(200), input_type: z.enum(['number', 'integer', 'boolean', 'enum']),
  unit: id.optional(), required: bool, allowed_values: list(text(200)), approved_default: text(200).optional(),
  validation_min: decimal.optional(), validation_max: decimal.optional(), question: text(1000),
  required_value_for_estimate: text(200).optional(), nonzero_group: id.optional(),
}).strict();
const adjustment = z.object({
  adjustment_id: id, service_id: id, trigger_field_id: id, operator: z.literal('eq'), trigger_value: text(200),
  adjustment_type: z.enum(['amount', 'percent']), low_value: signedDecimal, high_value: signedDecimal,
  applies_to_rate_ids: list(id), calculation_order: whole(1, 10000), stackable: bool, notes: text(2000).optional(),
}).strict();
const appointment = z.object({
  appointment_type_id: id, name: text(200), purpose: z.enum(['direct', 'assessment']), location: z.enum(['on_site', 'at_business', 'remote']),
  duration_minutes: whole(1, 1440), ai_bookable: bool, staff_review_required: bool,
  buffer_before_minutes: whole(0, 1440), buffer_after_minutes: whole(0, 1440), lead_time_minutes: whole(0, 525600),
  reschedule_allowed: bool.optional(), cancel_allowed: bool.optional(), estimate_required: bool.optional(),
  reschedule_notice_minutes: whole(0, 525600).optional(), cancel_notice_minutes: whole(0, 525600).optional(),
  calendar_ref: text(1024).optional(), fee_policy: text(500).optional(),
}).strict();
const hours = z.object({
  day_of_week: z.enum(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']),
  opens_local: time.optional(), closes_local: time.optional(), closed: bool,
}).strict();
const area = z.object({
  area_id: id, country: z.string().regex(/^[A-Z]{2}$/), region: text(100).optional(),
  city: text(200).optional(), postal_prefix: text(24).optional(), supported: bool, service_ids: list(id),
  notes: text(2000).optional(),
}).strict();

export type ImportedService = z.output<typeof service>;
export type AppointmentType = z.output<typeof appointment>;
export interface ImportedConfiguration {
  business: z.output<typeof info>;
  operatingHours: z.output<typeof hoursSchema>;
  rates: (z.output<typeof rate> & { sourceRow: number })[];
  quoteInputs: (z.output<typeof quoteInput> & { sourceRow: number })[];
  adjustments: (z.output<typeof adjustment> & { sourceRow: number })[];
  appointmentTypes: (AppointmentType & { sourceRow: number })[];
  areas: (z.output<typeof area> & { sourceRow: number })[];
  hourRows: (z.output<typeof hours> & { sourceRow: number })[];
}

const optionalHeaders = new Set([
  'aliases', 'inclusions', 'exclusions', 'restrictions', 'appointment_type_ids', 'emergency_eligible',
  'quantity_field_id', 'unit', 'effective_to', 'materials_included', 'notes', 'allowed_values',
  'approved_default', 'validation_min', 'validation_max', 'required_value_for_estimate', 'nonzero_group',
  'reschedule_allowed', 'cancel_allowed', 'estimate_required', 'reschedule_notice_minutes', 'cancel_notice_minutes',
  'estimates_enabled', 'calendar_ref', 'fee_policy', 'opens_local',
  'closes_local', 'region', 'city', 'postal_prefix', 'service_ids',
]);
function table<T extends z.ZodRawShape>(sheets: Map<string, SourceRow[]>, source: string, schema: z.ZodObject<T>, diagnostics: ImportDiagnostic[]) {
  const [header, ...rows] = sheets.get(source) ?? [];
  if (!header || header.row !== 1) {
    diagnostics.push({ source, row: 1, message: 'Add the required sheet and its header on row 1.' });
    return [];
  }
  const names = [...header.cells.values()];
  const keys = Object.keys(schema.shape);
  for (const [col, field] of header.cells) {
    if (!keys.includes(field) || names.indexOf(field) !== names.lastIndexOf(field)) {
      diagnostics.push({ source, row: 1, field: col, message: 'Unknown or duplicate column.' });
    }
  }
  for (const key of keys) {
    if (!optionalHeaders.has(key) && !names.includes(key)) diagnostics.push({ source, row: 1, field: key, message: 'Required column is missing.' });
  }
  return rows.flatMap(({ row, cells }) => {
    const input: Record<string, string> = Object.create(null);
    for (const [col, value] of cells) {
      const field = header.cells.get(col);
      if (!field) diagnostics.push({ source, row, field: col, message: 'Cell has no column header.' });
      else if (keys.includes(field)) input[field] = value;
    }
    const parsed = schema.safeParse(input);
    if (parsed.success) return [{ ...parsed.data, sourceRow: row }];
    for (const issue of parsed.error.issues) diagnostics.push({ source, row, field: issue.path.join('.'), message: issue.message });
    return [];
  });
}

export function readBusinessInfo(rows: SourceRow[], diagnostics: ImportDiagnostic[]) {
  const source = 'Business Info';
  const [header, ...data] = rows;
  if (header?.row !== 1 || header.cells.size !== 2 || header.cells.get('A') !== 'key' || header.cells.get('B') !== 'value') {
    diagnostics.push({ source, row: 1, message: 'Expected key and value columns on row 1.' });
  }
  const input: Record<string, string> = Object.create(null);
  const lines = new Map<string, number>();
  for (const { row, cells } of data) {
    const key = cells.get('A');
    if (!key || !Object.hasOwn(info.shape, key) || lines.has(key) || [...cells.keys()].some(column => column !== 'A' && column !== 'B')) {
      diagnostics.push({ source, row, field: 'A', message: 'Unknown or duplicate business setting or unexpected cell.' });
      continue;
    }
    lines.set(key, row);
    const value = cells.get('B');
    if (value !== undefined) input[key] = value;
  }
  const parsed = info.safeParse(input);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    const field = issue.path.join('.');
    diagnostics.push({ source, row: lines.get(field), field, message: issue.message });
  }
}

const catalogTabs = ['Business Info', 'Services', 'Pricing', 'Quote Inputs', 'Adjustments', 'Appointments', 'Business Hours', 'Service Areas'];
const dayNumbers = new Map(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day, index) => [day, String(index + 1)]));

function indexed<T extends { sourceRow: number }>(rows: T[], key: (row: T) => string, source: string, diagnostics: ImportDiagnostic[]) {
  const result = new Map<string, T>();
  for (const entry of rows) {
    const index = key(entry);
    if (result.has(index)) diagnostics.push({ source, row: entry.sourceRow, message: 'Duplicate identifier.' });
    else result.set(index, entry);
  }
  return result;
}

export function validInputValue(input: z.output<typeof quoteInput>, value: string) {
  if (input.input_type === 'enum') return input.allowed_values.includes(value);
  if (input.input_type === 'boolean') return value === 'true' || value === 'false';
  if (!decimal.safeParse(value).success || (input.input_type === 'integer' && !/^\d+$/.test(value))) return false;
  return (input.validation_min === undefined || exact(value) >= exact(input.validation_min))
    && (input.validation_max === undefined || exact(value) <= exact(input.validation_max));
}

export function validateWorkbook(input: ReturnType<typeof readWorkbook>) {
  const { sheets, diagnostics } = input;
  const issue = (source: string, row: number | undefined, message: string) => diagnostics.push({ source, row, message });
  for (const sheet of sheets.keys()) if (!catalogTabs.includes(sheet)) issue(sheet, undefined, 'Unknown worksheet.');
  const business = readBusinessInfo(sheets.get('Business Info') ?? [], diagnostics);
  const services = table(sheets, 'Services', service, diagnostics);
  const rates = table(sheets, 'Pricing', rate, diagnostics);
  const quoteInputs = table(sheets, 'Quote Inputs', quoteInput, diagnostics);
  const adjustments = table(sheets, 'Adjustments', adjustment, diagnostics);
  const appointmentTypes = table(sheets, 'Appointments', appointment, diagnostics);
  const hourRows = table(sheets, 'Business Hours', hours, diagnostics);
  const areas = table(sheets, 'Service Areas', area, diagnostics);
  const serviceIds = indexed(services, row => row.service_id, 'Services', diagnostics);
  const ratesById = indexed(rates, row => row.rate_id, 'Pricing', diagnostics);
  const inputs = indexed(quoteInputs, row => row.service_id + '/' + row.field_id, 'Quote Inputs', diagnostics);
  const types = indexed(appointmentTypes, row => row.appointment_type_id, 'Appointments', diagnostics);
  indexed(areas, row => row.area_id, 'Service Areas', diagnostics);
  indexed(adjustments, row => row.adjustment_id, 'Adjustments', diagnostics);
  indexed(adjustments, row => row.service_id + '/' + row.calculation_order, 'Adjustments', diagnostics);

  const aliases = new Map<string, string>();
  const scheduled = new Set<string>();
  for (const row of services) {
    for (const phrase of [row.service_name, ...row.aliases]) {
      const key = normalizeServiceText(phrase);
      const owner = aliases.get(key);
      if (!key || (owner && owner !== row.service_id)) issue('Services', row.sourceRow, 'Service name or alias is empty or ambiguous after normalization.');
      aliases.set(key, row.service_id);
    }
    if (new Set(row.appointment_type_ids).size !== row.appointment_type_ids.length) issue('Services', row.sourceRow, 'Appointment type is listed more than once.');
    for (const key of row.appointment_type_ids) {
      if (!types.has(key)) issue('Services', row.sourceRow, 'Unknown appointment type.');
      if (row.offered) scheduled.add(key);
    }
  }
  const components = new Map<string, typeof rates>();
  for (const row of rates) {
    const serviceRow = serviceIds.get(row.service_id);
    if (!serviceRow) issue('Pricing', row.sourceRow, 'Unknown service.');
    if (serviceRow?.manual_quote_required) issue('Pricing', row.sourceRow, 'Manual-review services cannot have automatic rate components.');
    if (exact(row.low_rate) > exact(row.high_rate)) issue('Pricing', row.sourceRow, 'Low rate exceeds high rate.');
    if (row.effective_to && row.effective_from >= row.effective_to) issue('Pricing', row.sourceRow, 'End date must be after the start date.');
    if (row.pricing_method === 'flat') {
      if (row.quantity_field_id || row.unit) issue('Pricing', row.sourceRow, 'Flat components do not take a quantity or unit.');
    } else {
      const field = inputs.get(row.service_id + '/' + row.quantity_field_id);
      if (!field || !['number', 'integer'].includes(field.input_type) || !row.unit || row.unit !== field.unit
        || (row.pricing_method === 'hourly' && row.unit !== 'hour')) issue('Pricing', row.sourceRow, 'Rate requires a numeric field of the same service and unit (hour for hourly).');
    }
    const key = row.service_id + '/' + row.component_key;
    const group = components.get(key) ?? [];
    group.push(row);
    components.set(key, group);
  }
  for (const group of components.values()) {
    group.sort((a, b) => a.effective_from.localeCompare(b.effective_from));
    for (let i = 1; i < group.length; i++) {
      const previous = group[i - 1]!, current = group[i]!;
      if (!previous.effective_to || previous.effective_to > current.effective_from) issue('Pricing', current.sourceRow, 'Effective dates overlap for the same component.');
    }
  }
  const nonzeroGroups = new Map<string, typeof quoteInputs>();
  for (const row of quoteInputs) {
    if (!serviceIds.has(row.service_id)) issue('Quote Inputs', row.sourceRow, 'Unknown service.');
    const numeric = row.input_type === 'number' || row.input_type === 'integer';
    if (!numeric && (row.unit || row.validation_min !== undefined || row.validation_max !== undefined)) issue('Quote Inputs', row.sourceRow, 'Units and bounds require numeric inputs.');
    if (row.validation_min !== undefined && row.validation_max !== undefined && exact(row.validation_min) > exact(row.validation_max)) issue('Quote Inputs', row.sourceRow, 'Minimum exceeds maximum.');
    if (row.input_type === 'integer' && [row.validation_min, row.validation_max].some(value => value?.includes('.'))) issue('Quote Inputs', row.sourceRow, 'Integer bounds must be whole numbers.');
    if (row.input_type === 'enum' ? !row.allowed_values.length || new Set(row.allowed_values).size !== row.allowed_values.length : row.allowed_values.length > 0) {
      issue('Quote Inputs', row.sourceRow, 'Only enum inputs require a unique list of allowed values.');
    }
    if (row.approved_default !== undefined && !validInputValue(row, row.approved_default)) issue('Quote Inputs', row.sourceRow, 'Default does not meet the input rules.');
    if (row.required_value_for_estimate !== undefined && (!row.required || row.approved_default !== undefined
      || !validInputValue(row, row.required_value_for_estimate))) {
      issue('Quote Inputs', row.sourceRow, 'An eligibility answer must be required, valid, and supplied by the caller.');
    }
    if (row.nonzero_group) {
      const key = row.service_id + '/' + row.nonzero_group;
      const group = nonzeroGroups.get(key) ?? [];
      group.push(row);
      nonzeroGroups.set(key, group);
      if (!numeric || !row.required) issue('Quote Inputs', row.sourceRow, 'A nonzero group needs required numeric fields.');
    }
  }
  for (const group of nonzeroGroups.values()) {
    if (group.length < 2 || group.every(row => row.validation_max !== undefined && exact(row.validation_max) === 0n)) {
      issue('Quote Inputs', group[0]?.sourceRow, 'A nonzero group needs distinct fields with at least one permitted positive value.');
    }
  }
  const adjustmentsByRate = new Map<string, typeof adjustments>();
  for (const row of adjustments) {
    const field = inputs.get(row.service_id + '/' + row.trigger_field_id);
    if (!field || !validInputValue(field, row.trigger_value)) issue('Adjustments', row.sourceRow, 'Invalid trigger field or value.');
    if (exact(row.low_value) > exact(row.high_value)) issue('Adjustments', row.sourceRow, 'Low adjustment exceeds high adjustment.');
    if (row.adjustment_type === 'percent' && exact(row.low_value) < exact('-100')) {
      issue('Adjustments', row.sourceRow, 'A percentage adjustment cannot reduce a component by more than 100%.');
    }
    if (!row.applies_to_rate_ids.length || new Set(row.applies_to_rate_ids).size !== row.applies_to_rate_ids.length) issue('Adjustments', row.sourceRow, 'List at least one distinct target rate.');
    for (const rateId of row.applies_to_rate_ids) {
      if (ratesById.get(rateId)?.service_id !== row.service_id) issue('Adjustments', row.sourceRow, 'Target rate must belong to the same service.');
      const peers = adjustmentsByRate.get(rateId) ?? [];
      const overlaps = (peer: typeof row) => {
        if (peer.trigger_field_id !== row.trigger_field_id) return true;
        const numeric = field?.input_type === 'number' || field?.input_type === 'integer';
        if (numeric && validInputValue(field, peer.trigger_value) && validInputValue(field, row.trigger_value)) {
          return exact(peer.trigger_value) === exact(row.trigger_value);
        }
        return peer.trigger_value === row.trigger_value;
      };
      if (peers.some(peer => (!peer.stackable || !row.stackable) && overlaps(peer))) {
        issue('Adjustments', row.sourceRow, 'Overlapping adjustments on the same rate must be stackable.');
      }
      peers.push(row);
      adjustmentsByRate.set(rateId, peers);
    }
  }
  for (const row of appointmentTypes) {
    if (row.estimate_required && !business?.estimates_enabled) issue('Appointments', row.sourceRow, 'An estimate prerequisite requires estimates to be enabled.');
    if (row.ai_bookable && row.staff_review_required) issue('Appointments', row.sourceRow, 'An appointment requiring staff review cannot be AI-bookable.');
    if (/demo[_ -]?calendar/i.test(row.calendar_ref ?? '')) issue('Appointments', row.sourceRow, 'Use the tenant selected calendar or leave the reference blank.');
  }
  const operatingHours: ImportedConfiguration['operatingHours'] = {};
  const closedDays = new Set<string>();
  const lastHoursRow = new Map<string, number>();
  for (const row of hourRows) {
    const day = dayNumbers.get(row.day_of_week)!;
    const windows = operatingHours[day] ??= [];
    lastHoursRow.set(day, row.sourceRow);
    if (row.closed) {
      if (closedDays.has(day) || windows.length || row.opens_local || row.closes_local) issue('Business Hours', row.sourceRow, 'A closed day must have one row without times.');
      closedDays.add(day);
    } else if (!row.opens_local || !row.closes_local || closedDays.has(day)) issue('Business Hours', row.sourceRow, 'An open day requires both times and cannot have a closed row.');
    else windows.push({ open: row.opens_local, close: row.closes_local });
  }
  for (const day of Object.keys(operatingHours)) {
    if (!hoursSchema.safeParse({ [day]: operatingHours[day] }).success) issue('Business Hours', lastHoursRow.get(day), 'Hours are reversed or overlap.');
  }
  const coverage = new Map<string, boolean>();
  for (const row of areas) {
    if (!row.city && !row.postal_prefix) issue('Service Areas', row.sourceRow, 'Supply a city or postal prefix.');
    if (row.service_ids.some(key => !serviceIds.has(key))) issue('Service Areas', row.sourceRow, 'Unknown service.');
    const prefix = normalizePostal(row.postal_prefix ?? '');
    if (row.postal_prefix && !/^[A-Z0-9]+$/.test(prefix)) issue('Service Areas', row.sourceRow, 'Use a postal prefix with letters or digits.');
    for (const id of row.service_ids.length ? row.service_ids : ['']) {
      const key = JSON.stringify([id, row.country, normalizePlace(row.region ?? ''), normalizePlace(row.city ?? ''), prefix]);
      if (coverage.has(key) && coverage.get(key) !== row.supported) issue('Service Areas', row.sourceRow, 'Coverage contradicts another row for the same service and location.');
      coverage.set(key, row.supported);
    }
  }
  if (business?.transfer_enabled && !business.transfer_phone) issue('Business Info', undefined, 'Transfer requires an approved phone number.');
  if (business?.transfer_enabled && !Object.values(operatingHours).some(windows => windows.length)) issue('Business Hours', undefined, 'Transfer requires approved operating hours.');
  if (business?.service_area_check_enabled && !areas.some(row => row.supported)) issue('Service Areas', undefined, 'Area checks require at least one supported area.');
  if (business?.direct_booking_enabled && !appointmentTypes.some(row => row.purpose === 'direct' && row.ai_bookable && scheduled.has(row.appointment_type_id))) {
    issue('Appointments', undefined, 'Direct booking requires a bookable direct type assigned to an offered service.');
  }
  if (business?.direct_booking_enabled && !Object.values(operatingHours).some(windows => windows.length)) issue('Business Hours', undefined, 'Direct booking requires operating hours.');
  if (business?.estimates_enabled) {
    if (!business.estimate_tax_policy || business.estimate_tax_rate_percent === undefined
      || !business.estimate_rounding || business.minimum_project_charge === undefined) {
      issue('Business Info', undefined, 'Estimates require approved tax treatment, tax percentage, rounding, and minimum charge. Enter zero explicitly.');
    }
    const rated = new Set(rates.map(row => row.service_id));
    for (const row of services) if (row.offered && row.estimates_enabled !== false && !row.manual_quote_required && !rated.has(row.service_id)) issue('Pricing', undefined, 'An offered automatic-estimate service has no rates.');
  }
  const configuration: ImportedConfiguration | undefined = business && { business, operatingHours, rates, quoteInputs, adjustments, appointmentTypes, areas, hourRows };
  return { configuration, services, diagnostics };
}
