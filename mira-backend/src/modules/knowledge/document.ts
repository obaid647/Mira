import { Document, Packer, Paragraph } from 'docx';
import { AppError } from '../../utils/errors.js';
import { child, parseXml, type XmlElement } from '../configuration/office.js';
import type { ImportDiagnostic } from '../configuration/workbook.js';

export interface ImportedAnswer {
  questionId: string;
  question: string;
  questionAliases: string[];
  answer: string;
  section: string;
  paragraph: number;
  externalServiceId?: string;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const unknown = /\[NOT PROVIDED\]/i;
const structuredTopics = new Set(['pricing', 'rates', 'service eligibility', 'hours', 'business hours', 'operating hours',
  'contacts', 'public contact', 'scheduling', 'appointment types', 'booking rules', 'service area', 'service areas', 'coverage']);
const nonBodyElements = new Set(['commentRangeStart', 'commentRangeEnd', 'commentReference', 'del', 'ins', 'moveFrom', 'moveTo', 'drawing', 'object', 'fldSimple', 'instrText', 'pPr', 'rPr']);

function visibleText(el: XmlElement): string {
  if (nonBodyElements.has(el.name) || (el.name === 'r' && child(child(el, 'rPr'), 'vanish'))) return '';
  if (el.name === 't') return el.text;
  if (el.name === 'br' || el.name === 'tab') return ' ';
  return el.children.map(visibleText).join('');
}

export function readKnowledge(archive: Map<string, Buffer>, expectedVersion: string | undefined, serviceIds: Set<string>) {
  const xml = archive.get('word/document.xml');
  const body = xml && child(parseXml(xml), 'body');
  if (!body) throw new AppError('INVALID_KNOWLEDGE_DOCUMENT', 'Use a DOCX knowledge document with a readable body.', 400);
  const diagnostics: ImportDiagnostic[] = [];
  const issue = (row: number | undefined, message: string) => diagnostics.push({ source: 'Knowledge DOCX', row, message });
  const entries: ImportedAnswer[] = [];
  const ids = new Set<string>();
  const metadata = new Map<string, string>();
  let section = '';
  let pending: Omit<ImportedAnswer, 'answer'> | undefined;
  let topic: string | undefined;
  let seenQuestion = false;

  for (const [idx, paragraph] of body.children.entries()) {
    if (paragraph.name !== 'p') continue;
    const row = idx + 1;
    const text = visibleText(paragraph).trim();
    if (!text) continue;
    const style = child(child(paragraph, 'pPr'), 'pStyle')?.attributes['w:val'];
    if (/^Heading[1-9]$/i.test(style ?? '')) {
      section = text.slice(0, 200);
      pending = undefined;
      continue;
    }
    const setting = /^(schema_version|knowledge_version)\s*:\s*(.+)$/i.exec(text);
    if (setting && !seenQuestion) {
      const key = setting[1]!.toLowerCase();
      if (metadata.has(key)) issue(row, 'Duplicate knowledge metadata field.');
      else metadata.set(key, setting[2]!.trim());
      continue;
    }
    const question = /^(\S+)\s*\|\s*Question\s*:\s*(.+)$/i.exec(text);
    if (question) {
      seenQuestion = true;
      pending = undefined;
      topic = undefined;
      const [, questionId, value] = question;
      if (!identifier.test(questionId!) || ids.has(questionId!) || value!.length > 1000) {
        issue(row, 'Invalid or duplicate question ID or question exceeds 1000 characters.');
        continue;
      }
      ids.add(questionId!);
      pending = { questionId: questionId!, question: value!, questionAliases: [], section, paragraph: row };
      continue;
    }
    const answer = /^Answer\s*:\s*(.*)$/is.exec(text);
    if (!pending) {
      if (answer) issue(row, 'Answer has no question.');
      continue;
    }
    const alias = /^Also ask\s*:\s*(.*)$/i.exec(text);
    if (alias) {
      const value = alias[1]!.trim();
      if (!value || unknown.test(value) || value.length > 1000 || pending.questionAliases.length >= 20) {
        issue(row, 'Provide up to 20 alternate questions, each between 1 and 1000 characters.');
      } else if (value !== pending.question && !pending.questionAliases.includes(value)) pending.questionAliases.push(value);
      continue;
    }
    const scope = /^Service ID\s*:\s*(.+)$/i.exec(text);
    if (scope) {
      const serviceId = scope[1]!.trim();
      if (pending.externalServiceId || !serviceIds.has(serviceId)) issue(row, 'Duplicate or unknown service scope.');
      else pending.externalServiceId = serviceId;
      continue;
    }
    const classification = /^Topic\s*:\s*(.+)$/i.exec(text);
    if (classification) {
      if (topic) issue(row, 'Duplicate topic.');
      topic = classification[1]!.trim().toLowerCase().replaceAll('_', ' ');
      continue;
    }
    if (!answer) continue;
    const value = answer[1]!.trim();
    if (value && !unknown.test(value)) {
      if (!section || value.length > 8000) issue(row, 'Answers require a heading and at most 8000 characters.');
      else if (topic && structuredTopics.has(topic)) issue(row, 'Put this topic in the structured workbook.');
      else entries.push({ ...pending, answer: value });
    }
    pending = undefined;
  }
  if (metadata.get('schema_version') !== '1') issue(undefined, 'Knowledge schema_version must be 1.');
  if (!expectedVersion || metadata.get('knowledge_version') !== expectedVersion) issue(undefined, 'Knowledge version must match the workbook.');
  return { entries, diagnostics };
}

export function exportAnswers(entries: readonly Pick<ImportedAnswer, 'answer'>[]) {
  const document = new Document({ sections: [{ children: entries.map(entry => new Paragraph(entry.answer)) }] });
  return Packer.toBuffer(document);
}
