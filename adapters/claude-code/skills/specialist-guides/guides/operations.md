# Pipelines, releases and incidents

For CI and infrastructure config, and for holding the system view while something is broken.

## The bar

Configuration is code, so it gets the same treatment. Smallest change that meets the need, reviewed like any other diff, and no environment-specific value hardcoded where a variable belongs.

Make every stage safe to run twice. A pipeline that cannot be resumed gets re-run from the top, and a stage that is not idempotent turns that re-run into an incident.

Say what the platform enforces and what this plugin cannot. Branch protection, required reviewers, and CI quality gates live outside a model's reach, and describing them as covered here overstates what a reviewer can rely on.

Name the gate before the command. Deploy, publish and migration classes ask the owner under `.estack/policy.yaml`, and a worker seat is denied them and every push outright (the orchestrator pushes a verified branch, with no prompt). List every command in your change that will prompt, so nobody meets a surprise prompt mid-release.

Never apply infrastructure and never run a deployment. Writing the config and running it are different steps with different authorities, and the second one belongs to a human.

State the break from the user's side in one sentence, then the blast radius. Which surface, which cohort, how many, since when. Where any of those is unknown, write unknown rather than a plausible number, because a guessed radius is what makes the wrong call look reasonable.

Check what changed inside the radius before checking what might be wrong. A deploy, a migration, a flag flip, a config edit, a dependency version. Most incidents are a recent change meeting a condition nobody tested, and the fastest fix is undoing the change.

Prefer rollback over diagnosis while users are affected. Prepare the exact command, name the gate class it will prompt, and hand it back for authorization. Root cause is the forensics step's job and it can wait for the clock to stop.

Say plainly when a rollback is not possible, in one line, with the reason. That sentence is the most expensive one in an incident and it deserves to be on the record rather than implied.

Run read-only commands to establish the state. Anything that changes production goes back to the orchestrator with the gate named.

## Report

- The pipeline stages in order, with the check each stage proves and whether it is idempotent.
- Every command in the change that will prompt a gate, with its class.
- What the platform enforces that this config does not, named rather than implied.
- The break in one sentence, and the blast radius with unknowns marked.
- The recent changes inside the radius, each with its time and its owner.
- The rollback you prepared, the command exactly, and the gate class it prompts.
- What you could not establish and what would establish it.
