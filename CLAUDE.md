# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`sqlq` is a read-only command-line client for Microsoft SQL Server. It explores databases, inspects schemas, and runs queries from the terminal. All queries are validated to be read-only (SELECT/WITH/SHOW/DESCRIBE/EXPLAIN only).

## Commands

```bash
npm run build          # TypeScript compile (tsc) → dist/
npm run dev            # Run with tsx (no build needed)
npm start              # Run compiled output (dist/index.js)
npm run lint           # ESLint on src/ (eslint.config.js)
npm run typecheck      # tsc --noEmit
npm test               # Jest
```

## Architecture

**ESM project** — uses `"type": "module"` with `.js` extensions in imports. TypeScript targets ES2022 with ESNext modules.

### Entry Point

`src/index.ts` — Commander-based CLI. Reads connection config from settings resolved by `src/environment.ts` (project `.env`/`.env.<name>`, then shell variables, then for `-e <name>` the global folder's `sqlq/.env.<name>`, then the global `sqlq/.env` in the user config directory) or CLI flags, validates with Zod, creates a `ConnectionManager`, and registers commands. Connection to SQL Server is deferred until the first command actually runs (handled by `preAction` / `postAction` hooks).

### Tool System

The original MCP server's "tools" remain as reusable query handlers under `src/tools/`. Each one extends `BaseTool` (`src/tools/base.ts`), which takes the `Protection` (data-protection rules) as a required constructor argument and provides:
- `catalogQuery(query, params, database, { unlimited })` — for fixed catalog SQL written in this codebase only: validate via `QueryValidator`, sanitize, add the TOP row limit (unless `unlimited`), connect, run with bound parameters
- `annotator()` — labels protected columns (`[anon:<kind>]`, `[hidden]`, `[blocked]`) for metadata output

User SQL never goes through the catalog helpers: `ExecuteQueryTool` runs it through `Protection.run()` (`src/rules/engine.ts`), which is the only path whose rows pass the rules.

Each tool implements four abstract methods: `getName()`, `getDescription()`, `getInputSchema()`, `execute()`. The CLI invokes them through `src/cli/commands.ts`, which maps Commander subcommands to tool invocations and renders results through formatters in `src/cli/formatters.ts`.

To add a new command: create a tool in `src/tools/`, extend `BaseTool`, export from `src/tools/index.ts`, register it in `initializeTools()` in `src/index.ts`, then add a Commander subcommand in `src/cli/commands.ts`. A command that returns column metadata should label columns through `annotator()`.

### Data-protection rules (`src/rules/`)

- `rules.ts` — parses `.sqlq-rules` (cwd + global folder, always merged) into a `RuleSet`; `ruleFor()` picks block > hide > anon (most specific anon pattern wins), then the hide of a `default hide` section for a column no `allow` names. `unlisted block` (a line before the first section) makes the engine refuse a query whose current or read database no section names with a non-wildcard pattern (`isListed()`); catalog schemas are exempt
- `engine.ts` — `Protection`: for a query on a server where a section matches a database (or the login cannot see every database), translates fake literals (marker plan), compiles the query with SHOWPLAN (`plan.ts`, `xml.ts`) to refuse block columns, user functions and multi-statement batches, reads `sys.dm_exec_describe_first_result_set` for the source of plain output columns, traces every other output column by a probe compile of the query as a derived table returning only that column, executes with `queryRows()` (array rows), then drops hidden columns, fakes anon columns and gives tokens for values computed from anon columns. Every failure throws `ProtectionError` (fail closed)
- A showplan's root OutputList is not in SELECT order (base columns in table order, expressions in definition order): never match result columns to plan outputs by position
- `anon/` — `kinds.ts` (FF1 reversible kinds `ff1.ts`, dictionary kinds `words.ts`), `keys.ts` (master key in the keychain, account `anon-key`), `map.ts` (encrypted append-only fake→real map `anon-map.pi.bin`)
- `pi-out.ts` — `--pi-out` writer for real values; rows never leave `ExecuteQueryTool.exportRaw()`
- Tests: `src/__tests__/rules/`, with hand-written showplan fixtures in `plans/*.xml`. Never test against a real database

### Security Layers

1. **QueryValidator** (`src/security.ts`) — Whitelist of allowed statement prefixes, blacklist of forbidden keywords (INSERT/UPDATE/DELETE/DROP/EXEC/INTO/OPENQUERY etc.), token checks via `src/sql-tokens.ts` (one statement only, no four-part names, no value-bearing system objects such as `sys.dm_exec_*`, `sys.fn_*`, `sys.query_store_*`), keywords checked outside string literals, SQL injection pattern detection, query sanitization, automatic TOP clause injection
2. **ParameterValidator** (`src/validation.ts`) — Zod schemas for identifiers (schema/table/column/database names), bracket-escaping via `escapeIdentifier()`, reserved word rejection
3. **Error hierarchy** (`src/errors.ts`) — `SqlqError` base with typed subclasses (`ConnectionError`, `SecurityError`, `ValidationError`, `QueryError`, `TimeoutError`, `PermissionError`, `ProtectionError`). `ErrorHandler` maps SQL Server error codes to these types with user-facing suggestions.

### Output

`src/cli/output.ts` handles three output modes — `rich` (default in TTY: colored tables and spinners), `plain` (`--plain` or piped: tab-separated text), and `json` (`--json`: raw JSON). All diagnostics go to stderr; data goes to stdout.

### Key Types

`src/types.ts` — `ConnectionConfigSchema` (Zod), `ConnectionConfig`, and interfaces for all SQL Server metadata shapes (`TableInfo`, `ColumnInfo`, `ForeignKeyInfo`, `ViewInfo`, `DatabaseInfo`, `ServerInfo`, `QueryResult`, `TableStats`).

## Environment Variables

Required: `SQLSERVER_HOST`, `SQLSERVER_USER`, `SQLSERVER_PASSWORD`
Optional: `SQLSERVER_DATABASE`, `SQLSERVER_PORT` (1433), `SQLSERVER_ENCRYPT` (true), `SQLSERVER_TRUST_CERT` (true), `SQLSERVER_CONNECTION_TIMEOUT` (30000), `SQLSERVER_REQUEST_TIMEOUT` (60000), `SQLSERVER_MAX_ROWS` (1000), `SQLSERVER_AUTH` (`sql`, or `entra-mfa` for Microsoft Entra MFA via `src/entra.ts`; then no password is needed), `SQLSERVER_TENANT_ID` (default: the tenant the server names in its FEDAUTHINFO login token), `SQLSERVER_CLIENT_ID`

With `-e/--env <name>`, the shell and the global file use named keys (`SQLSERVER_<NAME>_HOST`), and `.env.<name>` (project or global folder) uses plain keys. A named environment never reads the default keys.

Any of these can be overridden by CLI flags (`--host`, `--user`, `--password`, `-d/--database`, `--port`, etc.).

## Conventions

- Strict TypeScript (`noUnusedLocals`, `noUnusedParameters`, `exactOptionalPropertyTypes`, `noImplicitReturns`)
- Tool names use snake_case (`list_tables`, `execute_query`) — these are the keys in the tool map, not user-facing names
- Tools that take an object name parse it with `ParameterValidator.parseObjectName()` (`name`, `schema.name`, `db.schema.name`) and resolve it with `BaseTool.resolveObject()` (`src/tools/objects.ts`), which searches all schemas and throws errors that list alternatives and close matches. Metadata queries then filter by `object_id` against `sys.*` catalog views
- Object and schema names are always bound as query parameters, so validation only checks length; never interpolate them
- Identifiers are bracket-escaped (`[name]`) before interpolation into SQL
- `skills/sqlq/SKILL.md` is the agent skill shipped with the package: update it with every change to commands, flags, output, connection settings, rules behaviour or error messages

## Release & CI Automation

Releases are automated with [release-please](https://github.com/googleapis/release-please-action), set up the same way as the `converse` repo. **Do not bump `version` in `package.json`, edit `.release-please-manifest.json`, create `vX.Y.Z` tags, write `CHANGELOG.md` entries, or run `npm publish` by hand.** The automation owns all of these.

- **Every push to `main` with a user-facing commit publishes a patch release.** `.github/workflows/release.yml` runs release-please, which opens a "chore(main): release X.Y.Z" PR. The workflow squash-merges it, runs release-please again to tag `vX.Y.Z` and create the GitHub Release, then runs `npm ci`, lint, typecheck and tests, and publishes to npm with Trusted Publishing (OIDC, no `NPM_TOKEN`).
- Use conventional commit prefixes (`feat:`, `fix:`, `deps:`, `docs:`, `chore:`, `ci:` ...). They group the changelog. Pushes whose commits are all hidden types (`ci:`, `build:`) release nothing.
- `versioning-strategy` is `always-bump-patch`, so `feat:` and `BREAKING CHANGE:` do not bump minor or major. To do that, add a `Release-As: X.Y.Z` footer to the commit body.
- `release-please-config.json` pins `bootstrap-sha` to the 6.0.0 commit because no `v6.0.0` tag exists. Remove it once the first automated release is tagged.

### Dependabot

- `.github/dependabot.yml` checks npm and GitHub Actions daily at 06:00 UTC. Minor and patch updates are grouped into one PR per ecosystem; majors get their own PRs. Commits use the `deps:` prefix.
- `.github/workflows/dependabot-auto-merge.yml` approves and auto-merges minor and patch PRs, then dispatches `release.yml` so the update ships as a patch release. Major updates get the `needs-review` label and wait for a human.
- Don't bump dependencies by hand unless it's urgent; Dependabot handles routine updates.

### CI

- `.github/workflows/ci.yml` runs lint, typecheck and tests on every PR and every push to `main`. It skips release-please PRs by branch name, since they are merged within seconds and `release.yml` validates before publishing.
- CI does not gate merges (no branch protection), but fix failures before pushing more changes.
