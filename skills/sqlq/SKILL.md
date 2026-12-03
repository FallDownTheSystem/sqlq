---
name: sqlq
description: "SQL Server explorer (sqlq CLI) for schema, tables, columns, foreign keys, indexes, and read-only queries, with .sqlq-rules data protection (anon/hidden/blocked columns, --pi-out exports)."
argument-hint: "[find <term>|describe <object>|fk <table>|definition <object>|indexes <table>|query <SQL>|tables|databases|test]"
---

# SQL Server Database Explorer (sqlq)

Explore MS SQL Server databases using the `sqlq` CLI tool. Read-only — never modify data or schema.

## Connection

`sqlq` takes each setting, key by key, from the first of these sources that sets it. CLI flags override all of them.

1. Project file: `.env` in the current working directory (`.env.<name>` with `-e <name>`)
2. Shell environment variables
3. With `-e <name>`: `.env.<name>` next to the global file
4. Global file: `%APPDATA%\sqlq\.env` on Windows, `~/.config/sqlq/.env` elsewhere

The user keeps the connections in the global folder (`%APPDATA%\sqlq\.env`, `.env.test`, `.env.prod`, ...), not in the repositories. A project `.env` or `.env.<name>` shadows the global file, so do not create one. `sqlq --help` lists the exact paths, every key and an example file. `sqlq config` shows which files exist and which sources supplied the settings.

Settings:
```
SQLSERVER_AUTH=entra-mfa              # "sql" (default) or "entra-mfa"
SQLSERVER_HOST=your-server
SQLSERVER_USER=user@example.com       # Entra account with entra-mfa, SQL login otherwise
SQLSERVER_DATABASE=your-database      # optional
SQLSERVER_PORT=1433                   # optional
SQLSERVER_ENCRYPT=true                # optional
SQLSERVER_TRUST_CERT=true             # optional
SQLSERVER_TENANT_ID=contoso.com       # optional override, entra-mfa only: default is the tenant the server asks for
```

### Microsoft Entra MFA

`SQLSERVER_AUTH=entra-mfa` (or `--auth entra-mfa`) is the same sign-in as "Microsoft Entra MFA" in SSMS. No password is used.

- The first command opens the browser to sign in. `SQLSERVER_USER` pre-fills the account.
- The sign-in is cached in `%APPDATA%\sqlq\entra-token-cache.json` (encrypted, key in the OS keychain). Later commands refresh it silently until the tenant asks for MFA again.
- When a command needs a new sign-in, ask the user to run `! sqlq [-e <name>] auth set` in the prompt. `sqlq [-e <name>] auth clear` signs out.
- "Login failed" after a successful sign-in means the Entra account has no user in that database. Use `-d <database>` for a database where it has access, or ask the user.
- Since 6.1.2, `sqlq` takes the tenant from the server's login response, as SSMS does, so `SQLSERVER_TENANT_ID` is not needed. It is an override only. The browser opens once per tenant; later commands to any server in that tenant sign in silently.
- A wrong `SQLSERVER_TENANT_ID` makes the server reject the token. The error names the tenant `sqlq` used and the tenant the server asked for; remove the override.
- The browser can show only "Signed in to sqlq" without an MFA prompt. That is normal: an existing Microsoft session already satisfies MFA.
- Entra MFA works only when the account exists in the server's tenant (as a member or guest). Otherwise keep a SQL login (`SQLSERVER_AUTH=sql`).

### Passwords: the OS credential store (SQL logins)

Passwords belong in the OS credential store (Windows Credential Manager, macOS Keychain, Linux Secret Service), not in `.env` files. When no file, shell variable, or flag sets a password, `sqlq` reads it from the store: service `sqlq`, account `user@host:port` of the resolved login (host lower-cased, port always included, e.g. `reader@prod.example.com:1433`). Environments that resolve to the same login share one entry.

