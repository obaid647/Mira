import { describe, expect, it } from 'vitest';
import { evaluatePreparedConfirmation, preparedTranscriptDigest } from '../src/modules/appointments/prepared-confirmation.js';
import { digest } from '../src/modules/appointments/verification.js';
import type { CallContext } from '../src/types/domain.js';

type Turns = NonNullable<CallContext['turns']>;
const agent = (content: string): Turns[number] => ({ role: 'agent', content });
const user = (content: string): Turns[number] => ({ role: 'user', content });
const question = 'Would you like me to book a visit on Friday at 2:30 PM, for a 2.5-hour visit at 12-14 Main Street?';
const prefix = [user('Friday, please.')];
const proposal = { question, turnCount: prefix.length, transcriptDigest: preparedTranscriptDigest(prefix) };
const evaluate = (...tail: Turns) => evaluatePreparedConfirmation({ turns: [...prefix, ...tail] }, proposal);

describe('prepared action confirmation', () => {
  it.each(['Yeah.', 'Yep!', 'Sounds good.', 'Go ahead.', 'Okay.', 'Sure!', '  YES,\n please！ ', 'Yes,please.'])(
    'accepts %s directly after the complete readback', answer => {
      expect(evaluate(agent(question), user(answer))).toEqual({ status: 'confirmed', smsGranted: [] });
    },
  );

  it.each(['Okay?', 'Sure？', 'Yeah…', 'Yes--', 'Yes...', 'Yes, if that is free', 'Yes, unless it rains',
    'Yeah, maybe', 'Yes, but no', 'Yeah, probably', 'Please confirm', 'Can I think about it?', 'Hold on.'])(
    'keeps %s pending', answer => {
      expect(evaluate(agent(question), user(answer))).toEqual({ status: 'confirmation_required', reason: 'reply_unclear' });
    },
  );

  it('tolerates formatting while keeping quantities and details distinct', () => {
    const formatted = question.toUpperCase().replace(' PM,', ' P.M.  ').replaceAll(' ', ' \t').replace('?', '!');
    expect(evaluatePreparedConfirmation({ turns: [user(' FRIDAY  PLEASE! '), agent(formatted), user('Okay!')] }, proposal).status)
      .toBe('confirmed');
    const variations = [question.replace('2:30', '230'), question.replace('2.5', '25'), question.replace('12-14', '1214'),
      question.replace('Friday', 'Thursday'), question.replace('book', 'cancel')];
    for (const readback of variations) {
      expect(evaluate(agent(readback), user('Sure'))).toEqual({ status: 'confirmation_required', reason: 'readback_missing' });
    }
  });

  it('needs both turns after preparation and confirmation as the latest direct exchange', () => {
    const earlier = [agent(question), user('Sure')];
    const previouslyAsked = { ...proposal, turnCount: earlier.length, transcriptDigest: preparedTranscriptDigest(earlier) };
    expect(evaluatePreparedConfirmation({ turns: earlier }, previouslyAsked)).toMatchObject({ status: 'confirmation_required' });
    expect(evaluate()).toEqual({ status: 'confirmation_required', reason: 'readback_missing' });
    expect(evaluate(user('Sure'))).toEqual({ status: 'confirmation_required', reason: 'readback_missing' });
    expect(evaluate(agent(question))).toEqual({ status: 'confirmation_required', reason: 'reply_missing' });
    expect(evaluate(agent(question), user('Sure'), agent('Do you have a few minutes?'), user('Okay')))
      .toEqual({ status: 'confirmation_required', reason: 'readback_missing' });
    expect(evaluate(agent(question), user('Yes'), user('If there is no fee.'))).toMatchObject({ status: 'confirmation_required' });
  });

  it('recognizes clipped, flagged and overlapping speech and accepts a fresh complete exchange', () => {
    const clipped = [agent('Would you like me to book a visit…'), user('Yeah')];
    expect(evaluate(...clipped)).toEqual({ status: 'confirmation_required', reason: 'readback_interrupted' });
    expect(evaluate(...clipped, agent(question), user('Go ahead.')).status).toBe('confirmed');
    const turns = [...prefix, agent(question), user('Sure')];
    expect(evaluatePreparedConfirmation({ turns, turnDelivery: [{}, { interrupted: true }, {}] }, proposal))
      .toEqual({ status: 'confirmation_required', reason: 'readback_interrupted' });
    expect(evaluatePreparedConfirmation({ turns, turnDelivery: [{}, { end: 12.5 }, { start: 12.3 }] }, proposal))
      .toEqual({ status: 'confirmation_required', reason: 'readback_interrupted' });
    for (const flag of [{ backchannel: true }, { interrupted: true }]) {
      expect(evaluatePreparedConfirmation({ turns, turnDelivery: [{}, {}, flag] }, proposal))
        .toEqual({ status: 'confirmation_required', reason: 'reply_interrupted' });
    }
  });

  it('withdraws on refusal or correction, even when followed by an apparent acceptance of the old details', () => {
    expect(evaluate(agent(question), user('No, thanks.'), agent(question), user('Yes')))
      .toEqual({ status: 'withdrawn', reason: 'action_refused' });
    expect(evaluate(agent(question), user('No, please don’t book it.'))).toEqual({ status: 'withdrawn', reason: 'action_refused' });
    expect(evaluate(agent(question), user('Nope.'))).toEqual({ status: 'withdrawn', reason: 'action_refused' });
    expect(evaluate(agent(question), user('Saturday instead?'))).toEqual({ status: 'withdrawn', reason: 'details_changed' });
    expect(evaluate(agent(question), user('I meant—'))).toEqual({ status: 'confirmation_required', reason: 'reply_unclear' });
    expect(evaluate(agent(question), user('Yes'), user('Actually, can we make it Saturday instead?'), agent(question), user('Sure')))
      .toEqual({ status: 'withdrawn', reason: 'details_changed' });
    expect(evaluate(agent('Is this your first visit?'), user('No'), agent(question), user('Okay')).status).toBe('confirmed');
    expect(evaluate(agent(question), user('Do not book it if it costs extra.')))
      .toEqual({ status: 'confirmation_required', reason: 'reply_unclear' });
  });

  it('rejects unavailable, shortened, and materially changed transcript bindings', () => {
    expect(evaluatePreparedConfirmation({}, proposal)).toEqual({ status: 'staff_review_required', reason: 'transcript_unavailable' });
    expect(evaluatePreparedConfirmation({ turns: prefix, turnDelivery: null }, proposal))
      .toEqual({ status: 'staff_review_required', reason: 'transcript_unavailable' });
    expect(evaluatePreparedConfirmation({ turns: [] }, proposal)).toEqual({ status: 'withdrawn', reason: 'transcript_shortened' });
    for (const first of [user('Thursday, please.'), agent(prefix[0]!.content)]) {
      expect(evaluatePreparedConfirmation({ turns: [first, agent(question), user('Yes')] }, proposal))
        .toEqual({ status: 'withdrawn', reason: 'transcript_prefix_mismatch' });
    }
  });

  it('verifies an existing token against the original transcript digest', () => {
    const prior = { ...proposal, transcriptDigest: digest(prefix) };
    expect(evaluatePreparedConfirmation({ turns: [...prefix, agent(question), user('Yes')] }, prior).status).toBe('confirmed');
    expect(evaluatePreparedConfirmation({ turns: [user('Friday please'), agent(question), user('Yes')] }, prior))
      .toEqual({ status: 'withdrawn', reason: 'transcript_prefix_mismatch' });
  });
});
