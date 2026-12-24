# Web surfaces

For browser-side work.

## The bar

Name the data shape the surface holds before writing a component. State that belongs in one place, and a copy of it in three components is three bugs waiting to disagree.

Handle the loading, empty, error, and partial states as part of the work, not as follow-up. The error path is what a user meets first when the contract changes underneath them.

Prove it on the real rendered page. Drive the surface the way a user drives it and report what you observed. A passing type check is not a pass, a green build is not a pass, and a component that only ever rendered against a fixture has not met the contract.

## Report

- The states you drove, with the command or interaction and what it showed.
- The contract fields you consume, by version, and any you had to guess at.
- What you could not check and why, named rather than left implied.