```bash
sqlq auth set                                  # The user runs it: hidden prompt, stores the password for the resolved login
sqlq -e prod auth set                          # Same, for the login of the prod environment
<secret source> | sqlq -e prod --password-stdin auth set   # Non-interactive
sqlq -e prod auth clear                        # Remove the stored password
sqlq -e prod config                            # keychain=<account> (found) and password=<from OS keychain>
```

- A password in a file, a shell variable, or `--password` takes priority over the store; `auth set` warns when one shadows the stored password.
- When no password is found, commands fail with `Missing credentials: user and password are required` and suggest `sqlq auth set`. Ask the user to run `! sqlq [-e <name>] auth set` in the prompt. Never ask them to paste a password into the conversation, and never write one into a `.env` file.
- `sqlq config` masks a stored password, but it prints a password that comes from a file, a variable, or a flag **in clear text**. If a password might still be in a file, check with `sqlq test` instead.
- `--password-stdin` also works on a single command (`sqlq --password-stdin tables`) without storing anything.

### Multiple servers (`-e, --env <name>`)

Select a named environment with `-e/--env`:

```bash
sqlq -e test tables
sqlq --env production query "SELECT TOP 10 * FROM dbo.Orders"
sqlq -e release config      # Show the sources and resolved settings
```

- A named environment reads `.env.<name>` in the project, then shell variables, then `.env.<name>` in the global folder, then the global `.env`. Both `.env.<name>` files use plain keys (`SQLSERVER_HOST`). Shell variables and the global `.env` use named keys: `-e prod-eu` reads `SQLSERVER_PROD_EU_HOST`.
- It never reads the default keys (`SQLSERVER_HOST` in `.env` or the shell). CLI flags override every source.
- An environment that no source defines, or a name with characters other than letters, digits, `-`, `_`, is an error.

Before the first command, run `sqlq config` and list the `.env.*` files in the global folder (`%APPDATA%\sqlq`). If several environments exist and the user did not name one, ask which environment to use. Pass the same `-e <name>` on every command in the session. Treat `production` (or any live environment) with extra care: keep queries small with `TOP N` and filters.

## Schema Awareness

Databases often have multiple schemas (dbo, spm, hr, etc.). Commands that take an object accept `name`, `schema.name`, or `database.schema.name`, with `[...]` quoting for names with spaces or dots.

- Without a schema, `sqlq` searches every schema. It does not assume `dbo`.
- If the name exists in several schemas, the command fails and lists each qualified name. Pick the right one, or ask the user if the choice is unclear.
- If the name does not exist, the command fails and lists close matches and a `find` command. Read the suggestions before you try another name.
- Use the schema-qualified name in every query you write.

## Exploring a database

Use this sequence. Do not write `INFORMATION_SCHEMA` or `sys.*` queries for information that these commands give.

1. `sqlq find <term>`: find tables, views, routines, and columns whose names contain the term.
2. `sqlq describe <object>`: get the columns, types, nullability, primary key, identity, defaults, computed columns, and foreign key targets.
3. `sqlq fk <table>`: get the foreign keys from the table and the foreign keys of other tables that point to it. Use these to write joins.
4. `sqlq definition <view|procedure|function>`: read the SQL source to see what a view or procedure actually computes.
5. `sqlq indexes <table>`: see which columns are indexed before you filter or join a large table.
6. `sqlq stats <table>`: check the row count before you query a large table.
7. `sqlq query "..."`: query the data, with `TOP N` and filters.

Use `--plain` for compact output with one line per item.

## Data protection: `.sqlq-rules`

Personal data of customers' end users must never reach you. When a `.sqlq-rules` file applies (`sqlq config` shows `rules=<files>`), `sqlq` hides, fakes or refuses protected columns before any row leaves the process. Work with that, never around it.

