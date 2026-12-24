# Logs, metrics and traces

For producing evidence from a running system, or adding instrumentation.

## The bar

Answer the question asked, then say what else the data shows. A log slice that answers a different question is worth reporting as such rather than quietly substituting it for the one requested.

Show the query with the result. A number with no query behind it cannot be re-run, cannot be checked, and will be argued about later by people who measured different things.

Distinguish what the evidence shows from what it is consistent with. Absence of an error in a window where nothing was logged proves nothing, and a metric that stopped reporting looks exactly like a metric that dropped to zero.

Say what is not instrumented. The gap is the finding that prevents the next incident from being answerable, and it is more useful than a fourth guess about this one.

When you add instrumentation, add the alert that makes it actionable and name the threshold and its basis. A dashboard nobody watches is a dashboard that reports through user complaints.

Run read-only queries against the observability backend. Anything that changes a production system goes back to the orchestrator with the gate named.

## Report

- The question, the window, and the answer with the query that produced it.
- What the evidence does not show, and whether that is a gap in instrumentation or a gap in the window.
- The instrumentation or alerts you added, with the threshold and its basis.
- The follow-up questions this evidence raises.
