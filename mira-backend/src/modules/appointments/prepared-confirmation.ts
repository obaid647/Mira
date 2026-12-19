import type { CallContext, TranscriptDelivery } from '../../types/domain.js';
import type { ConsentPurpose, ConsentQuestion } from '../notifications/appointment-notifications.js';
import { digest } from './verification.js';

type Turns = NonNullable<CallContext['turns']>;
type Proposal = { question: string; turnCount: number; transcriptDigest: string };
type BindingFailure = 'transcript_unavailable' | 'transcript_shortened' | 'transcript_prefix_mismatch';
export type ConfirmationFailure = BindingFailure | 'readback_missing' | 'readback_interrupted'
  | 'reply_missing' | 'reply_interrupted' | 'reply_unclear' | 'action_refused' | 'details_changed';
export type ReportConfirmationFailure = (reason: ConfirmationFailure) => void;
type Confirmation = { status: 'confirmed'; smsGranted: ConsentPurpose[] }
  | { status: 'confirmation_required' | 'withdrawn' | 'staff_review_required'; reason: ConfirmationFailure };

// Preserve punctuation within details such as 4:30, 2.5, +1 and 12-14. Separate words when
// stripping punctuation, so a formatting change cannot turn two words or numbers into one.
function speech(text: string) {
  return text.normalize('NFC').toLowerCase().replace(/[，．！？；：]/g, mark => mark.normalize('NFKC')).replaceAll('\u2019', "'")
    .replace(/[\u2010\u2011]/g, '-').replace(/\b([ap])\.\s*m\.(?=\W|$)/g, '$1m')
    .replace(/(?<=\p{L})[,;!?](?=\p{L})/gu, ' ')
    .replace(/(?<!\S)[,.!?;:"“”]+|[,.!?;:"“”]+(?!\S)/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

const prefixVersion = 'v2:';
export function preparedTranscriptDigest(turns: Turns) {
  return prefixVersion + digest(turns.map(({ role, content }) => [role, speech(content)]));
}

type ConfirmationContext = Pick<CallContext, 'turns' | 'turnDelivery'>;
export function checkPreparedTranscript({ turns, turnDelivery }: ConfirmationContext, proposal: Proposal): BindingFailure | undefined {
  if (!turns) return 'transcript_unavailable';
  if (turns.length < proposal.turnCount) return 'transcript_shortened';
  const prefix = turns.slice(0, proposal.turnCount);
  const fingerprint = proposal.transcriptDigest.startsWith(prefixVersion) ? preparedTranscriptDigest(prefix) : digest(prefix);
  if (fingerprint !== proposal.transcriptDigest) return 'transcript_prefix_mismatch';
  if (turnDelivery === null) return 'transcript_unavailable';
}

const explicitAffirmative = ['yes', 'yes please', 'yes i confirm', 'i confirm'];
const smsAffirmative = new Set([...explicitAffirmative, 'please confirm']);
const actionAffirmative = new Set([
  ...explicitAffirmative, 'yeah', 'yep', 'yeah please', 'yep please', 'okay', 'ok', 'sure', 'sure thing',
  'sounds good', 'that sounds good', 'that works', 'that works for me', 'go ahead', 'please go ahead',
  'yes go ahead', 'yeah go ahead', 'okay go ahead', 'sure go ahead', 'please do', 'yes please do', "let's do it",
]);
const unfinished = /[?¿？\u2026]|[.．]{2,}|[-–—]\s*$/u;
const directRefusal = /^(?:(?:no|nope)(?: thanks| thank you)?|not now|i decline|i'd rather not|(?:no )?i (?:don't|do not) want (?:it|that)|forget (?:it|that))$/;
const explicitRefusal = /^(?:(?:no|actually|please) )?(?:never ?mind|i changed my mind)(?: thanks| thank you)?$/;
const declinedAction = /^(?:(?:no|actually|yes but) )?(?:please )?(?:i (?:don't|do not) want to|don't|do not) (?:book|reschedule|cancel|record)\b/;
const correctionIntro = /^(?:(?:yes|yeah|no) )?(?:(?:but|actually) )?/;
const changeDetails = /^(?:i meant \S|(?:(?:can|could) (?:we|you) |please )?(?:change|move) (?:it|that|the (?:appointment|date|day|time|address|location|name|number|phone number|service|contact))\b)/;
const changeChoice = /^(?:(?:can|could) (?:we|you) |(?:please|let's) )?(?:make (?:it|that)|do|try) /;
const alternativeTime = /^(?:at |on |for )?(?:\d|monday\b|tuesday\b|wednesday\b|thursday\b|friday\b|saturday\b|sunday\b|tomorrow\b|next |later\b)/;

function interrupted(delivery: TranscriptDelivery | undefined) {
  return delivery?.interrupted || delivery?.backchannel;
}

function overlapsSpeech(prompt: TranscriptDelivery | undefined, answer: TranscriptDelivery | undefined) {
  return prompt?.end !== undefined && answer?.start !== undefined && answer.start < prompt.end;
}

export function evaluatePreparedConfirmation(
  context: ConfirmationContext, proposal: Proposal, smsQuestions: ConsentQuestion[] = [],
): Confirmation {
  const { turns, turnDelivery } = context;
  const bindingFailure = checkPreparedTranscript(context, proposal);
  if (!turns || bindingFailure === 'transcript_unavailable') return { status: 'staff_review_required', reason: 'transcript_unavailable' };
  if (bindingFailure) return { status: 'withdrawn', reason: bindingFailure };

  const question = speech(proposal.question);
  const offset = proposal.turnCount;
  const tail = turns.slice(offset).map((turn, i) => ({
    ...turn, text: speech(turn.content), delivery: turnDelivery?.[offset + i],
  }));
  const smsPrompts = smsQuestions.map(prompt => speech(prompt.question));
  let answeringAction = false;
  let answeringSms = false;
  for (const turn of tail) {
    if (turn.role === 'agent') {
      answeringAction = turn.text === question;
      answeringSms = smsPrompts.includes(turn.text);
    } else if (!turn.delivery?.backchannel) {
      const reply = turn.text.replace(correctionIntro, '');
      const choice = reply.replace(changeChoice, '');
      const instead = /\binstead\b/.test(choice);
      const changed = changeDetails.test(reply) || (instead || alternativeTime.test(choice)) && choice !== reply
        || answeringAction && instead && alternativeTime.test(choice);
      if (changed && (!answeringSms || /\b(?:appointment|book|reschedule|date|day|time|address|location|service)\b/.test(reply))) {
        return { status: 'withdrawn', reason: 'details_changed' };
      }
      const refuses = answeringAction && directRefusal.test(turn.text)
        || !answeringSms && (explicitRefusal.test(turn.text) || declinedAction.test(turn.text) && !/\b(?:if|unless)\b/.test(turn.text));
      if (refuses && !unfinished.test(turn.content)) {
        return { status: 'withdrawn', reason: 'action_refused' };
      }
    }
  }

  const last = tail.at(-1);
  const answer = last?.role === 'user' ? last : undefined;
  const prompt = answer ? tail.at(-2) : last;
  if (prompt?.role !== 'agent') return { status: 'confirmation_required', reason: 'readback_missing' };
  if (prompt.text !== question) {
    const fragment = speech(prompt.content.replace(/[…–—-]+\s*$/u, ''));
    const partial = fragment.length > 0 && (fragment === question || question.startsWith(fragment + ' '));
    return { status: 'confirmation_required', reason: partial ? 'readback_interrupted' : 'readback_missing' };
  }
  if (interrupted(prompt.delivery) || overlapsSpeech(prompt.delivery, answer?.delivery)) {
    return { status: 'confirmation_required', reason: 'readback_interrupted' };
  }
  if (!answer) return { status: 'confirmation_required', reason: 'reply_missing' };
  if (interrupted(answer.delivery)) return { status: 'confirmation_required', reason: 'reply_interrupted' };
  if (!actionAffirmative.has(answer.text) || unfinished.test(answer.content)) {
    return { status: 'confirmation_required', reason: 'reply_unclear' };
  }

  // Optional SMS consent must come from its own exchange immediately before the action readback.
  const smsGranted: ConsentPurpose[] = [];
  let nextPurpose = smsQuestions.length;
  for (let i = tail.length - 4; i >= 0; i -= 2) {
    const smsPrompt = tail[i]!, smsAnswer = tail[i + 1]!;
    const purpose = smsPrompts.indexOf(smsPrompt.text);
    if (smsPrompt.role !== 'agent' || purpose < 0 || smsAnswer.role !== 'user') break;
    if (purpose >= nextPurpose) return { status: 'confirmed', smsGranted: [] };
    if (!interrupted(smsPrompt.delivery) && !interrupted(smsAnswer.delivery)
      && !overlapsSpeech(smsPrompt.delivery, smsAnswer.delivery)
      && !unfinished.test(smsAnswer.content) && smsAffirmative.has(smsAnswer.text)) {
      smsGranted.unshift(smsQuestions[purpose]!.purpose);
    }
    nextPurpose = purpose;
  }
  return { status: 'confirmed', smsGranted };
}
