import { createHash } from 'node:crypto';
import type { Business, CallContext, KnowledgeEntry, KnowledgeGapReason, Store } from '../../types/domain.js';
import { publicationMetadata } from '../configuration/configuration.policy.js';
import { requireOfferedServices } from '../services/service.service.js';

const normalizeQuestion = (value: string) => value.normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function source(entry: KnowledgeEntry) {
  return { question_id: entry.questionId, section: entry.section, paragraph: entry.paragraph };
}

function answerFor(entries: KnowledgeEntry[], serviceId: string | null) {
  const scoped = entries.filter(entry => entry.serviceId === serviceId);
  const eligible = scoped.length ? scoped : entries.filter(entry => entry.serviceId === null);
  const answers = new Set(eligible.map(entry => entry.answer.replace(/\s+/g, ' ').trim()));
  const status = answers.size > 1 ? 'conflict' : answers.size ? 'verified' : 'missing';
  return { service_id: serviceId, status, answer: status === 'verified' ? eligible[0]!.answer : null,
    sources: eligible.map(source) };
}

export async function searchBusinessKnowledge(store: Store, business: Business, question: string, serviceIds: readonly string[]) {
  const metadata = publicationMetadata(business);
  await requireOfferedServices(store, business, serviceIds);
  if (!await store.hasKnowledge(business.id, metadata.configuration_version_id)) {
    return { ...metadata, status: 'unavailable' as const, results: [] };
  }
  const entries = await store.knowledgeEntries(business.id, metadata.configuration_version_id, serviceIds);
  const query = normalizeQuestion(question);
  const matches = query ? entries.filter(entry => [entry.question, ...entry.questionAliases]
    .some(phrase => normalizeQuestion(phrase) === query)) : [];
  const scopes = serviceIds.length ? serviceIds : [null];
  const results = scopes.map(serviceId => answerFor(matches, serviceId));
  const status = results.some(result => result.status === 'conflict') ? 'conflict'
    : results.some(result => result.status === 'verified') ? 'verified' : 'missing';
  return { ...metadata, status, results };
}

export const gapReasons = ['missing', 'conflict', 'unavailable', 'unsupported'] as const;
type GapReason = typeof gapReasons[number];

// Accept a short general question and omit summaries that look caller-specific.
export function sanitizeQuestionSummary(raw: string): string | null {
  const summary = raw.normalize('NFKC').replace(/\s+/g, ' ').trim()
    .replace(/\b[^\s@]+@[^\s@]+\b|https?:\/\/\S+|\bwww\.\S+|\+?\d[\d ().-]{6,}\d/gi, '').trim();
  if (!/^(what|when|where|which|how|why|can|could|do|does|is|are|will|would|should)\b/i.test(summary)
    || !/^[\p{L} '\u2019,?-]+$/u.test(summary)
    || /\b(?:i|me|my|mine|we|our|ours|he|she|his|her|they|their|named|street|avenue|address|account|booking id)\b/i.test(summary)
    || /['’]s\b/i.test(summary)
    || /\p{Lu}/u.test(summary.slice(1)) || summary.length < 8 || summary.length > 160) return null;
  const safe = summary.replace(/\s+([?,])/g, '$1').replace(/\s+/g, ' ').trim();
  return safe.length >= 8 ? safe : null;
}

export async function logKnowledgeGap(store: Store, business: Business, context: CallContext, input: {
  reason: GapReason; service_id?: string; question_summary: string;
}) {
  const metadata = publicationMetadata(business);
  if (input.service_id) await requireOfferedServices(store, business, [input.service_id]);
  const questionSummary = sanitizeQuestionSummary(input.question_summary);
  const fingerprint = createHash('sha256').update(JSON.stringify([
    business.id, metadata.configuration_version_id, context.callId, input.service_id ?? null,
    input.reason, questionSummary && normalizeQuestion(questionSummary),
  ])).digest('hex');
  await store.recordKnowledgeGap({ businessId: business.id, versionId: metadata.configuration_version_id,
    serviceId: input.service_id ?? null, reason: input.reason.toUpperCase() as KnowledgeGapReason, questionSummary, fingerprint });
  return { ...metadata, status: 'logged' as const };
}
