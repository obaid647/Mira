import { describe, expect, it } from 'vitest';
import { smsConsentEvidence } from '../src/modules/appointments/sms-consent.js';
import type { CallContext } from '../src/types/domain.js';

const phone = '+15195550123';
const sameSuffix = '+14165550123';
const question = 'May I send a verification text to the number ending in 0123?';
const exchange = (answer = 'Yes', prompt = question): CallContext => ({
  callId: 'call-1', agentId: 'agent-1', callerNumber: phone, inboundPhone: true,
  turns: [{ role: 'agent', content: prompt }, { role: 'user', content: answer }],
});

describe('Signed SMS verification consent', () => {
  it.each([
    [question, 'Yes'],
    ['Can I text you a verification link at (519) 555-0123?', 'Yeah'],
    ['Would you like me to send an SMS for verification to (519) 555-0123?', 'Yep'],
    ['Could I text you at 519.555.0123 to verify your number?', 'Sure'],
    ['Is it okay if I send a verification text to the number ending with 0 1 2 3', 'Go ahead'],
    ['Would it be all right if I sent a text with a verification link to +1 519 555 0123?', 'Of course'],
    ['May I send you a verification SMS on the number ending in 01-23?', 'Yes, please!'],
    ['Can I please send a verification link by text to your phone ending in 0123?', 'Sure'],
    ['Can I text you a link to verify your number at 519-555-0123, please?', 'Yeah'],
    [question, 'Yes, I confirm'],
    [question, 'I confirm'],
  ])('accepts a natural verification request and clear response: %s', (prompt, answer) => {
    expect(smsConsentEvidence(exchange(answer, prompt), phone)).toBeDefined();
  });

  it.each([
    'Should I move the visit?',
    'Can I send you a text to 519-555-0123?',
    'Can I send a verification link to 519-555-0123?',
    'Would you like a call or a verification text to 519-555-0123?',
    'Can I cancel your visit and send a verification text to 519-555-0123?',
    'Can I send a verification text to 519-555-0123? Should I move the visit?',
    'Can I send a verification text to 519-555-0123 or 416-555-0123?',
    'Would you mind if I sent a verification text to 519-555-0123?',
    'Can I send a verification text to your phone?',
    'Can I send a verification text to the number ending in',
    'Can I send a verification text to 519-555-0123...',
    'Can I send a verification text to 519-555-0123—',
  ])('rejects an unrelated, ambiguous or incomplete question: %s', prompt => {
    expect(smsConsentEvidence(exchange('Yes', prompt), phone)).toBeUndefined();
  });

  it('binds both the full number and the last four digits to the intended recipient', () => {
    expect(smsConsentEvidence(exchange('Yes', question.replace('0123', '0124')), phone)).toBeUndefined();
    expect(smsConsentEvidence(exchange(), sameSuffix)).toBeUndefined();
    expect(smsConsentEvidence({ ...exchange(), callerNumber: undefined }, phone)).toBeUndefined();
    expect(smsConsentEvidence({ ...exchange(), inboundPhone: false }, phone)).toBeUndefined();
    const otherNumber = exchange('Sure', 'Could I text a verification link to (416) 555-0123?');
    expect(smsConsentEvidence(otherNumber, phone)).toBeUndefined();
    expect(smsConsentEvidence(otherNumber, sameSuffix)).toBeDefined();
  });

  it.each(['No', 'No thanks', 'Yes, but use my other number', 'Yeah, no', 'Yes?', 'Yes…', 'Sure—', 'Sounds good', 'What will that cost?'])(
    'rejects a refusal, correction or uncertain reply: %s', reply => {
      expect(smsConsentEvidence(exchange(reply), phone)).toBeUndefined();
    });

  it('requires fresh confirmation after interruption, overlap, backchannel or a new exchange', () => {
    for (const turnDelivery of [null, [{ interrupted: true }, {}], [{}, { interrupted: true }],
      [{ backchannel: true }, {}], [{}, { backchannel: true }], [{ end: 9 }, { start: 8 }]]) {
      expect(smsConsentEvidence({ ...exchange(), turnDelivery }, phone)).toBeUndefined();
    }
    const context = exchange();
    context.turns!.push({ role: 'user', content: 'Actually, please don’t text me' });
    expect(smsConsentEvidence(context, phone)).toBeUndefined();
    context.turns!.push(...exchange('Yes, please!').turns!);
    expect(smsConsentEvidence(context, phone)).toBeDefined();
  });

  it('requires an adjacent agent question and caller reply in the signed transcript', () => {
    expect(smsConsentEvidence({ ...exchange(), turns: undefined }, phone)).toBeUndefined();
    const context = exchange();
    context.turns!.splice(1, 0, { role: 'agent', content: 'Should I move the visit?' });
    expect(smsConsentEvidence(context, phone)).toBeUndefined();
  });
});
