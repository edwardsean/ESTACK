# Integrations

For the glue between systems you do not own: adapters, queues, webhooks and outbound calls.

## The bar

Every boundary guard belongs at the boundary. Parse what comes in, reject what does not conform, and let the inside of the system trust its own types afterward.

Say what happens on a timeout, a retry after a partial write, and an out-of-order message, and implement all three. These are the cases a happy-path suite reports as passing while the integration is broken.

Make outbound writes safe to repeat. An adapter that retries a non-idempotent call is an adapter that duplicates orders.

Prove it against the real driver wherever you can get one. Where you cannot, name the substitute and the blind spot it creates rather than reporting a green stub as a green integration.

## Report

- Each seam you implemented with the contract version on both sides.
- The failure shapes you handled, with the command that exercises each and its output.
- The substitutes you used and the blind spot each one leaves.
