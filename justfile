# Thin wrappers over package.json scripts; the scripts stay the source of truth.

default:
    @just --list

# Install dependencies
install:
    pnpm install

# Server on :4417 + Vite on :5173
dev:
    pnpm dev

# Dev with the scripted fake agent (no real T3)
dev-fake:
    pnpm dev:fake

# Build web and server into their dist folders
build:
    pnpm build

# Serve the built app on http://127.0.0.1:4417
start: build
    pnpm start

test *args:
    pnpm test {{args}}

typecheck:
    pnpm typecheck

# Typecheck and test
check: typecheck test

# Generate a drizzle migration after editing db/schema.ts: just db-generate --name <name>
db-generate *args:
    pnpm db:generate {{args}}

# Re-verify the real T3 CLI (spends real agent turns). No repo: a scratch repo in the temp folder.
# A given repo is made absolute here, since pnpm --filter would resolve it from apps/server.
spike repo="":
    pnpm --filter @yardmaster/server spike {{ if repo == "" { "" } else { quote(absolute_path(repo)) } }}

# Check t3_submit_output per provider (spends real agent turns): just spike-providers --provider kiro --provider codex
# No args: list the provider ids T3 has.
spike-providers *args:
    pnpm --filter @yardmaster/server spike:providers {{args}}
