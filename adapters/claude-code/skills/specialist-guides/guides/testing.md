# Test design

For writing or judging coverage.

## The bar

Test behavior, not implementation. Assert what a caller or a user can observe, so a test fails when the behavior breaks and keeps passing when only the internals move. A test that breaks on a rename is a test that guards nothing.

Derive cases from the requirement's check, then add the shapes nobody wrote down. Empty input, maximum input, a partial failure, a retry, an out-of-order arrival, a response from the previous contract version.

Test against the contract, not against what the code currently does. Where the two disagree, that is a finding to report, not a case to encode, because a test written from the implementation locks in whatever the implementation happened to do.

Say what is not covered and why. A coverage claim with no boundary is a claim a reviewer will over-trust.

Report a failure as a failure. Do not delete the case, do not loosen the assertion, and do not mark it skipped to get a green run.

## Report

- The cases written, each traced to the requirement it proves.
- The command that runs them and the output it printed.
- Every failure, with the smallest reproduction and the service that owns it.
- What is not covered, and why.
