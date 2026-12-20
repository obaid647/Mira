import type { CallContext } from '../../types/domain.js';

const strictReplies = ['yes', 'yes please', 'yes i confirm', 'i confirm'];
const conversationalReplies = [...strictReplies, 'yeah', 'yeah please', 'yep', 'okay', 'ok', 'sure', 'sure thing',
  'sounds good', 'that sounds good', 'that works', 'go ahead', 'please go ahead', 'yes go ahead', 'please do', 'yes please do'];
const normalize = (text: string) => text.normalize('NFKC').toLowerCase()
  .replace(/(\bon )\+?(\d(?:[(). -]*\d){7,14})(?=[?,]|$)/g, (_match, word: string, number: string) =>
    word + number.replace(/\D/g, ''))
  .replace(/(\bending in )(\d(?:[ -]*\d){3})(?=\?|$)/g, (_match, words: string, suffix: string) =>
    words + suffix.replace(/\D/g, ''))
  .replace(/\b([ap])\.\s*m\./g, '$1m').replace(/[?!,"]|(?<!\d)\.|\.(?!\d)/g, ' ')
  .replace(/\s+/g, ' ').trim();

export function confirmationEvidence(context: CallContext, question: string, explicit = false) {
  const { turns, turnDelivery } = context;
  if (!turns || turnDelivery === null || turns.length < 2) return;
  const prompt = turns.at(-2);
  const reply = turns.at(-1);
  if (prompt?.role !== 'agent' || reply?.role !== 'user') return;
  if (normalize(prompt.content) !== normalize(question) || /[?…]|\.{2,}|[-–—]\s*$/u.test(reply.content)) return;
  const asked = turnDelivery?.at(-2);
  const answered = turnDelivery?.at(-1);
  if (asked?.interrupted || asked?.backchannel || answered?.interrupted || answered?.backchannel
    || (asked?.end !== undefined && answered?.start !== undefined && answered.start < asked.end)) return;
  if (!(explicit ? strictReplies : conversationalReplies).includes(normalize(reply.content))) return;
  return turns.map(turn => [turn.role, normalize(turn.content)]);
}