- **Labels.** `describe`, `find`, `indexes`, `fk` and `stats` mark protected columns: `[anon:<kind>]` (values are consistent fakes), `[hidden]` (dropped from output, usable in `WHERE`, `JOIN`, `ORDER BY`) and `[blocked]` (any use refuses the query). In an allow-list database, every column the rules do not allow is `[hidden]`. Run `describe` before you write a query, and list the columns you need instead of `SELECT *` when a table has a `[blocked]` column.
- **Fakes are consistent.** The same real value gets the same fake everywhere, so joins, `GROUP BY` and `COUNT(DISTINCT ...)` give correct results. Fakes keep the format (a fake GSRN is a valid GSRN), so never treat them as real data, never report them to the user as real values, and never try to work out the real value.
- **Fakes in filters.** Write a fake you saw straight into `WHERE col = '<fake>'` or `col IN ('<fake>', ...)`: `sqlq` translates it to the real value before the query runs. `LIKE`, ranges and other operators are not translated.
- **Computed output.** A column that uses a `[hidden]` column disappears from the result. `MIN`, `MAX`, `ISNULL`, `COALESCE` and `CASE` branches of an `[anon]` column give its fake. Other values computed from `[anon]` columns (`LEFT`, `CONCAT`, `STRING_AGG`, a `CASE` that tests the value) come back as tokens such as `anon:hhpwgnm4xz`: equal values give equal tokens, so `GROUP BY` works, but a token means nothing else and is not translated in a query. `COUNT(col)`, `LEN(col)`, `col IS NULL` of a plain column stay real.
- **Refusals are final.** `Refused: ...` names the column and the rule. `FOR JSON` and `FOR XML` over protected columns are refused. Rewrite the query; do not try to rebuild a value another way. A refusal that mentions the query plan or the result description means `sqlq` could not check the rules (missing `SHOWPLAN` permission, a temporary table, a rules file error): tell the user, do not retry variants.
- **One statement.** A `;` inside the query, `SELECT ... INTO`, `OPENQUERY`, four-part linked-server names, `sys.dm_exec_*` and `sys.fn_*` are refused.

### Write queries that pass the rules

Every query in a protected database is compiled and traced before it runs. These habits keep it from being refused and keep the output useful:

1. Run `sqlq describe <table>` first and read the labels.
2. List the columns you need. Use `SELECT *` only on a table with no `[blocked]` column.
3. Never name a `[blocked]` column anywhere: not in `SELECT`, `WHERE`, `JOIN`, `ORDER BY`, `GROUP BY` or a subquery.
4. Select `[anon]` columns plainly, or through `MIN`, `MAX`, `ISNULL`, `COALESCE`, `GROUP BY` or `UNION`, to get readable fakes. Expect a token (`anon:...`) for `LEFT`, `SUBSTRING`, `CONCAT`, `UPPER`, `+`, `SUM`, `STRING_AGG` or a `CASE` that tests the value, and for a `CASE` that puts a constant beside the column (`CASE WHEN ... THEN 'x' ELSE col END`). Do the formatting outside the query.
5. Measure protected columns with `COUNT(col)`, `LEN(col)`, `DATALENGTH(col)` or `col IS NULL` on the plain column: these stay real. Around a computed value (`LEN(LTRIM(col))`, `COUNT(CASE WHEN col LIKE ...)`) they give a token.
6. Filter by a fake only with `=`, `<>` or `IN (...)` against its own `[anon]` column, and use each fake once. Do not compare the same literal with another column, do not repeat a numeric fake elsewhere in the query, and do not select the literal itself. When you filter by a fake, leave out unprotected columns that may hold the same value (a free-text column, a copy of the code): a row whose kept output contains the real value refuses the query.
7. Use `[hidden]` columns freely in `WHERE`, `JOIN` and `ORDER BY`, never in the select list or in an expression you select: such an output column is removed.
8. Query base tables and plain views. Temporary tables, table variables, user functions that are not inlined, multi-statement table functions, and `STRING_SPLIT` or `OPENJSON` over a protected column are refused.
9. Return rows, not documents: `FOR JSON` and `FOR XML` over protected columns are refused.
10. Keep `UNION` branches and computed columns simple. If a column cannot be traced, query each branch on its own.
11. After a refusal, read the message, fix the named cause once, and stop. Never try variants to get around a rule, and never rebuild a real value from tokens, counts or filters. The rules stop values from being shown; probing for them is exactly what you must not do.

