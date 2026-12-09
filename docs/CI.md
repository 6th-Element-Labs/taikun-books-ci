# Private canonical source and public verification

This follows Taikun Pulse's repository topology.

- Private source: `6th-Element-Labs/taikun-books` (`origin`).
- Public CI: `6th-Element-Labs/taikun-books-ci` (`ci`).
- Original Frappe source: `frappe/books` (`upstream`).

The public repository's default branch holds `ci/verify.yml` as `.github/workflows/verify.yml` plus a verification-only README. A run uses that trusted workflow to check out a disposable `ci/<private-source-sha>` ref. It checks the source commit marker and verifies the Git tree after removing transport markers.

## Run

1. Run `npm run check` and browser checks when needed.
2. Commit the source and review tracked paths. Never commit runtime databases, credentials or customer evidence.
3. Run `npm run ci:public`. This pushes the exact commit to private origin, prepares/scans a source-only snapshot, publishes it to public CI, and dispatches the trusted workflow.
4. Inspect the run with `gh run view <id> --repo 6th-Element-Labs/taikun-books-ci`.
5. After success, run `npm run ci:record -- <id>`. This records `taikun-books-ci/gate` on that exact private SHA and removes its disposable public ref.

`node scripts/taikun/public-ci.mjs --prepare` only prepares and scans the export. The script requires a clean committed tree. The public tree contains source, not private Git history. Publishing a source snapshot is intentional; deleting the disposable ref is not a claim that published source becomes secret again.

The CI status proves the exact tested source, not deployment or completed product scope. Branch protection and PR/merge automation should use the canonical status. The initial bootstrap is a direct first commit; subsequent source delivery should go through private PRs. No third-party private token is stored in the public repository, and checkout credentials are not retained while source tests run.

## What the gate checks

- Typecheck the new transport, auth and contract modules.
- Bundle the headless engine with no Electron main/Vue screen dependency.
- Test engine transactions, retries, roles, version conflicts, periods and HTTP/MCP parity.
- Run inherited Node test files and their original assertions.
- Validate browser JavaScript syntax and whitespace.

Browser layout/interaction checks run separately using synthetic records and an isolated temporary database. Local screenshots live under ignored `.evidence/` and are not exported.
