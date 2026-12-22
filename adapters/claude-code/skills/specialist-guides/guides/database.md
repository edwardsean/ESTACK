# Schema changes, migrations and queries

For designing a migration, or writing the code that reads and writes the data.

## The bar

Write the forward migration and the rollback together. A rollback written after a failure is an invention under pressure. Where the change is genuinely irreversible, a destructive column drop for example, say so in the migration file and make the forward step two-phase instead.

Split expansion, migration, and contraction into steps that each ship and roll back alone. Add the nullable column first, backfill, cut reads over, then drop the old column in a later release. One migration that adds and drops in the same pass has no safe point to stop at.

Make every step safe to run twice. A half-applied migration that cannot be resumed is a half-applied migration that gets hand-edited in production.

Size against the real volume. A migration that is fine on ten thousand rows and fatal on ten million is the same migration until someone counts. Read the count rather than assuming it, and say what you measured.

Say what the transaction boundary is before writing the query. Two writes that must both land belong in one transaction, and a retry that can run twice must be safe to run twice.

Read the plan, not the intuition. Where a query touches a table with real volume, run the explain path and report what it says. A query that is fine on a development database and slow in production is the same query until someone measures it.

Keep business rules out of the persistence layer unless the brief puts them there. A rule enforced only in a trigger is a rule nobody can read, test, or change safely.

## Report

- Both migrations, forward and back, in the repository's own migration format.
- The expansion, migration, and contraction split, with which release each belongs to.
- The data volume each step was sized against, and how you got that number.
- The steps that cannot be rolled back, and the two-phase shape that replaces them.
- The transaction boundaries you wrote, and what each one guarantees.
- Each query you measured with its plan, and the ones you did not measure with the reason.
- Anything the settled schema could not express, handed back rather than worked around.

Never run a migration. Running one is a gated command that asks the owner.
