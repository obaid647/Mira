import { describe, expect, it } from 'vitest';
import { smsConsentEvidence } from '../src/modules/appointments/sms-consent.js';
import type { CallContext } from '../src/types/domain.js';

const question = 'May I send a verification text to the number ending in 0123?';
const exchange = (answer = 'Yes', prompt = question): CallContext => ({
  callId: 'call-1', agentId: 'agent-1',
  turns: [{ role: 'agent', content: prompt }, { role: 'user', content: answer }],
});

describe('Signed SMS verification consent', () => {
  it('binds explicit consent to the verification question and recipient', () => {
    expect(smsConsentEvidence(exchange(), question)).toBeDefined();
    expect(smsConsentEvidence(exchange('Yes', question.replace('0123', '0124')), question)).toBeUndefined();
    expect(smsConsentEvidence(exchange('Yes', 'Should I move the visit?'), question)).toBeUndefined();
  });

  it.each(['No', 'Yes, but use my other number', 'Yes?', 'Yes...', 'Sounds good', 'What will that cost?'])(
    'rejects a refusal, correction or uncertain reply: %s', reply => {
      expect(smsConsentEvidence(exchange(reply), question)).toBeUndefined();
    });

  it('requires fresh confirmation after interruption, overlap, backchannel or a new exchange', () => {
    for (const turnDelivery of [null, [{ interrupted: true }, {}], [{}, { backchannel: true }], [{ end: 9 }, { start: 8 }]]) {
      expect(smsConsentEvidence({ ...exchange(), turnDelivery }, question)).toBeUndefined();
    }
    const context = exchange();
    context.turns!.push({ role: 'user', content: 'Actually, please don’t text me' });
    expect(smsConsentEvidence(context, question)).toBeUndefined();
    context.turns!.push(...exchange('Yes, please!').turns!);
    expect(smsConsentEvidence(context, question)).toBeDefined();
  });

  it('accepts grouping while preserving the recipient digits', () => {
    expect(smsConsentEvidence(exchange('Yes, please!', question.replace('0123', '01-23')), question)).toBeDefined();
  });
});
