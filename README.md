# @psg2/env-sync

Declarative env var management — one YAML config, multiple targets.

Define your env vars and secrets in `env-sync.yaml`, then sync them to local `.env` files, Vercel environments, or GitHub secrets in one command. Secrets are resolved from **1Password** at sync time.

## Install

```bash
pnpm add -g @psg2/env-sync
```

Or run it as a one-off without installing:

```bash
npx @psg2/env-sync
```

## Quick Start

Create `env-sync.yaml` in your project root:

```yaml
groups:
  local:
    PORT: "3000"
    DB_URL: postgres://localhost/myapp
    AUTH_SECRET: op://Development/myapp/AUTH_SECRET
    API_KEY: op://Development/myapp/API_KEY

  prod:
    AUTH_SECRET: op://Production/myapp/AUTH_SECRET
    API_KEY: op://Production/myapp/API_KEY

targets:
  local:
    type: file
    path: .env.local
    groups: [local]

  vercel-prod:
    type: vercel
    environments: [production]
    groups: [prod]
```

```bash
env-sync              # Sync all targets
env-sync local        # Just local .env.local
env-sync vercel-prod  # Just push to Vercel production
env-sync diff         # What would change on Vercel
env-sync --dry-run    # Preview without changes
env-sync --list       # Show configured groups & targets
```

## Config Reference

### Groups

A **group** is a flat map of env vars. Each value is either a plain string or an `op://` 1Password reference.

```yaml
groups:
  my-group:
    PLAIN_VAR: some-value                 # Used as-is
    SECRET: op://Vault/Item/Field         # Resolved via 1Password CLI
```

When a target references multiple groups, vars are collected in order — **first group wins** on key conflicts.

If any secret of a target can't be resolved, that target is skipped: nothing is written or pushed, and the exit code is 1.

### 1Password account

With more than one account signed in, `op` uses the last one you signed in to. Set `account` to always use the same one:

```yaml
account: my.1password.com   # Sign-in address, email, account ID or user ID
groups:
  # ...
```

`--account` overrides it for one run, and both win over `OP_ACCOUNT`. If two users share a sign-in address, use the email. An unknown account stops the sync before anything is written. `op account list` shows yours. Ignored with a service account or Connect server, which are bound to one account.

### Targets

#### File

Writes a `.env`-style file readable by its owner only (`0600`). Backs up the existing file before overwriting. Values a dotenv parser would cut or alter (newlines, `#`, outer whitespace) are quoted; the rest stay bare `KEY=value`.

```yaml
targets:
  local:
    type: file
    path: .env.local          # Relative to env-sync.yaml
    groups: [infra, secrets]
    backup: true              # Default: true
```

#### Vercel

Pushes vars to Vercel environment(s) via the Vercel REST API. Before overwriting, the current variables of each environment are backed up to `.env-sync-backups/vercel-<env>.<timestamp>.env`, in `KEY="value"` format. Sensitive variables can't be read back through the API (nor by `vercel env pull`), so the backup records only their key and type as a comment.

Values resolved from `op://` references are stored as **Sensitive** variables (write-only on Vercel; the value can never be read back). Literal values stay as regular readable variables. Re-running the sync converts existing variables to the right type. A variable shared by several environments keeps its value in the ones the target doesn't list.

With `redeploy: true`, the latest READY deployment of the environment is redeployed through the API — the same effect as `vercel redeploy`. Skipped for `development`, which has no deployments.

```yaml
targets:
  vercel-prod:
    type: vercel
    environments: [production]          # preview, production, development
    groups: [prod-secrets]
    project: my-app                     # Optional: expected name of the linked project
    redeploy: true                      # Optional (default: false)
    globalConfig: ~/.config/vercel-me   # Optional: CLI profile dir (vercel --global-config)
```

**Authentication:** the token is read from `VERCEL_TOKEN` first, then from `<globalConfig>/auth.json` when the target sets `globalConfig` (the dir passed to `vercel --global-config`, `~/` or absolute, outside the project so a cloned repo can't pick the account; no fallback, so a second account's profile is never mixed up with the default one), then from the Vercel CLI auth store written by `vercel login` (e.g. `~/Library/Application Support/com.vercel.cli/auth.json` on macOS, `~/.local/share/com.vercel.cli/auth.json` on Linux, `%APPDATA%/com.vercel.cli/auth.json` on Windows). When that CLI login has expired, env-sync refreshes it the way the CLI does and writes the new tokens back to the same `auth.json`, so the CLI stays logged in. The project and team ids come from `.vercel/project.json`, created by `vercel link` (or written by hand with `projectId` and `orgId`). The folder that holds `env-sync.yaml` must be linked; `project:` does not look a project up by name, it only warns when the linked project has a different name. The `vercel` CLI itself is optional at runtime — it's only needed once, to produce the token and the linked project file.

#### GitHub

Pushes vars as GitHub repository secrets via the GitHub CLI.

```yaml
targets:
  github:
    type: github
    secretType: actions                 # actions (default) or dependabot
    groups: [ci-secrets]
    repo: org/repo                      # Optional (uses current repo)
    environment: staging                # Optional (repo-level if omitted)
```

## CLI

```
env-sync                       Sync all targets
env-sync <target> [target...]  Sync specific targets
env-sync diff [target...]      Show what a sync would change on Vercel

Options:
  -c, --config <path>  Config file path (default: search upward)
  -a, --account <id>   1Password account: sign-in address, email or ID
  -n, --dry-run        Preview without making changes
  -l, --list           List configured targets and groups
  -h, --help           Show help
  -v, --version        Show version
```

## Comparing with Vercel

`env-sync diff` shows, per Vercel environment, what a sync would change. It changes nothing on Vercel or 1Password and prints names, never values. (Like a sync, it renews an expired `vercel login`.)

```
→ production (vercel → production)
  [production]
    + NEW_FLAG         not on Vercel
    ~ APP_URL          value differs
    ? RESEND_API_KEY   probably out of date: 1Password item edited 2026-12-20 14:03, Vercel 2026-11-12 13:39
    = 9 the same
    ≈ 1 probably the same (sensitive; 1Password item not edited since): AUTH_SECRET
    Only on Vercel, a sync leaves them alone: DATABASE_URL
```

Vercel never returns the value of a Sensitive variable, so those are compared in two ways:

- **Pushed from this machine:** exact. Each push stores a keyed hash (HMAC with a random key) of the sensitive values in `~/.local/state/env-sync/vercel.json` (or under `$XDG_STATE_HOME`), never the values. If the variable was edited on Vercel after that push, `diff` says so instead.
- **Otherwise:** by date, marked `?` or `≈`. 1Password dates the whole item, not each field, so editing one secret makes the others in the same item look out of date too. One push makes the next comparison exact.

The exit code is 1 only when something could not be compared because of an error, not when there are differences.

## Prerequisites

| Feature | Requires |
|---------|----------|
| Runtime | Node 24 or newer |
| 1Password secrets | [`op` CLI](https://developer.1password.com/docs/cli) + `op signin` |
| Vercel targets | `VERCEL_TOKEN` env var, or `vercel login` (CLI optional) |
| GitHub targets | [`gh` CLI](https://cli.github.com) |

The CLI checks for `op` and `gh` before syncing and gives clear error messages; Vercel credentials are validated when the target runs.

## Examples

See [`examples/`](./examples/) for complete configs — [`simple.yaml`](./examples/simple.yaml) and [`full.yaml`](./examples/full.yaml).

## License

MIT
