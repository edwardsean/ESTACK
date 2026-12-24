# Delivery pipeline

Read this on the full path when work heads past a green test run toward production. Paths in this file are relative to the poteto-mode skill folder, the folder that holds `SKILL.md`, not to this file. "This file" in the sections below means `SKILL.md`.

Work is not done when the code is written. These fourteen steps are the path from an implementation to a change running in production, and the chain playbooks hand off here rather than ending at a green test run.

A step that fails loops back to implementation or to investigation. It is never retried in place, and a step is never dropped because the one before it ran long.

1. **Implementation.** One author, you or a `{{estack:ns}}:poteto-agent`, writes the change against a fixed contract, in its own worktree.
2. **Unit.** The service's own suite passes, and the new behavior has a case that fails without it.
3. **Integration.** The seams hold, per **Integration testing**. A stub that always succeeds is not this step.
4. **Contract.** Each side implements the version it said it implements. Where the contract and the implementation disagree, one of them is wrong, and the contract is the thing that gets fixed.
5. **End to end.** The real flow, driven the way a user drives it, against the real artifact. The bar here is **principle-prove-it-works**, not "it compiles".
6. **Security scans.** The repository's own scanners run, plus **Security assessment** where the governance policy requires it, with findings classified by exploitability and blast radius rather than by label.
7. **Agent code review.** `{{estack:ns}}:estack-code-reviewer` reads the diff. It is never the author of it, and its findings come back as blocking, advisory, or wrong. In an estack repository it records the task's `review` step for exactly the commit it read, and code changed after that is read again.
8. **Independent verification.** `{{estack:ns}}:estack-verifier` re-runs the claims instead of restating them. A seat that wrote the change does not prove it.
9. **Open the PR.** The **Opening a PR** playbook. A branch whose verify passed on its head is pushed and its PR opened without a prompt; anything else the gate denies or asks a human about. Either way the push gets named in one line before the command runs, and nothing goes into the default branch except through the PR.
10. **Babysit.** The **Babysit** playbook tracks review and CI. It never merges, and neither does this section.
11. **Human merge gate.** A person merges. Branch protection and required reviewers are platform-enforced and out of this plugin's reach, which is why the gate sits here rather than in a hook.
12. **Ship.** The **Shipping** playbook sequences the landing under explicit authorization. No authorization, no ship.
13. **Deployment gate.** Deploy-class commands prompt a human. A refusal is an answer, so it gets reported and that line of work stops instead of getting rephrased.
14. **Production monitoring.** `{{estack:ns}}:estack-verifier`, its brief naming the specialist guide `../specialist-guides/guides/observability.md`, watches the measure named at release time, and a regression routes to **Production incident management** rather than to a retry.

Steps 1 to 8 are this run's own responsibility and finish before anyone outside it sees the work. Steps 9 to 14 cross into shared systems, and every one of them has a human in it.

**The protected boundary.** Agent credentials cannot merge to a protected branch and cannot approve a deployment. Nothing in this plugin changes that, and nothing here pretends otherwise. Where a step above says a gate fires, the gate is a prompt to a human who holds the authority. Where it says a human merges or authorizes, that is a person, not a seat reporting that it asked.
