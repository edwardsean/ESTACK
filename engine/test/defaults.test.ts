import { describe, expect, test } from "vitest";
import { classifyCommand } from "../src/match";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy";

const policy = parsePolicy(DEFAULT_POLICY_YAML);
const kind = (c: string) => { const v = classifyCommand(c, policy); return v.kind === "ask" ? `ask ${v.action}` : v.kind; };

describe("the default policy asks before anything leaves the machine for users", () => {
  test.each([
    "gh workflow run promote.yml", "gh workflow run 'Deploy to UAT' -f sha=x", "gh release create v1", "gh api -X POST repos/o/r/actions/workflows/1/dispatches",
    "wrangler deploy", "npx wrangler deploy --env production", "netlify deploy --prod", "firebase deploy", "gcloud run deploy api --source .", "gcloud app deploy",
    "aws ecs update-service --cluster c --service s", "aws lambda update-function-code --function-name f", "aws cloudformation deploy --stack-name s", "cdk deploy", "npx cdk deploy", "sam deploy",
    "pulumi up", "serverless deploy", "sls deploy", "railway up", "tofu apply", "ansible-playbook site.yml", "make deploy", "bun run deploy", "docker push o/i:1",
    "vercel --prod", "terraform apply", "kubectl apply -f x.yml", "./deploy.sh", "./scripts/deploy.sh prod", "bash scripts/deploy-prod.sh", "cd infra && ./deploy.sh",
  ])("%s", (c) => expect(kind(c)).toBe("ask deploy"));

  test.each([
    "aws --profile prod ecs update-service --cluster c", "aws --region=eu-west-1 --profile prod lambda update-function-code --function-name f", "kubectl -n prod apply -f x.yml", "kubectl --context prod -n web rollout restart deployment/web",
    "terraform -chdir=infra apply", "helm -n prod upgrade web ./chart", "gh -R o/r workflow run ci.yml", "firebase --project p deploy", "npx firebase-tools deploy", "npx netlify-cli deploy --prod", "vercel --token x --prod",
    "npx wrangler@latest deploy", "npx -y wrangler@4.1.0 --config w.toml deploy", "wrangler pages deploy dist", "npm --prefix web run deploy", "pnpm -C web run deploy", "yarn --cwd web deploy", "make -C infra deploy",
    "docker --context prod push o/i:1", "scripts/deploy.sh prod", "/srv/app/scripts/deploy.sh", "bash -x scripts/deploy.sh", "xargs ./deploy.sh", "sed '1e ./deploy.sh' notes.txt",
    "sed 's/.*/npm run deploy/ge' notes.txt", "./deploy.sh>deploy.log 2>&1", "./deploy.sh&>deploy.log", "bash scripts/deploy.sh>>out.log", "./deploy.sh</dev/null",
    "yarn run deploy", "yarn workspace web deploy", "yarn workspace web run deploy", "npm run-script deploy", "npm --prefix web run-script deploy", "bun deploy", "gcloud beta run deploy api", "gcloud --project p alpha functions deploy f", "source scripts/deploy.sh", ". ./scripts/deploy.sh prod",
  ])("with options or a path in between: %s", (c) => expect(kind(c)).toBe("ask deploy"));

  test.each(["pnpm -r publish", "pnpm --filter a publish", "npm --workspace a publish", "npm -w a publish --access public", "npx npm@10 publish"])("%s", (c) => expect(kind(c)).toBe("ask publish"));

  test.each(["npm publish", "pnpm publish --access public", "yarn npm publish", "cargo publish", "twine upload dist/*", "uv publish", "gem push x.gem",
    "npm publish --dry-run=false", "npm publish --dry-run false", "npm publish --dry-run --no-dry-run"])("%s", (c) => expect(kind(c)).toBe("ask publish"));

  test.each(["gh pr merge 5", "gh api -X PUT repos/o/r/pulls/5/merge"])("%s", (c) => expect(kind(c)).toBe("ask merge"));
});

test("a flag for a dry run frees only the command it belongs to", () => {
  for (const c of ["npm run deploy --dry-run", "xargs npm run deploy --dry-run", "npx wrangler deploy --dry-run; npx wrangler deploy", "npm run release --dry-run && npm publish"]) expect.soft(kind(c), c).not.toBe("none");
  expect(kind("ansible-playbook site.yml --limit --check")).toBe("ask deploy");        // the value of --limit
});

test("a long text full of the words of a pattern is read quickly", () => {
  const words = "sh deploy bash ./x ".repeat(4000);
  const t0 = Date.now();
  expect(kind(`python3 - <<'EOF'\n${words}\nEOF`)).toBe("none");
  expect(kind(`bash -c "$X ${words}"`)).toBe("none");
  expect(Date.now() - t0).toBeLessThan(2000);
});

test("reading, building and trying out are not asked about", () => {
  const free = [
    "gh workflow list", "gh workflow view ci.yml", "gh run list", "gh run watch 5", "gh release list", "gh api repos/o/r/pulls/5", "wrangler dev", "wrangler deploy --dry-run", "netlify dev", "firebase emulators:start",
    "gcloud run services list", "aws ecs describe-services --cluster c", "aws s3 ls", "cdk diff", "cdk synth", "sam build", "pulumi preview", "terraform plan", "tofu plan", "docker build .", "docker pull x",
    "sed -n '1,80p' ./scripts/deploy.sh", "chmod +x ./deploy.sh", "cp ./deploy.sh ./old/", "npx vitest run ./src/deploy.shared.test.ts", "pnpm vitest run ./src/deploy.sh.test.ts", "npm test -- ./src/deploy.shared.test.ts", "npx eslint ./scripts/deploy.sh.js", "./build.sh deploy.sh",
    "npm publish --dry-run", "pnpm --filter a publish --dry-run", "npx wrangler deploy --dry-run", "npx -y wrangler@4 deploy --dry-run --outdir x", "ansible-playbook site.yml --check", "ansible-playbook --syntax-check site.yml",
    "aws --profile prod ecs describe-services", "kubectl -n prod get pods", "npm --prefix web run build", "pnpm --filter a test", "npx wrangler@latest dev", "terraform -chdir=infra plan",
    "pnpm --filter api migrate:status", "npm --prefix api run db:migrate:status", "npm --prefix api run migrate:make add_users", "make -C deploy lint", "yarn --cwd deploy test", "yarn run build", "yarn workspace deploy test", "npm run-script lint", "gcloud beta run services list", "source .venv/bin/activate", ". ./env.sh", "yarn workspace web run migrate:status", "pnpm -C deploy test",
    "npm pack", "cargo build", "make test", "cat scripts/deploy.sh", "grep -n x deploy.sh", "vim deploy.sh", "npm run build", "git commit -m 'fix npm publish and gh workflow run'",
  ];
  expect(free.filter((c) => kind(c) !== "none")).toEqual([]);
});