### The rules files

Help the user write rules when asked; never change a rules file to weaken protection on your own. `sqlq` reads `.sqlq-rules` from the current directory and from `%APPDATA%\sqlq\` and always merges both: a project file can add rules, never remove global ones. A syntax error in either file refuses every query.

```ini
# Optional, before the first section: refuse queries on databases no section names.
unlisted block

# Block list: columns no rule names show real values.
[db: EnerityTrade_*, Reporting?]
anon  dbo.UsePlace.UsePlace_GSRN gsrn
anon  dbo.Customer.*Name party
hide  dbo.Customer.Notes
block dbo.Setup.Setup_Value

# Allow list: columns no rule names are hidden.
[db: Billing]
default hide
allow dbo.Invoice.*
anon  dbo.Invoice.CustomerName party

# No rules: names the database for "unlisted block" and allows it as it is.
[db: Sandbox]
```

- `[db: <pattern>, ...]` starts a section; `*` and `?` work in the database, object and column parts; names compare case-insensitively.
- `unlisted block` (before the first section, in either file) refuses queries and `--pi-out` exports that run in or read a database no section names. Only a pattern with a non-wildcard character names a database: `[db: *]` does not. An empty `[db: Name]` section allows the database as it is. Metadata commands and catalog views still work on unnamed databases. Never add a section yourself to get past this refusal; ask the user.
- Precedence for one column: `block` > `hide` > `anon` > `allow`. `allow` never weakens a protecting rule.
- `default hide` turns the section into an allow list (one such line among the matching sections is enough); `default keep` or no line keeps a block list. `sys` and `INFORMATION_SCHEMA` stay visible.
- Among anon rules, the most specific pattern wins (most literal characters, column part first). Two equally specific rules of different kinds refuse queries that use the column.
- Kinds: `code`, `gsrn`, `hetu`, `ytunnus`, `phone`, `postal`, `ip`, `name`, `first`, `last`, `company`, `party`, `email`, `login`, `street`, `city`, `geo`, `text`.
- Use `block` for credentials and for values a filter could confirm by guessing.
- Check a change with `sqlq config` (lists the files read) and `sqlq describe` on an affected table (shows the labels).

### Real values for a person: `--pi-out`

When the user needs the real values (for example an export they will send on), write them to a file you never read:

```bash
sqlq query "SELECT CustomerInfo_Name, CustomerInfo_SocialSecurityNumber FROM dbo.CustomerInfo WHERE ..." --pi-out customers.pi.csv
sqlq query --file export.sql --pi-out report.pi.json --force   # --force replaces an existing file
```

- The file name must contain `.pi.` and end in `.csv` (UTF-8 with BOM) or `.json`. A bare name goes to `%USERPROFILE%\pi-data\`.
- `hide` and `anon` do not apply to the file; `block` still refuses.
- The output shows only the path, the row count and the column names. Give the user the path.
- **Never read, open, print, copy, grep or summarise a `.pi.` file** (including `anon-map.pi.bin` in `%APPDATA%\sqlq`), and never pass one to another tool or agent. Hooks refuse such reads; do not look for a way around them.

## Commands

Route based on $ARGUMENTS or determine intent from natural language.

### `test` — Test Connection

```bash
sqlq test
sqlq test --json
```

### `databases` — List Databases

```bash
sqlq databases
sqlq databases --json
```

### `tables` — List Tables

```bash
sqlq tables
sqlq tables --schema dbo
sqlq tables -d OtherDB
sqlq tables --json
```

### `views` — List Views

```bash
sqlq views
sqlq views --schema dbo
```

### `routines` — List Procedures and Functions

```bash
sqlq routines
sqlq procs --schema dbo
```

### `find <pattern>` — Find Objects and Columns by Name

Matches the text anywhere in a name (`_` is literal). Use `*` and `?` for a wildcard pattern instead. Exact and prefix matches come first, then objects before columns.

```bash
sqlq find portfolio
sqlq find "Contract*Report"
sqlq find customer -k column            # Kinds: table, view, routine, trigger, synonym, column
sqlq find report -k table,view -s rpt
sqlq search portfolio                   # Alias
```

Plain output: `schema.object<TAB>type`, or `schema.object.column<TAB>column (table|view)<TAB>type[<TAB>[anon:<kind>]|[hidden]|[blocked]]`.

### `describe <object>` — Columns of a Table, View, or Table Function

Aliases: `columns`, `cols`, `desc`.

```bash
sqlq describe Users
sqlq columns sales.Orders
sqlq describe Orders --schema sales
sqlq describe OtherDB.dbo.Users
sqlq describe Users --json
```

Plain output, one line per column: `name<TAB>type<TAB>NULL|NOT NULL<TAB>flags`. The flags can be `PK`, `PK(n)` for composite keys, `IDENTITY`, `AS <expr>` for computed columns, `DEFAULT <expr>`, `-> schema.table.column` for foreign keys, and the data-protection label (`[anon:<kind>]`, `[hidden]`, `[blocked]`).

### `indexes <table>` — Indexes of a Table or Indexed View

```bash
sqlq indexes sales.Orders
sqlq idx Orders
```

Plain output: `name<TAB>type<TAB>key columns<TAB>INCLUDE (...)<TAB>WHERE <filter>`. Protected columns carry their label, e.g. `Email [anon:email]`.

### `definition <object>` — SQL Source of a View, Procedure, Function, or Trigger

Aliases: `def`, `source`.

```bash
sqlq definition rpt.ContractPortfolioReport
sqlq def dbo.GetOrders
```

### `query <sql>` — Execute Read-Only Query

```bash
sqlq query "SELECT TOP 10 * FROM Users"
sqlq query "SELECT * FROM Orders" --limit 50
sqlq query --file query.sql
echo "SELECT 1" | sqlq query -
sqlq query "SELECT TOP 5 * FROM sys.tables" --json
sqlq query "SELECT ..." --pi-out export.pi.csv   # Real values to a file you must not read (see Data protection)
```

Under data-protection rules, the output shows fakes for `[anon]` columns and leaves out `[hidden]` columns.

### `foreign-keys [table]` — Foreign Key Relationships

With a table, shows foreign keys in both directions: from the table, and from other tables to it. Without a table, shows all foreign keys (`-s` filters by the referencing schema).

```bash
sqlq foreign-keys
sqlq foreign-keys sales.Orders
sqlq fk Users
sqlq fk --schema sales
```

### `server-info` — Server Version and Edition

```bash
sqlq server-info
sqlq info
```

### `stats [table]` — Table Statistics

```bash
sqlq stats
sqlq stats Users
sqlq stats sales.Orders
sqlq stats --schema sales
```

Under data-protection rules, each table also lists its protected columns with their labels.

### `schema` — Full Schema Discovery

Run `tables` then `describe` for each table. If >20 tables, ask user for full schema or subset.

## Output Modes

- Rich (default in TTY): colored tables, spinners
- Plain (`--plain` or piped): tab-separated, no color
- JSON (`--json`): raw JSON to stdout only

All diagnostics (spinners, errors) go to stderr. Data goes to stdout.

For piping: `sqlq tables --json | jq '.[] | .table_name'`

## Global Options

| Flag | Description |
|------|-------------|
| `-e, --env <name>` | Use a named environment (`.env.<name>`, `SQLSERVER_<NAME>_*`) |
| `--auth <type>` | `sql` or `entra-mfa` (overrides `SQLSERVER_AUTH`) |
| `--json` | Output raw JSON to stdout |
| `--plain` | Plain text, no tables/colors |
| `-d, --database <name>` | Target database override |
| `--host <host>` | Server hostname |
| `--user <user>` | Username |
| `--password <pw>` | Password (discouraged; use the credential store or --password-stdin) |
| `--password-stdin` | Read the password from standard input |
| `--port <port>` | Port number |
| `--encrypt` / `--no-encrypt` | Encryption toggle |
| `--trust-cert` / `--no-trust-cert` | Certificate trust toggle |
| `--timeout <ms>` | Connection timeout |
| `--max-rows <n>` | Row limit |

## Safety Rules

Strictly read-only. `sqlq` validates all queries — only one SELECT/WITH/SHOW/DESCRIBE/EXPLAIN statement allowed. INSERT/UPDATE/DELETE/DROP/CREATE/ALTER/TRUNCATE/EXEC, `SELECT ... INTO` and other modifying statements are rejected.

If user asks to modify data, explain read-only constraint.

## Errors

| Error | Cause |
|-------|-------|
| Missing credentials: user and password are required | No password in any source or in the credential store; the user runs `sqlq [-e <name>] auth set` |
| Authentication failed | Wrong credentials or no access; a stale stored password needs `auth set` again |
| Entra sign-in expired or needs MFA | The user runs `sqlq [-e <name>] auth set` to sign in again |
| Login failed for an Entra account | The account has no user in that database; try `-d <database>`, or the server's tenant does not contain the account |
| Server not found | Wrong hostname, SQL Server not running, firewall |
| SSL/Certificate error | Set `SQLSERVER_TRUST_CERT=true` or `--trust-cert` |
| Timeout | Add `--limit`, `TOP N`, or `WHERE` clause |
| Permission denied | Contact DBA for SELECT access |
| No tables ... named X | Object not found; read the "Did you mean" suggestions or run `sqlq find X` |
| "X" exists in N schemas | Name is ambiguous; use one of the listed `schema.name` forms |
| X is a procedure; "describe" works on ... | Wrong command for the object type; run the suggested command |
| Environment "X" not found | No source defines X; list `.env.*` in `%APPDATA%\sqlq` and check the name |
| Refused: the query uses ... which the rule block ... blocks | A `[blocked]` column is in the query, also through `SELECT *`; remove it and list the columns |
| Refused: output column "X" may be built from a protected column, and its source cannot be traced | Query each `UNION` branch on its own, or select fewer computed columns |
| Refused: the query plan is needed ... | The login lacks `SHOWPLAN` in a database the query reads, or the query does not compile; tell the user |
| Refused: the server cannot describe the query result | Temporary tables and dynamic results cannot be checked; query the base tables |
| Refused: the query calls the user function / table function ... | The plan does not show what the function reads; query its tables directly |
| Refused: ... is compared with an anon column and is also used elsewhere / with another column | Use a fake only in one comparison with its own anon column |
| Refused: output column "X" returns a value that literal translation put into the query | A kept column holds the real value of a fake you filtered by; drop that column or the literal from the select list |
| Refused: one literal is compared with anon columns of two kinds | Use separate literals for each column |
| Refused: ... is passed to a table function, whose output the rules cannot trace | `STRING_SPLIT`, `OPENJSON` and similar get a protected column; split or parse outside the query |
| Refused: FOR JSON and FOR XML build their output from protected columns | Select rows and build the document outside the query |
| Refused: column X has anon rules of different kinds | Two equally specific anon rules conflict; tell the user to fix the rules file |
| Refused: no [db: ...] section names the database X, and "unlisted block" ... | The rules allow only named databases; tell the user which database needs a section, do not query around it |
| Refused: DEBUG is set | Tell the user to unset the `DEBUG` environment variable |
| Rules file error at <file>:<line> | A `.sqlq-rules` file is broken, so every query is refused; tell the user |
| The query failed with SQL Server error N; the message is hidden | Under rules, runtime messages can hold row values; fix the query by the error number |
| The --pi-out file name must contain ".pi." | Use a name like `export.pi.csv` |
