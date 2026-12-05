import { stemmer } from 'stemmer';
import type { Service } from '../../types/domain.js';

// Language normalization only: service vocabulary always comes from the catalog.
const stopwords = new Set([
  'a', 'an', 'the', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'can', 'could', 'would', 'should', 'will',
  'and', 'or', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from',
  'this', 'that', 'there', 'please', 'hello', 'hi', 'help', 'need', 'needs',
  'want', 'someone', 'service', 'services',
]);
const negations = new Set(['no', 'not', 'never', 'neither', 'nor', 'without', 'except', 'excluding', 'cannot']);

export const normalizeServiceText = (value: string) => value.toLowerCase().normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/\b([a-z]+)n['’]t\b/g, '$1 not')
  .replace(/[^a-z0-9]+/g, ' ').trim();

const tokens = (normalized: string) => new Set(normalized.split(' ')
  .filter(word => word && !stopwords.has(word)).map(word => stemmer(word)));
const hasNegation = (normalized: string) => normalized.split(' ').some(word => negations.has(word))
  || /\b(?:instead of|rather than|other than|anything but|everything but)\b/.test(normalized);

function uniqueSorted(services: readonly Service[]): Service[] {
  return [...new Map(services.map(service => [service.id, service])).values()]
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function servicePhrases(service: Service) {
  return [service.name, ...service.aliases, service.description];
}

/** Matches only the supplied business catalog; does not infer synonyms or availability. */
export function matchServices(query: string, services: readonly Service[]): Service[] {
  const normalized = normalizeServiceText(query);
  const queryTokens = tokens(normalized);
  if (!queryTokens.size) return [];

  const catalog = services.map(service => ({ service,
    entries: servicePhrases(service).map(normalizeServiceText).filter(Boolean),
  }));
  const exact = catalog.filter(({ entries }) => entries.includes(normalized));
  if (exact.length) return uniqueSorted(exact.map(({ service }) => service));

  // Negation scope cannot be established reliably with a bag of words. Ask for
  // clarification on the whole request rather than selecting a negated mention.
  // Preserve literal configured symptoms such as "no hot water" inside a sentence.
  if (hasUnscopedNegation(normalized, catalog.flatMap(({ entries }) => entries))) return [];

  return uniqueSorted(catalog.filter(({ entries }) => entries.some(entry => {
    const entryTokens = tokens(entry);
    const enoughEvidence = entryTokens.size >= 2 || (!entry.includes(' ') && entryTokens.size === 1 && queryTokens.size === 1);
    return enoughEvidence && [...entryTokens].every(token => queryTokens.has(token));
  })).map(({ service }) => service));
}

function hasUnscopedNegation(normalized: string, phrases: string[]) {
  let remainder = ` ${normalized} `;
  const negativeEntries = phrases
    .filter(entry => hasNegation(entry) && tokens(entry).size >= 2)
    .sort((a, b) => b.length - a.length);
  for (const entry of negativeEntries) {
    while (remainder.includes(` ${entry} `)) remainder = remainder.replace(` ${entry} `, ' ');
  }
  return hasNegation(remainder);
}

const joiner = /\b(as well as|and|plus|or)\b/g;
const normalizeJoined = (value: string) => normalizeServiceText(value.replace(/[,;&]/g, ' and ').replace(/\b(?:and\s+)+and\b/gi, ' and '));

export function matchServiceRequests(query: string, catalogue: readonly Service[]) {
  const normalized = normalizeServiceText(query);
  const exact = catalogue.filter(service => servicePhrases(service).some(phrase => normalizeServiceText(phrase) === normalized));
  if (normalized && exact.length) return { alternatives: false, parts: [{ query, candidates: uniqueSorted(exact) }] };
  const phrases = catalogue.flatMap(servicePhrases).map(normalizeServiceText);
  if (hasUnscopedNegation(normalized, phrases)) return { alternatives: false, parts: [{ query, candidates: [] }] };

  const text = normalizeJoined(query);
  const boundaries = [...text.matchAll(joiner)];
  if (!boundaries.length) return { alternatives: false, parts: [{ query, candidates: matchServices(query, catalogue) }] };
  const protectedRanges = catalogue.flatMap(service => [service.name, ...service.aliases]).map(normalizeJoined).flatMap(phrase => {
    if (phrase.search(joiner) < 0) return [];
    const wrapped = ` ${text} `;
    const ranges: { start: number; end: number }[] = [];
    for (let start = wrapped.indexOf(` ${phrase} `); start >= 0; start = wrapped.indexOf(` ${phrase} `, start + 1)) {
      ranges.push({ start, end: start + phrase.length });
    }
    return ranges;
  });
  const separators = boundaries.filter(({ index, 0: word }) => !protectedRanges
    .some(range => index >= range.start && index + word.length <= range.end));
  let start = 0;
  const segments = separators.map(separator => {
    const segment = text.slice(start, separator.index).trim();
    start = separator.index + separator[0].length;
    return segment;
  });
  segments.push(text.slice(start).trim());
  if (segments.some(segment => !segment)) return { alternatives: false, parts: [{ query, candidates: [] }] };
  return { alternatives: separators.some(separator => separator[0] === 'or'),
    parts: segments.filter(segment => tokens(segment).size).map(segment => ({ query: segment, candidates: matchServices(segment, catalogue) })) };
}
