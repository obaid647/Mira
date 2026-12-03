# Business-specific Google Calendar authorization

Each business connects a different Google account and chooses its own writable calendar. Connections are stored in PostgreSQL; runtime credentials are never read from a shared environment refresh token or local OAuth file.

## Application configuration

1. Enable Google Calendar API in the Google Cloud project. Configure consent and add both test accounts when using an external app in Testing.
2. Create a Web application OAuth client. Register the backend's exact callback URL: `http://localhost:3000/api/oauth/google/callback` locally or `https://<API_HOST>/api/oauth/google/callback` when hosted. Set `GOOGLE_REDIRECT_URI` to that same URL. Hosted production requires HTTPS.
3. Configure `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_TOKEN_ENCRYPTION_KEYS` and `GOOGLE_TOKEN_ACTIVE_KEY_ID` together. The keyring is a JSON object mapping key IDs to base64-encoded random 32-byte secrets; set the active ID to one of its keys. Generate keys with a cryptographically secure secrets manager. Keep the keyring outside the database and source control.
4. Configure the operator secret and database. Apply migrations and start the backend. Manually provision the business using [the operator API](multi-tenancy.md).

Only OAuth client credentials and encryption keys are shared application configuration. Google account identity, calendar selection and refresh tokens belong to individual businesses.

## Connect and select a calendar

Use `x-operator-key` or that business's `management` credential in `x-api-key`. A receptionist `tools` credential cannot manage Google connections.

1. POST `/api/businesses/:businessId/google-calendar/connect`. Open the returned private `authorization_url` within ten minutes. Alternatively, run `npm run google:authorize -- --business <business-id>` against the running API. Set `MIRA_API_ORIGIN` for a remote API; the helper only prints the single-use authorization URL and never stores tokens.
2. Sign in to the dedicated business account and grant all requested Calendar permissions. The callback atomically consumes state, checks its business/issuer/version binding and PKCE verifier, verifies the Google identity, and encrypts the refresh token. Invalid, expired, superseded, replayed and revoked-issuer links fail safely. A failed exchange requires starting again.
3. GET `/api/businesses/:businessId/google-calendar/calendars`. Follow `nextPageToken` using `?page_token=...`. Only calendars with writer/owner access are returned.
4. PUT `/api/businesses/:businessId/google-calendar/calendar` with `{ "calendar_id": "<chosen-id>" }`. `primary` is resolved to a canonical calendar ID before persistence. Another business cannot select that account or calendar.
5. GET `/api/businesses/:businessId/google-calendar` to inspect sanitized status. A new connection has `NOT_SELECTED` status until selection; bookings require `CONNECTED`.
6. Run `npm run providers:check -- --business <business-id>`. FreeBusy success does not prove event creation; follow the live acceptance guide.

The scopes are `openid`, `email`, `calendar.events`, `calendar.events.freebusy` and `calendar.calendarlist.readonly` (Calendar scopes use the `https://www.googleapis.com/auth/` prefix). Access tokens remain in memory. Stored refresh tokens use AES-256-GCM with fresh nonces and authenticated business/connection identity. The callback and credential responses are not cached; request logs exclude callback queries and provider errors.

## Reconnect, disconnect and recover

Reconnect with the same POST `/connect` flow. A working connection is left intact if consent fails or required grants are missing. An existing refresh token can be reused only for the same verified account and a working connection. An invalid or revoked token requires fresh offline consent. The selected calendar is retained only if the same account still has write access. Revoked credentials surface as `REAUTH_REQUIRED`; no unavailable calendar returns fabricated slots.

Calendar/account changes are rejected while `PREPARED` or `INSERTING` bookings remain unresolved. Reconcile first using `npm run bookings:reconcile -- --business <business-id>`. A disconnect may pause recovery; reconnect the original account/calendar to resume. Changes never migrate old calendar events or confirmed appointments.

DELETE `/api/businesses/:businessId/google-calendar` immediately disables booking and outstanding OAuth links, then revokes the Google grant and deletes the encrypted refresh token. Revocation failure returns `GOOGLE_REVOCATION_PENDING`; access stays disabled and the encrypted token is retained only so a repeat DELETE can finish revocation. Reconnection is blocked until that succeeds. A disconnected record retains its account/calendar identity to preserve ownership until a deliberate configuration change.

For encryption-key rotation, retain old keys while adding a new active key. Reconnect each business to rewrite its refresh token under the active key, allow pending ten-minute OAuth links to expire, and confirm every persisted envelope uses the new ID before retiring old keys. Removing a key prematurely makes its ciphertext unreadable.

## Google-specific operational limits

External apps in Testing can issue seven-day refresh tokens for these scopes. Production rollout may require Google's OAuth verification. Revoking a Google grant can invalidate other grants for the same Google account/project, which is why this phase requires separate business Google accounts. Use a dedicated calendar with Mira as its only automated booking writer.

References: [OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server), [Calendar authorization](https://developers.google.com/workspace/calendar/api/auth), [Calendar listing](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList/list), [FreeBusy](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query).
