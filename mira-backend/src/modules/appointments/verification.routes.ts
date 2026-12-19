import { randomBytes } from 'node:crypto';
import { json, Router } from 'express';
import { z } from 'zod';
import type { AppointmentVerification } from './verification.js';

export const appointmentVerificationConfirmation = z.strictObject({
  challenge_id: z.uuid(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

function confirmationPage(nonce: string) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirm appointment verification</title>
<main>
  <h1>Confirm appointment verification</h1>
  <p>Confirm only if you requested this text during your current phone call.</p>
  <button type="button" disabled>Confirm verification</button>
  <p role="status" aria-live="polite"></p>
  <noscript>Enable JavaScript to confirm, or ask for staff assistance on the call.</noscript>
</main>
<script nonce="${nonce}">
  const [challengeId, token] = location.hash.slice(1).split('.');
  const button = document.querySelector('button');
  const status = document.querySelector('[role=status]');
  const unavailable = 'We could not verify this link. Return to your call for assistance.';
  history.replaceState(null, '', location.pathname);
  if (!challengeId || !token) {
    status.textContent = unavailable;
  } else {
    button.disabled = false;
    button.addEventListener('click', async () => {
      button.disabled = true;
      status.textContent = 'Confirming…';
      try {
        const response = await fetch(location.pathname, {
          method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challenge_id: challengeId, token }),
        });
        if (response.ok) {
          status.textContent = 'Verification complete. Return to your call.';
          return;
        }
      } catch { /* The caller can retry or ask for staff assistance. */ }
      status.textContent = unavailable;
      button.disabled = false;
    });
  }
</script>
</html>`;
}

export function appointmentVerificationRoutes(verification: AppointmentVerification) {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  router.get('/', (_req, res) => {
    const nonce = randomBytes(18).toString('base64');
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    res.type('html').send(confirmationPage(nonce));
  });
  router.post('/', json({ limit: '1kb' }), async (req, res) => {
    const input = appointmentVerificationConfirmation.safeParse(req.body);
    const verified = input.success && await verification.complete(input.data.challenge_id, input.data.token);
    res.status(verified ? 200 : 400).json({ verified });
  });
  return router;
}
