# Retell staging setup

The eight [parameter schemas](retell-functions/) are generated from the backend validators. Run `npm run retell:schemas` under Node 24 from the backend directory to regenerate them. Configure the agent and its prompts in Retell.

1. Use an isolated staging backend with CONFIGURATION_ENVIRONMENT=sandbox and a disposable PostgreSQL database. Apply migrations there and verify /ready and /openapi.json.
2. Configure the tools on an unpublished voice agent with the tenant's voice and locale. Use the JSON filename stem as the exact function name and the corresponding hyphenated path below `/api/retell/`. Set each tool to POST and supply the tenant's tools credential in `x-api-key`. Use the signed envelope, leave Payload args only off, wait for results, and keep Flex Mode off.
3. Register the staging agent, tenant tools credential and dedicated inbound number through the existing operator APIs. Configure /api/webhooks/retell and the existing selected Google Calendar. Enable the verification SMS configuration and signed Twilio inbound/status webhooks only on the dedicated test sender.
4. Verify the empty startup request runs before the greeting, and that the startup result remains in the subagent's context. Test the exact confirmation wording and interruption metadata on real inbound calls. Verify that a pending response is spoken as pending and retried only with identical arguments.
5. Check the following request counts after startup with complete caller details and enabled capabilities.

| Scenario | Calls |
|---|---:|
| Hours, contact, address or listed service | 0 |
| Detailed FAQ, complete estimate or lead | 1 |
| New booking or private lookup from scratch | 2 |
| Estimate then booking, or cancellation from scratch | 3 |
| Move from scratch | 4 |

Exercise two unrelated published fixtures. Verify missing measurements, equivalent province names, coverage conflict, denied verification, expired grants, stale slots, interruptions, duplicate writes and provider timeouts. Inspect the actual Calendar and lead records for duplicates, and listen for internal identifiers or unsupported claims. Confirm provider receipts contain no verification text body. Check that Twilio STOP suppresses verification and that a verified START requires fresh signed consent.

## Coordinated cutover

Keep the incumbent deployed backend artifact and a copy of its matching agent available through staging. Drain incumbent calls and reconcile writes before switching the matched pair. Stop the incumbent outbound SMS worker before applying the direct-interface migration. It marks unsent appointment and staff notifications as suppressed, preserves recorded delivery outcomes and prevents further optional messages from entering the queue. Provider callbacks can still record the outcome of messages already submitted. Route inbound traffic to the updated agent once its startup and write flows pass staging.
