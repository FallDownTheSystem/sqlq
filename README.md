# sqlq

A read-only Microsoft SQL Server CLI. Explore databases, inspect schemas, and run queries directly from your terminal.

> Forked from [`@bilims/mcp-sqlserver`](https://github.com/AhmedBilims/mcp-sqlserver) by Onur Keskin. The original project was an MCP server; this fork strips the MCP layer and keeps only the CLI on top of the same query engine and security layer.

## Install

```bash
npm install -g @falldownthesystem/sqlq
```

Or run it directly:

```bash
npx @falldownthesystem/sqlq
```

## Configure

Connection is configured through environment variables or CLI flags. At minimum you need a host, user, and password.

```bash
export SQLSERVER_HOST="your-server.database.windows.net"
export SQLSERVER_USER="your-username"
export SQLSERVER_PASSWORD="your-password"
export SQLSERVER_DATABASE="your-database"
```

You can also set these optional variables:

| Variable | Default | Description |
|---|---|---|
| `SQLSERVER_PORT` | `1433` | Port number |
| `SQLSERVER_ENCRYPT` | `true` | TLS encryption |
| `SQLSERVER_TRUST_CERT` | `true` | Trust the server certificate (set `false` for Azure) |
| `SQLSERVER_CONNECTION_TIMEOUT` | `30000` | Connection timeout (ms) |
| `SQLSERVER_REQUEST_TIMEOUT` | `60000` | Query timeout (ms) |
| `SQLSERVER_MAX_ROWS` | `1000` | Max rows returned per query |
| `SQLSERVER_AUTH` | `sql` | `sql` for a SQL login, `entra-mfa` for [Microsoft Entra MFA](#microsoft-entra-mfa) |
| `SQLSERVER_TENANT_ID` | the server's tenant | Entra tenant ID or domain to sign in to |
| `SQLSERVER_CLIENT_ID` | Azure CLI app | Entra app (client) ID used to sign in |

### Where settings come from

`sqlq` combines three sources, key by key. A source higher in this list wins:

1. The project file: `.env` in the current working directory
2. Shell environment variables
3. The global file: `%APPDATA%\sqlq\.env` on Windows, `$XDG_CONFIG_HOME/sqlq/.env` (default `~/.config/sqlq/.env`) elsewhere

CLI flags win over all three. Use the global file for servers you query from any directory, and a project file to pin a project to its own server.

`sqlq --help` prints the exact file paths on your machine, every key with its default, and an example file. `sqlq config` shows whether each file exists and which sources supplied the settings.

### Storing the password in the OS keychain

Instead of keeping the password in a file, store it in the OS keychain (macOS Keychain, Windows Credential Manager, or the Linux Secret Service):

```bash
sqlq auth set              # Prompts for the password of the resolved login
sqlq -e production auth set
sqlq auth clear            # Removes it again
```

Keep the host, user, and other settings in the sources above and leave out `SQLSERVER_PASSWORD`. The keychain is the last password source: `sqlq` reads it only when no flag, file, or shell variable sets a password.

Entries use the service `sqlq` and the account `user@host:port` of the resolved login, for example `reader@prod.example.com:1433`. The host is lower-cased and the port is always included. Because the entry belongs to a login rather than an environment name, a stored password is only sent to the server it was saved for, and environments that share a login share the entry. `sqlq config` shows which entry it checked; it never prints a password that came from the keychain.

`auth set` also accepts `--password-stdin`. On Linux it needs a running Secret Service provider such as GNOME Keyring or KWallet.

### Microsoft Entra MFA

`SQLSERVER_AUTH=entra-mfa` (or `--auth entra-mfa`) signs in the way "Microsoft Entra MFA" does in SSMS: the first command opens the browser for sign-in and MFA, and no password is used.

```bash
# %APPDATA%\sqlq\.env.prod
SQLSERVER_HOST=myserver.database.windows.net
SQLSERVER_DATABASE=appdb
SQLSERVER_AUTH=entra-mfa
SQLSERVER_USER=you@example.com   # optional: pre-fills the sign-in and picks the cached account
```

The sign-in is cached in `sqlq/entra-token-cache.json` next to the global file, encrypted with a key kept in the OS keychain, and refreshed silently until the tenant asks for MFA again. `sqlq auth set` signs in again (and lets you pick another account); `sqlq auth clear` signs out. Without a working OS keychain the sign-in still works but is not remembered.

During login an Azure SQL server names the Entra tenant it trusts, and sqlq signs in to that tenant, as SSMS does. Guest accounts therefore need no tenant setting, and one sign-in serves every server in the same tenant. `SQLSERVER_TENANT_ID` (or `--tenant-id`) overrides it; `sqlq config` shows where the tenant comes from. When no browser prompt appears, the browser already had a session that satisfied MFA. Sign-in uses the public client ID of the Azure CLI, as `@azure/identity` does; if your tenant only allows its own apps, set `SQLSERVER_CLIENT_ID` to an app registration with `http://localhost` as a mobile and desktop redirect URI.

### Multiple servers

Select a named environment with `-e/--env`:

```bash
sqlq --env test tables
sqlq -e production query "SELECT TOP 10 * FROM dbo.Orders"
sqlq -e release config      # Show the sources and settings that were used
```

A named environment reads these sources, highest priority first:

1. The project file `.env.<name>`, with plain keys (`SQLSERVER_HOST`)
2. Shell variables with the name in the key: `-e prod-eu` reads `SQLSERVER_PROD_EU_HOST`, `SQLSERVER_PROD_EU_USER`, and so on
3. `.env.<name>` in the global folder, for example `%APPDATA%\sqlq\.env.prod`, with plain keys
4. The global file, with the same named keys as the shell variables

The name is upper-cased and `-` becomes `_` in variable names. Either give each environment its own `.env.<name>` in the global folder, or keep many in one global file:

```bash
# %APPDATA%\sqlq\.env
SQLSERVER_HOST=localhost
SQLSERVER_USER=sa
SQLSERVER_PASSWORD=...

SQLSERVER_PRODUCTION_HOST=prod.example.com
SQLSERVER_PRODUCTION_USER=reader
SQLSERVER_PRODUCTION_PASSWORD=...
```

A named environment never reads the default keys (`SQLSERVER_HOST`, ...) from any source. A key missing from `.env.test` therefore cannot fall back to the default server, which may be production. If no source defines the named environment, `sqlq` exits with an error.

## Usage

```bash
# Connection uses the same SQLSERVER_* env vars, or you can override with flags
sqlq --host myserver --user sa --password secret -d mydb <command>
```

### Commands

```bash
sqlq databases              # List all databases (alias: dbs)
sqlq tables                 # List tables (-s to filter by schema)
sqlq views                  # List views (-s to filter by schema)
sqlq routines               # List procedures and functions (alias: procs)
sqlq find <pattern>         # Find tables, views, routines and columns by name (alias: search)
sqlq describe <object>      # Columns: types, primary key, identity, defaults, references (aliases: columns, cols, desc)
sqlq indexes <table>        # Indexes with key and included columns (alias: idx)
sqlq definition <object>    # SQL source of a view, procedure, function or trigger (aliases: def, source)
sqlq foreign-keys [table]   # Foreign keys from and to a table, or all of them (alias: fk)
sqlq stats [table]          # Row counts and table sizes
sqlq server-info            # Server version and edition (alias: info)
sqlq test                   # Test your connection
sqlq query "SELECT ..."     # Run a read-only query
sqlq query -f query.sql     # Run SQL from a file
sqlq query "..." --pi-out customers.pi.csv   # Write real values to a file (see Data protection)
sqlq config                 # Show settings file locations and resolved connection config
```

Every command accepts an optional `-d/--database` flag to target a specific database without changing your connection config.

Commands that take an object accept `name`, `schema.name` or `database.schema.name`, with `[...]` quoting for unusual names. Without a schema, `sqlq` searches every schema. A name that exists in several schemas is an error that lists the qualified names. An unknown name is an error that lists close matches.

`find` matches the text anywhere in a name. Use `*` and `?` for a wildcard pattern instead, and `-k table,view,routine,trigger,synonym,column` to limit what it searches.

### Output Formats

By default, `sqlq` renders colored tables in your terminal. You can change this:

```bash
sqlq tables --json          # Raw JSON (good for piping to jq)
sqlq tables --plain         # Tab-separated plain text (good for scripting)
```

When stdout isn't a TTY (piped or redirected), it automatically falls back to plain text.

### Global Flags

```
-e, --env <name>         Use a named environment (.env.<name>, SQLSERVER_<NAME>_*)
--auth <type>            Override SQLSERVER_AUTH (sql or entra-mfa)
--tenant-id <id>         Override SQLSERVER_TENANT_ID
-d, --database <name>    Target database
--host <host>            Override SQLSERVER_HOST
--user <user>            Override SQLSERVER_USER
--password <password>    Override SQLSERVER_PASSWORD
--password-stdin         Read password from stdin
--port <port>            Override SQLSERVER_PORT
--encrypt / --no-encrypt Toggle TLS encryption
--trust-cert / --no-trust-cert  Toggle certificate trust
--timeout <ms>           Connection timeout
--max-rows <n>           Max rows returned
--json                   JSON output
--plain                  Plain text output
```

### Examples

```bash
# List tables in the dbo schema
sqlq -d AdventureWorks tables -s dbo

# Find everything named like "product", then inspect it
sqlq -d AdventureWorks find product
sqlq -d AdventureWorks describe Production.Product
sqlq -d AdventureWorks fk Production.Product
sqlq -d AdventureWorks definition Production.vProductAndDescription

# Run a query and pipe to jq
sqlq -d AdventureWorks query "SELECT TOP 5 Name, ListPrice FROM Production.Product" --json | jq '.rows'

# Pipe password securely
echo "$DB_PASSWORD" | sqlq --password-stdin databases

# Read SQL from a file
sqlq -d mydb query -f reports/monthly.sql
```

## As an Agent Skill

You can give a coding agent terminal-level SQL Server access by exposing `sqlq` through an [Agent Skill](https://agentskills.io). The repo includes the skill at [`skills/sqlq/SKILL.md`](skills/sqlq/SKILL.md): all commands, output modes, connection options (Entra MFA, the credential store), the data-protection rules, `--pi-out`, and error handling. Copy the `skills/sqlq` folder into your project's or your global skills directory (for Claude Code, `.claude/skills/` or `~/.claude/skills/`).

## Data protection (`.sqlq-rules`)

A rules file keeps personal data out of query results: `sqlq` hides, replaces or refuses protected columns before any row leaves the process. This is meant for agents that run `sqlq`, so that the real values never reach the model.

### Rules files

`sqlq` reads `.sqlq-rules` from the current directory and from the global folder (`%APPDATA%\sqlq\.sqlq-rules` on Windows, `~/.config/sqlq/.sqlq-rules` elsewhere). When both exist, both apply: a project file adds rules and cannot switch off the global ones. `sqlq config` lists the files it read.

```ini
# Optional, before the first section: refuse queries on a database that no section names.
unlisted block

# Every matching section applies; for one column, block > hide > anon > allow.
[db: EnerityTrade_*, Reporting?]
anon  dbo.UsePlace.UsePlace_GSRN gsrn
anon  dbo.Customer.*Name party
hide  dbo.Customer.Notes
block dbo.Setup.Setup_Value

# An allow list: columns that no rule names are hidden.
[db: Billing]
default hide
allow dbo.Invoice.*
anon  dbo.Invoice.CustomerName party

# No rules: lists the database for "unlisted block" and shows every column.
[db: Sandbox]
```

- `[db: <pattern>, ...]` starts a section. `*` matches any characters and `?` one. A section applies to every column whose own database matches, also when a query reaches another database with a three-part name or through a view.
- `<rule> <schema>.<object>.<column> [kind]`: the object and column parts also accept `*` and `?`. Names compare case-insensitively.
- `default hide` makes the section an allow list: a column that no rule names is hidden. Without it (or with `default keep`), a column that no rule names is shown, so the section is a block list. When several sections match a database, one `default hide` is enough.
- `unlisted block`, on its own line before the first section, refuses every query that runs in or reads a database no section names. A section names a database only with a pattern that has a character other than `*` and `?`: `[db: *]` applies its rules to every database but names none, so each database still needs a section of its own. A section with no rules names a database and protects nothing in it, which allows it as it is. `unlisted keep` (the default) leaves unnamed databases open. When either file has `unlisted block`, it applies; the other file cannot turn it off. Catalog views (`sys`, `INFORMATION_SCHEMA`) stay readable, and the metadata commands (`describe`, `find`, `tables`, ...) still work on unnamed databases, because they show no row data.
- `#` starts a comment.

| Rule | Effect |
|---|---|
| `allow <target>` | Shows the column as it is in a `default hide` section. It never weakens another rule: `allow dbo.Invoice.*` with `anon dbo.Invoice.CustomerName party` fakes the name. |
| `anon <target> <kind>` | Replaces each value with a consistent fake. Fakes keep the format, and the same real value of the same kind gets the same fake in every column, table, database and query, so joins and grouping still work. |
| `hide <target>` | Removes the column from the output, also from `SELECT *`. The query may still use it in `WHERE`, `JOIN` and `ORDER BY`. |
| `block <target>` | Refuses any query that uses the column anywhere, also through `SELECT *`. Use it for credentials, where even a `WHERE ... LIKE 'a%'` filter would reveal the value. |

When anon rules of different kinds match one column, the most specific pattern wins (the one with the most characters other than `*` and `?`, counted in the column part first): `anon dbo.T.*PostalCode postal` beats `anon dbo.T.*Code code`. Two equally specific anon rules of different kinds refuse the queries that use the column.

In a `default hide` section, `allow` on a view column shows that column although the base column is not listed. A computed value over the base column (`UPPER(x)`) is still hidden; allow the base column for that. The `sys` and `INFORMATION_SCHEMA` catalog views are never hidden by `default hide`.

### anon kinds

| Kind | Fake |
|---|---|
| `code` | Same length and character classes (digits, upper- and lower-case letters stay in place); GUIDs stay GUIDs |
| `gsrn` | 18 digits, same first 3 digits (643), valid GS1 check digit |
| `hetu` | Henkilötunnus with a new, real birth date in the same century and a valid control character |
| `ytunnus` | Y-tunnus with a valid check digit |
| `phone` | Same country and operator prefix and the same separators, fake digits |
| `postal` | First 2 digits kept, last 3 fake |
| `ip` | Fake address in the same family (IPv4 or IPv6); a `/n` prefix length is kept |
| `name` | Fake Finnish first and last name |
| `first` | Fake Finnish first name alone, for a column that holds only the first name |
| `last` | Fake Finnish last name alone, for a column that holds only the last name |
| `company` | Fake company name with the same legal form (Oy, Oyj, Ab, Ky, Ry, Tmi, ...) |
| `party` | `company` when the value has a legal form, otherwise `name` |
| `email` | `<first>.<last>@example.invalid` |
| `login` | Fake login in the same shape (UPN, `DOMAIN\user`, `first.last` or a plain name) |
| `street` | Fake street name; the house number keeps its pattern with other digits and letters |
| `city` | Fake Finnish municipality |
| `geo` | A point in the same 10 km cell |
| `text` | Free text with each henkilötunnus, email, phone number (Finnish formats), IBAN and GSRN replaced by the fake of its own kind; everything else stays, including names in prose |

NULL and empty values stay as they are. Values are normalised before faking: trimmed, email and login lower-cased, henkilötunnus upper-cased, and phone numbers compared without spaces and dashes.

The first seven kinds in the table are reversible: they use NIST FF1 format-preserving encryption with a 256-bit key that `sqlq` creates in the OS keychain (service `sqlq`, account `anon-key`) on first use. The other kinds pick from embedded word lists. When two real values draw the same fake, the later one draws again and then gets a number, so two real values never share a fake. Every dictionary fake is remembered in `anon-map.pi.bin` in the global folder, encrypted with the same key.

Write fakes back into queries as you see them: a fake literal compared with `=`, `<>` or `IN (...)` to an anon column is translated to the real value before the query runs, so `WHERE UsePlace_GSRN = '<fake>'` finds the row. A literal anywhere else is never changed. A translated literal may only filter rows: the query is refused when the literal is also compared with a column that is not anon, when a translated number appears a second time in the query, or when a kept output column returns a translated value.

A filter still tells something about the real values: `WHERE Email = '<guessed real address>'` shows by its row count whether the guess is right. Protect columns whose values can be guessed with `block` when that matters.

### Computed output

The query runs on the real values, and each output column is replaced by what it is made of:

| Output column | Result |
|---|---|
| uses a hidden column anywhere (also through `default hide`) | the column is removed |
| passes the values of one anon kind through: the column itself, `UNION`, `GROUP BY`, `MIN`, `MAX`, `ISNULL`, `COALESCE`, a `CASE` branch whose other branches are columns of that kind, `NULL` or `''` | the fake of that kind, the same fake as for the column itself |
| is computed from anon columns: `LEFT`, `CONCAT`, `SUM`, `STRING_AGG`, a `CASE` whose condition tests the value, values of different kinds, or a column beside another constant (`CASE ... THEN 'x' ELSE col`) | a token such as `anon:hhpwgnm4xz` |
| uses protected columns only as `COUNT(col)`, `COUNT_BIG(col)`, `LEN(col)`, `DATALENGTH(col)`, `col IS NULL` or `col IS NOT NULL` of the plain column | the real result |

`LEN`, `COUNT` and `IS NULL` stay real only around a plain column: around a computed value (`LEN(REPLICATE('x', ASCII(col)))`, `COUNT(CASE WHEN col LIKE 'a%' THEN 1 END)`) they give a token. A constant beside a column gives the whole column tokens, because its fake would pair a value the query chose with its fake.

A token is a keyed hash: the same value always gives the same token, in any column and query, so `GROUP BY LEFT(gsrn, 5)` still groups correctly, and a token in a query is not translated back. Tokens do not hide equality: a query that computes a known value (`LEFT(col, 0) + 'A'`) gets that value's token and can compare it with the tokens of other computed values. Like the filter oracle below, this lets a query that sets out to recover values do so piece by piece; the rules keep values from being shown, they do not stop a query written to extract them. A value that the column's kind cannot fake also gets a token. `FOR JSON` and `FOR XML` over protected columns are refused, because a fake cannot be put inside the document.

A result column that the server does not trace to a base table column (an expression, a `UNION` column, a column a view computes) is traced by compiling the query once more as a derived table that returns only that column, found by its position. A column that cannot be traced this way refuses the query.

### Metadata

`describe`, `find`, `indexes`, `fk` and `stats` label protected columns with `[anon:<kind>]`, `[hidden]` (also for a column that `default hide` hides) or `[blocked]`, so the rules are visible before a query is written. `definition` shows the SQL source as it is.

### Raw values to a file (`--pi-out`)

```bash
sqlq query "SELECT * FROM dbo.Customer" --pi-out customers.pi.csv
```

`--pi-out` writes the real values, with no hide or anon, to a file whose name must contain `.pi.` (for example `customers.pi.csv` or `export.PI.json`). A bare file name goes to `~/pi-data` (`%USERPROFILE%\pi-data` on Windows); a path is used as given. `.csv` files are UTF-8 with a BOM and RFC 4180 quoting; `.json` files hold an array of objects. An existing file is only replaced with `--force`, and a failed write removes the partial file. `block` still applies.

The terminal shows only the path, the row count and the column names, and no error message holds a row value. Agent hooks can then refuse every read of a `.pi.` file, so an agent can produce such a file for a person without ever seeing its content.

### Fail closed

When any database on the server matches a section, or a rules file has `unlisted block`, every query runs through the rules. A login without `VIEW ANY DATABASE` cannot see every database, so for it the rules always run. Anything that stops a check refuses the query instead of running it unchecked:

- an error in either rules file (every query and every annotation is refused until it is fixed)
- a query plan that cannot be compiled or read
- a call to a user function that the plan does not inline, or to a multi-statement table function: their reads are not in the plan
- a protected column passed to a built-in table function such as `STRING_SPLIT` or `OPENJSON`
- the `DEBUG` environment variable, because the database driver then logs query text that holds translated values
- a result the server cannot describe (temporary tables, table variables, dynamic results)
- an output column whose source cannot be traced while the query reads protected columns
- a keychain that cannot give the key, or a damaged map file

While rules apply, an error raised while the query runs is reduced to its error number, because SQL Server puts values into messages such as conversion errors. Once a literal has been translated, compile errors are reduced the same way.

The rules need the plan and the result description of each query, so the login needs the `SHOWPLAN` permission in every database a query reads (`GRANT SHOWPLAN TO <user>`). Without it every query in a protected database is refused. A database that no section matches runs as before.

Rules on views protect the base column the view reads, because query plans show base tables. A rule on a view column that the view computes (not a plain column of a table) protects only that column's direct output; prefer rules on base table columns.

## Security

All queries go through multiple validation layers before reaching the database:

- Only SELECT/WITH/SHOW/DESCRIBE/EXPLAIN statements are allowed, one statement per query
- Dangerous keywords (INSERT, UPDATE, DELETE, DROP, EXEC, SELECT ... INTO, OPENQUERY, etc.) and statements that change the session (SET, USE, DECLARE, BEGIN, WAITFOR, etc.) are blocked outside string literals
- Linked-server (four-part) names are blocked, and so are the system objects that return query text or column values outside any table: `sys.dm_exec_*`, `sys.fn_*`, `sys.query_store_*`, `syscacheobjects`, `sys.dm_db_stats_histogram`, `sys.dm_fts_*` and `sys.dm_xe_*`
- SQL injection patterns are detected and rejected
- A TOP clause is automatically added to queries that don't have one
- TLS encryption is on by default
- [Data-protection rules](#data-protection-sqlq-rules) hide, fake or refuse protected columns

The user account needs `CONNECT` and `SELECT` permissions, and `SHOWPLAN` when data-protection rules apply.

## Development

```bash
npm install          # Install dependencies
npm run build        # Compile TypeScript
npm run dev          # Run sqlq with tsx
npm run lint         # ESLint
npm test             # Jest
```

## Troubleshooting

If you can't connect, check these things first:

1. Verify the hostname and port are correct
2. Make sure your encryption settings match the server (Azure needs `SQLSERVER_ENCRYPT=true`, `SQLSERVER_TRUST_CERT=false`)
3. Confirm the user has `CONNECT` and `SELECT` permissions
4. Test with SQL Server Management Studio or `sqlcmd` to rule out network issues

If every query is refused with "the query plan is needed", the login lacks `SHOWPLAN` in a database the query reads, or the rules file has an error (`sqlq config` shows it).

## License

MIT
