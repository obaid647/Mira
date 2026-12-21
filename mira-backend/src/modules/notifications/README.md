# Verification SMS

Mira sends a verification link only when the final signed exchange contains a complete request to send a verification text to the intended recipient and a direct affirmative reply. The backend checks sender suppression and existing tenant withdrawals before submission. Twilio inbound STOP and verified START update sender-recipient suppression across tenants that share a sender. A provider opt-out error also establishes suppression.

The signed status webhook records provider delivery events. Verification receipts carry the provider ID and outcome, with an empty body so the private link is never stored in the delivery record. The operator notification API can still read audit history.
