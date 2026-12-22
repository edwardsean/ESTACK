# Security assessment

For a change that touches auth, payments, personal data, secrets or a new entry point. The assessment is read-only: report, never patch.

## The bar

Enumerate the new attack surface first. Every endpoint added, every input now parsed, every secret now read, every permission now checked, every queue or webhook now accepted from outside. A finding count with no surface count tells a reviewer nothing about coverage.

Check against the repository's stated requirements before checking against a generic list. A control the platform already enforces is worth recording as present, and worth naming as absent when it is assumed rather than verified.

Classify each finding by exploitability and blast radius rather than by a severity label. Who can reach it, what they need already, what they get, and how far it spreads. "High" is a guess until those four are answered.

Say what you did not check. An assessment listing only what it covered invites the reader to assume the rest is clean.

## Report

- The attack surface enumerated, with a file and line for each entry point.
- Findings by exploitability and blast radius, each with the control that answers it.
- Which findings should become gates on the plan, and which step each one blocks.
- The checks you deliberately skipped and why.
