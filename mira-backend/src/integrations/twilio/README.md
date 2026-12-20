# Twilio verification SMS

Configure the existing Twilio sender, account credentials, public webhook origin, and verification origin. Twilio sends signed form requests to /api/webhooks/twilio/inbound and /api/webhooks/twilio/status. Mira uses the sender only for consented appointment verification. STOP and START are handled at the sender level and signed provider receipts are retained.
