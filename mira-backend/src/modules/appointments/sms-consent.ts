import type { CallContext } from '../../types/domain.js';
import { optionalCaller } from '../../utils/phone.js';

const affirmativeReplies = new Set([
  'yes', 'yeah', 'yep', 'sure', 'go ahead', 'of course', 'yes please', 'yes go ahead',
  'yes i confirm', 'i confirm',
]);
const permission = new RegExp('^(?:' + [
  '(?:may|can|could|should) (?:i|we)',
  '(?:would you like|do you want) (?:me|us) to',
  '(?:is it|would it be) (?:ok(?:ay)?|all right|alright) (?:if (?:i|we)|to)',
  'do i have your permission to',
].join('|') + ') ');
const send = '(?:send|sent) (?:you )?(?:an?|the) ';
const message = '(?:text(?: message)?|sms)';
const purpose = '(?:for verification|to verify (?:you|your (?:identity|(?:phone )?number|appointments?)))';
const link = `(?:verification link|link ${purpose})`;
const verificationMessage = new RegExp(
  `^(?:${send}(?:verification ${message}|${message} (?:with (?:a|the) ${link}|${purpose})|${link} (?:by|via) ${message})`
  + `|(?:text|texted) (?:you )?(?:a|the) ${link}) (?:to|at|on) (.+)$`,
);
const messageForVerification = new RegExp(
  `^(?:${send}${message}|(?:text|texted)(?: you)?) (?:(?:to|at|on) )?(.+) ${purpose}$`,
);
const numberLabel = /^(?:(?:your|the|this|that) )?(?:(?:phone |mobile )?number|phone) /;
const lastFour = /^(?:ending (?:in|with)|(?:that )?ends (?:in|with)|(?:the )?last four digits(?: are)?) (\d(?:[ -]*\d){3})$/;
const fullNumber = /^\+?[\d(][\d(). -]*\d$/;
const incomplete = /\.{2,}|[-–—]$/u;

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const normalizeEvidence = (text: string) => normalize(text)
  .replace(/(\bon )\+?(\d(?:[(). -]*\d){7,14})(?=[?,]|$)/g, (_match, word: string, number: string) =>
    word + number.replace(/\D/g, ''))
  .replace(/(\bending in )(\d(?:[ -]*\d){3})(?=\?|$)/g, (_match, words: string, suffix: string) =>
    words + suffix.replace(/\D/g, ''))
  .replace(/\b([ap])\.\s*m\./g, '$1m').replace(/[?!,"]|(?<!\d)\.|\.(?!\d)/g, ' ')
  .replace(/\s+/g, ' ').trim();

function canUseCallerSuffix(context: CallContext, phone: string) {
  return context.inboundPhone === true && context.callerNumber === phone;
}

export function suggestedSmsConsentQuestion(context: CallContext, phone: string) {
  const recipient = canUseCallerSuffix(context, phone) ? 'the number ending in ' + phone.slice(-4) : phone;
  return 'May I send a verification text to ' + recipient + '?';
}

function asksToTextRecipient(content: string, context: CallContext, phone: string) {
  const question = normalize(content);
  if (incomplete.test(question) || !permission.test(question)) return false;
  const request = question.replace(permission, '').replace(/^please /, '').replace(/[?!.]$/, '').replace(/,? please$/, '');
  const recipient = (verificationMessage.exec(request)?.[1] ?? messageForVerification.exec(request)?.[1])
    ?.replace(numberLabel, '');
  if (!recipient) return false;
  const suffix = lastFour.exec(recipient)?.[1];
  if (suffix) return canUseCallerSuffix(context, phone) && suffix.replace(/\D/g, '') === phone.slice(-4);
  return recipient.length <= 40 && fullNumber.test(recipient) && optionalCaller(recipient) === phone;
}

export function smsConsentEvidence(context: CallContext, phone: string) {
  const { turns, turnDelivery } = context;
  if (!turns || turnDelivery === null || turns.length < 2) return;
  const prompt = turns.at(-2);
  const reply = turns.at(-1);
  if (prompt?.role !== 'agent' || reply?.role !== 'user') return;
  const answer = normalize(reply.content);
  if (incomplete.test(answer) || answer.includes('?') || !asksToTextRecipient(prompt.content, context, phone)) return;
  const asked = turnDelivery?.at(-2);
  const answered = turnDelivery?.at(-1);
  if (asked?.interrupted || asked?.backchannel || answered?.interrupted || answered?.backchannel
    || (asked?.end !== undefined && answered?.start !== undefined && answered.start < asked.end)) return;
  if (!affirmativeReplies.has(normalizeEvidence(answer))) return;
  return turns.map(turn => [turn.role, normalizeEvidence(turn.content)]);
}
