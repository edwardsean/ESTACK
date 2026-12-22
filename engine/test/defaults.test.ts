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

  test.each(["npm publish", "pnpm publish --access public", "yarn npm publish", "cargo publish", "twine upload dist/*", "uv publish", "gem push x.gem"])("%s", (c) => expect(kind(c)).toBe("ask publish"));

  test.each(["gh pr merge 5", "gh api -X PUT repos/o/r/pulls/5/merge"])("%s", (c) => expect(kind(c)).toBe("ask merge"));
});

test("reading, building and trying out are not asked about", () => {
  const free = [
    "gh workflow list", "gh workflow view ci.yml", "gh run list", "gh run watch 5", "gh release list", "gh api repos/o/r/pulls/5", "wrangler dev", "wrangler deploy --dry-run", "netlify dev", "firebase emulators:start",
    "gcloud run services list", "aws ecs describe-services --cluster c", "aws s3 ls", "cdk diff", "cdk synth", "sam build", "pulumi preview", "terraform plan", "tofu plan", "docker build .", "docker pull x",
    "npm pack", "cargo build", "make test", "cat scripts/deploy.sh", "grep -n x deploy.sh", "vim deploy.sh", "npm run build", "git commit -m 'fix npm publish and gh workflow run'",
  ];
  expect(free.filter((c) => kind(c) !== "none")).toEqual([]);
});
