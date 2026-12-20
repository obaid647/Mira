import { describe, expect, it } from 'vitest';
import { confirmationEvidence } from '../src/modules/appointments/confirmation.js';
import type { CallContext } from '../src/types/domain.js';

const question = 'Should I move the visit from Monday at 2:30 PM to Friday at 4:00 PM?';
const exchange = (answer = 'Sounds good', prompt = question): CallContext => ({
  callId: 'call-1', agentId: 'agent-1',
  turns: [{ role: 'agent', content: prompt }, { role: 'user', content: answer }],
});

describe('Signed direct confirmation', () => {
  it('checks the complete action with natural assent and preserves exact times', () => {
    expect(confirmationEvidence(exchange(), question)).toBeDefined();
    expect(confirmationEvidence(exchange('Yes', question.replace('4:00', '4:30')), question)).toBeUndefined();
    expect(confirmationEvidence(exchange('Yes', 'Should I move the visit?'), question)).toBeUndefined();
  });

  it.each(['No', 'Yes, but make it Saturday', 'Yes?', 'Yes...', 'Okay if the fee is waived', 'What will that cost?'])(
    'rejects a refusal, correction or uncertain reply: %s', reply => {
      expect(confirmationEvidence(exchange(reply), question)).toBeUndefined();
    });

  it('requires fresh confirmation after interruption, overlap, backchannel or a new exchange', () => {
    for (const turnDelivery of [null, [{ interrupted: true }, {}], [{}, { backchannel: true }], [{ end: 9 }, { start: 8 }]]) {
      expect(confirmationEvidence({ ...exchange(), turnDelivery }, question)).toBeUndefined();
    }
    const context = exchange();
    context.turns!.push({ role: 'user', content: 'Actually, Friday at 5 instead' });
    expect(confirmationEvidence(context, question)).toBeUndefined();
    context.turns!.push(...exchange('Yes').turns!);
    expect(confirmationEvidence(context, question)).toBeDefined();
  });

  it('requires explicitly affirmative SMS consent', () => {
    expect(confirmationEvidence(exchange('Sounds good'), question, true)).toBeUndefined();
    expect(confirmationEvidence(exchange('Yes, please!'), question, true)).toBeDefined();
  });

  it('accepts phone punctuation while preserving the exact confirmed digits', () => {
    const callback = 'Should I save a callback request on +15195550123?';
    expect(confirmationEvidence(exchange('Yes', 'Should I save a callback request on 1 (519) 555-0123?'), callback)).toBeDefined();
    expect(confirmationEvidence(exchange('Yes', 'Should I save a callback request on 1 (519) 558-0123?'), callback)).toBeUndefined();
  });
});
