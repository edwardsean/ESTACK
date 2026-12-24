import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { openDb } from "./db";
import { findRepo, type Repo } from "./repo";
import { DEFAULT_REVIEW_PATHS } from "./review-paths";
import { EngineError, STEP_EVIDENCE } from "./types";

export interface Policy {
  /** auto_when_verified: actions that run without asking on the commit a passing verify tested, denied on any other (spec 17.6). */
  actions: { auto: string[]; ask: string[]; deny: string[]; auto_when_verified: string[] };
  patterns: Record<string, string[]>;
  task_types: Record<string, string[]>;
  protected_paths: string[];
  exempt_paths: string[];
  /** Files whose change needs a review by another agent before the task closes (spec 21); all of them by default. */
  review_paths: string[];
  commands: { test?: string; verify?: string; worktree_setup?: string };
  handover: { threshold: number; window_tokens: number };
  code_map: { enabled: boolean; exclude: string[] };
  claims: { exempt: string[] };
}

const DEFAULT_CLAIMS_EXEMPT = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb",
  "Cargo.lock", "poetry.lock", "uv.lock", "go.sum", "Gemfile.lock", "composer.lock"];

const strings = z.array(z.string());
const PolicySchema = z.object({
  actions: z.object({ auto: strings, ask: strings, deny: strings, auto_when_verified: strings.default([]) }),
  patterns: z.record(z.string(), strings).default({}),
  task_types: z.record(z.string(), strings.superRefine((steps, ctx) => {
    for (const s of steps) {
      if (!Object.hasOwn(STEP_EVIDENCE, s)) ctx.addIssue({ code: "custom", message: `unknown step "${s}"` });
    }
  })),
  protected_paths: strings.default([]),
  exempt_paths: strings.default([]),
  review_paths: strings.default(DEFAULT_REVIEW_PATHS),
  commands: z.object({ test: z.string().optional(), verify: z.string().optional(), worktree_setup: z.string().optional() }).default({}),
  handover: z.object({
    threshold: z.number().gt(0).max(1).default(0.5),
    window_tokens: z.number().int().positive().default(1000000),
  }).default({ threshold: 0.5, window_tokens: 1000000 }),
  code_map: z.object({ enabled: z.boolean().default(false), exclude: strings.default([]) }).default({ enabled: false, exclude: [] }),
  claims: z.object({ exempt: strings.default(DEFAULT_CLAIMS_EXEMPT) }).default({ exempt: DEFAULT_CLAIMS_EXEMPT }),
});

export function parsePolicy(yamlText: string): Policy {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (e) {
    throw new EngineError("POLICY_INVALID", `policy.yaml is not valid YAML: ${(e as Error).message}`);
  }
  const r = PolicySchema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new EngineError("POLICY_INVALID", `invalid policy.yaml: ${msg}`);
  }
  const policy = r.data as Policy;
  // A policy written before the quick type (amendment 5) gets it, as an older one gets an empty auto_when_verified.
  if (!Object.hasOwn(policy.task_types, "quick")) policy.task_types.quick = ["verify", "pr"];
  return policy;
}

export function loadPolicy(repo: Repo): Policy {
  if (!repo.optedIn) throw new EngineError("NOT_OPTED_IN", "not an estack repository: run /estack:setup");
  return parsePolicy(readFileSync(join(repo.estackDir, "policy.yaml"), "utf8"));
}

