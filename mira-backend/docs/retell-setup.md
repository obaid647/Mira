# Retell staging setup

Run npm run retell:schemas under Node 24 from the backend directory. The command generates the eight [parameter schemas](retell-functions/) and a [Conversation Flow draft](retell-flow-draft.json) from the backend validators and [receptionist prompt](retell-agent-prompt.md).

1. Use an isolated staging backend with CONFIGURATION_ENVIRONMENT=sandbox and a disposable PostgreSQL database. Apply migrations there and verify /ready and /openapi.json.
2. Load the draft as the payload for creating a Retell Conversation Flow. Replace the placeholder HTTPS origin and set each tool's x-api-key privately for that tenant. Bind the flow to an unpublished voice agent with the tenant's configured voice and locale. Use the signed envelope, leave Payload args only off, wait for results, and keep Flex Mode off.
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

Keep the incumbent deployed backend artifact and unpublished copy of its matching flow available until the staging draft passes. Drain incumbent calls and reconcile writes before switching the matched pair. Stop the incumbent outbound SMS worker before applying the direct-interface migration. It marks unsent appointment and staff notifications as suppressed, preserves recorded delivery outcomes and prevents further optional messages from entering the queue. Provider callbacks can still record the outcome of messages already submitted.
