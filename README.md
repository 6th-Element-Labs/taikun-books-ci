# Taikun Books

Web accounting for Taikun in the United States. A headless Frappe Books engine owns a SQLite database. A typed HTTP API and an MCP server call the same accounting operations. A thin Tabler client provides browser access.

**Current release: 0.1.0.** Company setup, accounting documents, posting and cancellation, four inherited reports, Bank Feed, statement reconcile, year-end close, roles, request receipts, version checks, period locks, and a browser workspace are implemented. Email intake, agent scheduling, cash-flow and aged reports, and US filing features are not implemented yet.

## Run locally

Use Node 22 LTS (the CI runtime):

```sh
npm ci
npm run build
npm start
```

Open `http://127.0.0.1:8140`. On first start, the owner access key is written to `.data/owner.token` with private file permissions. Sign in and configure the company, fiscal year and bank account name. The app starts with no company transactions or example balances.

`BOOKS_DATA_DIR` changes the data directory. `BOOKS_PORT` changes the localhost port. `BOOKS_ORIGIN` must match the browser/API origin, including the port. An HTTPS reverse proxy can expose the service with its public origin configured. The service is hosted at [books.taikunai.com](https://books.taikunai.com) on the banking and year-end release. The live company is configured.

## API and MCP

- `POST /api/v1/operations/<operation>`: typed operations such as `document.create`, `document.submit`, `document.get`, and `report.run`.
- `GET /api/v1/contract`: authenticated machine-readable operation schemas.
- `POST /mcp`: MCP Streamable HTTP. Use `Authorization: Bearer <access-key>`.
- `GET /healthz` and `GET /readyz`: process and engine readiness.

Create an attributed agent credential with:

```sh
node dist/server.cjs credential agent:bookkeeper bookkeeper
```

The command writes the token to a private file and prints its path. Roles are `reader`, `bookkeeper`, and `admin`. Tokens do not go in URLs, source files, or browser local storage. All actors are scoped to Taikun. Revoke with `node dist/server.cjs credential revoke <identity>`. Do not delete the last principal from `auth.json`. If `auth.json` is missing beside `taikun.sqlite`, restore the registry. Do not start the service to mint a new owner.

## Verify

```sh
npm run check
npx playwright install chromium
npm run test:browser
```

The transport and contract layer is typechecked. The inherited engine is bundled for Node and verified by its original tests plus transactional foundation tests. The legacy desktop tree is preserved for source lineage but is not built or served.

## Repository topology

| Repository                         | Role                                                          |
| ---------------------------------- | ------------------------------------------------------------- |
| `6th-Element-Labs/taikun-books`    | Private canonical source                                      |
| `6th-Element-Labs/taikun-books-ci` | Public trusted CI workflow and disposable source snapshots    |
| `frappe/books`                     | Upstream source; pinned origin recorded in `docs/UPSTREAM.md` |

See `docs/CI.md`, `docs/ARCHITECTURE.md`, and `docs/BUILD-PLAN.md`.

## License

Derived from Frappe Books, copyright its contributors, licensed AGPL-3.0-only. See `LICENSE` and `docs/UPSTREAM.md`. Third-party assets retain their own licenses. A public CI repository is a verification mechanism, not a licensing boundary.