export function defaultPolicyYaml(opts: { codeMap: boolean; exclude: string[] }): string {
  return `
# .estack/policy.yaml
actions:
  auto:  [read, edit_in_task_worktree, run_tests, lint, commit, open_draft_pr]
  ask:   [merge, deploy, publish, db_migration, delete_outside_repo, send_message]
  deny:  [force_push_protected, edit_secrets, disable_hooks]
  auto_when_verified: [git_push]   # runs without asking on the commit verify passed on; denied on any other
patterns:                 # how shell commands map to actions
  git_push:      ["git push*", "gh pr create*"]
  merge:         ["gh pr merge*", "gh api *pulls/*/merge*"]
  deploy:        ["npm run deploy*", "pnpm run deploy*", "yarn deploy*", "vercel --prod*", "vercel deploy*", "fly deploy*", "flyctl deploy*", "kubectl apply*", "kubectl delete*", "kubectl rollout*", "terraform apply*", "terraform destroy*", "helm install*", "helm upgrade*", "helm uninstall*", "gh workflow run*", "gh release create*", "gh api *dispatches*", "docker push*", "wrangler deploy*", "wrangler publish*", "wrangler pages deploy*", "netlify deploy*", "netlify-cli deploy*", "firebase deploy*", "firebase-tools deploy*", "gcloud run deploy*", "gcloud app deploy*", "gcloud functions deploy*", "aws ecs update-service*", "aws lambda update-function-code*", "aws cloudformation deploy*", "cdk deploy*", "sam deploy*", "pulumi up*", "serverless deploy*", "sls deploy*", "railway up*", "tofu apply*", "tofu destroy*", "ansible-playbook*", "make deploy*", "bun run deploy*", "./*deploy*.sh", "./*deploy*.sh *", "bash *deploy*.sh", "bash *deploy*.sh *", "sh *deploy*.sh", "sh *deploy*.sh *"]
  publish:       ["npm publish*", "pnpm publish*", "yarn publish*", "yarn npm publish*", "bun publish*", "cargo publish*", "twine upload*", "uv publish*", "poetry publish*", "gem push*"]
  db_migration:  ["prisma migrate deploy*", "prisma migrate reset*", "prisma db push*", "alembic upgrade*", "alembic downgrade*", "flyway migrate*", "rails db:migrate*", "npm run migrate*", "npm run *:migrate*", "pnpm run migrate*", "pnpm run *:migrate*", "pnpm migrate*", "pnpm *:migrate*", "yarn migrate*", "yarn *:migrate*", "psql *-c *", "mysql *-e *"]
  force_push_protected: ["git push --force* origin main", "git push -f* origin main", "git push --force* origin master", "git push -f* origin master", "git push* origin main* --force*", "git push* origin main* -f*", "git push* origin +main*", "git push* origin master* --force*", "git push* origin master* -f*", "git push* origin +master*"]
task_types:
  feature:  [plan, reuse_check, implement, test, verify, review, pr]
  bugfix:   [reproduce, reuse_check, fix, test, verify, pr]
  refactor: [plan, reuse_check, implement, test, verify, pr]
  spike:    [explore, report]          # no code merged
  quick:    [verify, pr]               # a small, clear change: verify once, then the PR
protected_paths: [".env*", "**/secrets/**", ".estack/policy.yaml", ".estack/state.db"]
exempt_paths: ["**/*.md", ".estack/brief.md", "docs/**", ".claude/enterprise/**"]   # editable with no task
review_paths:             # code an agent other than the author must review; list folders to narrow it, [] turns it off
  ${JSON.stringify(DEFAULT_REVIEW_PATHS)}
commands:                 # the engine runs these itself for test and verify (section 7, Evidence)
  test:   "npm test"
  verify: "npm run build && npm run test:e2e"
  # worktree_setup: "npm ci"   # run in each new worktree the engine makes (optional)
claims:                   # files that parallel tasks may all edit; never held (lockfiles and the like)
  exempt: ${JSON.stringify(DEFAULT_CLAIMS_EXEMPT)}
code_map:                 # Graphify code map (section 9 of the design)
  enabled: ${opts.codeMap}   # false when Graphify is missing or finds no supported language
  exclude: ${JSON.stringify(opts.exclude)}      # generated or copied code, kept out of the map
# handover:               # when to suggest handing the session over (all optional)
#   threshold: 0.5        # fraction of the context window in use
#   window_tokens: 1000000 # size of the context window
`.trimStart();
}

export const DEFAULT_POLICY_YAML = defaultPolicyYaml({ codeMap: false, exclude: [] });

export const DEFAULT_BRIEF_MD = `# Project brief

## Goals

What this project is for and who it serves.

## Architecture

The main parts and how they fit together.

## Conventions

Naming, testing and review habits agents should follow.

## Out of scope

Things agents must not change or build.
`;

/** Write the default estack files and create the database. Never overwrites existing files. */
export function initRepo(cwd: string, opts: { codeMap?: boolean; exclude?: string[] } = {}): { created: string[] } {
  const repo = findRepo(cwd);
  mkdirSync(repo.estackDir, { recursive: true });
  const created: string[] = [];
  const files: [string, string][] = [
    ["policy.yaml", defaultPolicyYaml({ codeMap: opts.codeMap ?? false, exclude: opts.exclude ?? [] })],
    ["brief.md", DEFAULT_BRIEF_MD],
    [".gitignore", "state.db*\n"],
  ];
  for (const [name, content] of files) {
    const p = join(repo.estackDir, name);
    if (existsSync(p)) continue;
    writeFileSync(p, content);
    created.push(`.estack/${name}`);
  }
  openDb(join(repo.estackDir, "state.db")).close();
  return { created };
}
