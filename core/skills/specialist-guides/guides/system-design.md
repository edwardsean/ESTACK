# Design across services

For a change that crosses a service or team boundary. Read `api-contract.md` too when a contract moves, and `database.md` when the data model moves.

## The bar

Trace every system the change touches before drawing anything. Read the service catalog and the ownership map in the knowledge index. A design that covers only the service you were pointed at is how a cross-service feature becomes three half-integrations.

Sketch two genuinely different shapes, not one shape and a strawman. Name the failure mode each survives well and the one it survives badly. Then pick against the constraints that actually bind, which are ownership boundaries, data gravity, and what the team can operate, not what is newest.

Where the design implies a contract two teams build against, say so and hand that boundary back rather than fixing it inline. Where it implies a schema change, say so and hand back the migration and its rollback as a separate step.

Record the decision as an ADR and add its path to the knowledge index. A design that lives only in a chat gets rediscovered wrongly.

## Report

- The chosen shape, with the data shape named first and the owner of each piece of state.
- The rejected shape and the one fact that decided it.
- Every boundary that now needs a fixed contract, and every one that needs a migration.
- The ADR path, and the ownership or platform constraint each decision was checked against.
