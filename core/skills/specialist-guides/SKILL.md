---
name: specialist-guides
description: "Short guides for specialist work: requirements, system design, API contracts, databases, integrations, web, mobile, testing, security, performance, operations and observability. Runs only when the user types /specialist-guides, or when a playbook or an agent brief names a guide."
disable-model-invocation: true
---

> Claude Code: estack skills are manual-only, so the `Skill` tool refuses them. To run another estack skill named here, read `${CLAUDE_PLUGIN_ROOT}/skills/<name>/SKILL.md` and follow it. Seats dispatch as `subagent_type: "{{estack:ns}}:<seat>"`.

# Specialist guides

What a specialist would insist on, one page per field. Read the one the work needs, and only that one. A guide is knowledge, not an agent: it goes to whoever does the work.

- **You do the work yourself:** read the guide first.
- **You send a seat:** name the guide's absolute path in the brief, beside `worker.md`.

| Guide | Read it for | Usual seat, when you send one |
|---|---|---|
| `guides/requirements.md` | Requirements, business rules, a PRD | none, the orchestrator writes these |
| `guides/system-design.md` | A change across services or teams | `{{estack:ns}}:estack-architect` |
| `guides/api-contract.md` | A surface others build against | `{{estack:ns}}:estack-architect` |
| `guides/database.md` | Schema changes, migrations, queries | `{{estack:ns}}:estack-architect` to design, `{{estack:ns}}:poteto-agent` to write |
| `guides/integration.md` | Adapters, queues, webhooks, outbound calls | `{{estack:ns}}:poteto-agent` |
| `guides/frontend.md` | Browser-side work | `{{estack:ns}}:poteto-agent` |
| `guides/mobile.md` | Apps already on devices | `{{estack:ns}}:poteto-agent` |
| `guides/testing.md` | Writing or judging tests | `{{estack:ns}}:poteto-agent` |
| `guides/security.md` | Auth, payments, personal data, secrets, new entry points | `{{estack:ns}}:estack-code-reviewer` |
| `guides/performance.md` | Measuring against a budget | `{{estack:ns}}:estack-verifier` |
| `guides/operations.md` | Pipelines, infrastructure, incidents | `{{estack:ns}}:poteto-agent` for config, `{{estack:ns}}:estack-verifier` in an incident |
| `guides/observability.md` | Logs, metrics, traces | `{{estack:ns}}:estack-verifier` |

Two rules hold whichever seat runs. The orchestrator alone decides what runs and in what order. Nobody approves their own work.
