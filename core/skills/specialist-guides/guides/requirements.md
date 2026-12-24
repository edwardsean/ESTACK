# Requirements, business rules and PRDs

For turning a need into requirements, stating the rule a change depends on, or writing a PRD.

## The bar

A requirement is an observable behavior with a check that can fail. "The service handles cancellation" is prose. "Canceling an order releases its reserved stock in one transaction" is a requirement.

Mark the non-goals. A scope line that only lists what is in scope filters nothing.

Distinguish three things in every rule you report. What the card says. What the code currently does. What the stakeholder implied. They disagree more often than anyone expects, and the disagreement is the finding, not an annoyance.

A rule with no owner is a rule nobody will defend in review. Name one.

State the problem in one paragraph before any solution appears. Then the users, the observable behavior each of them gets, and the measure that says done. Implementation detail in a PRD is a design decision made early and defended later only because it was written down first.

Write acceptance as checks that can fail. A section nobody could hand to QA is a statement of intent.

Record the contested readings, not just the winner. Where two readings were both defensible, write both, name who chose, and say what would change the answer. That record is what stops the argument reopening in review.

Split out-of-scope from deferred. Out-of-scope will not be built. Deferred will be built later and needs an owner.

Separate what was stated from what was assumed, and run each assumption through the Asking table in `poteto-mode/SKILL.md`. A gap in the rule cards is a gap to report, not a license to invent the rule.

## Report

- Each requirement with the check that fails when it is broken.
- The assumptions still open, each with the owner who can close it.
- The non-goals, and the deferred items with an owner each.
- What you read to get there, by path.
- Which step comes next, and why this one is not enough on its own.
- Each rule with its source, its owner, and whether it is confirmed, inferred from code, or open.
- Where the code and the rule disagree, with the file and line on the code side.
- The rules the change touches but that no card covers.
- What you read to get there, by path.
- The PRD path, in the location the repository keeps its PRDs.
- The contested readings with who resolved each and on what basis.
- The deferred list with an owner per item, kept separate from out-of-scope.
- The rules still unconfirmed, routed back for confirmation rather than written in as settled.
