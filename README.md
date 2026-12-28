# CAR RADAR JORDAN — Public Actions Runner (Code Only)

This public repository contains **source code and the GitHub Actions workflow only**.

## Privacy & data boundary (non-negotiable)

- **No database in this repo:** `data/radar.sqlite`, any `.sqlite` file, backups, ad payloads, and `.env` files are blocked by `.gitignore` and never committed here.
- **Database stays in the PRIVATE repo:** `tohacars2005-hash/car-radar-jordan-bot` on branch `main` (`data/radar.sqlite`).
  The workflow clones it **outside the public workspace** (`$RUNNER_TEMP/private-db-repo`) into the ephemeral `ubuntu-slim` container and removes it at the end of each job.
- **Scoped cross-repo credential (`DB_REPO_SSH_KEY` secret):** an SSH **deploy key** attached **only** to the private DB repository (`car-radar-jordan-bot`) with read/write permission. It cannot access any other repository, repository secrets, or account settings.
- **`MATRIX_BOT_TOKEN`:** stored only in GitHub Actions Secrets (never in code, URLs, or logs). It is exposed only to the live delivery step when `send_matrix == 'true'` and is explicitly blanked (`''`) during scanning and testing.
- **No public artifacts of SQLite:** snapshots on push failure (if any) are pushed as ordinary commits to a recovery branch **inside the private repo**, never uploaded as public workflow artifacts.
- **Trigger surface:** `workflow_dispatch` only. No `pull_request` or `pull_request_target` triggers, so forked PRs cannot execute code with secrets. `GITHUB_TOKEN` permission is `contents: read` and checkout uses `persist-credentials: false`.

## Workflow (`.github/workflows/runner.yml`)

- Runner: `ubuntu-slim` (1 vCPU, 5 GB RAM, 15-min hard limit; `timeout-minutes: 14`).
- Runtime: **Node.js 24** (`actions/setup-node@v4` with `cache: npm`), `npm ci --prefer-offline --no-audit --no-fund`.
- Concurrency: `group: car-radar-runner`, `cancel-in-progress: false`.
  At most **one** run executes at a time, and GitHub keeps **at most one pending run** per group (newer dispatches replace an older queued pending run), so dispatches cannot pile up or run concurrently.

### Inputs

| Input | Values | Default | Meaning |
|---|---|---|---|
| `mode` | `test`, `live`, `verify` | `test` | `verify` checks `MATRIX_BOT_TOKEN` via `whoami` + room membership only (never clones DB, never sends messages). `test` runs on a temp copy of SQLite only, never pushes, never sends Matrix messages. `live` runs the 3-phase flow on `data_branch`. |
| `data_branch` | branch name | `main` | Branch inside the private DB repo that holds `data/radar.sqlite`. |
| `send_matrix` | `true`, `false` | `true` | In `live` mode, whether Phase 2 sends saved pending ads to Matrix. In `test` mode sends are always disabled. |

### 3-phase flow (live mode)

1. **Verify pre-state:** `PRAGMA quick_check = ok`, row count > 0; cutover flag `data/EXTERNAL_RUNNER_ACTIVE` must exist on `data_branch` (otherwise exits cleanly with no scan/send/push so the private repo's own schedule stays the sole writer).
2. **Phase 1 (scan + save, no Matrix token):** scans OpenSooq + Dooz with unchanged 25 models / 2 pages each, saves new ads as `pending`, verifies `quick_check` and non-decreasing `total`/`sent`, commits **only `data/radar.sqlite`**, pushes to `data_branch` (rebase with `rebase --abort` on conflict, no force-push, retries; no send if push fails).
3. **Phase 2 (delivery):** `npm run send-pending` sends **only** saved pending rows (`should_notify=1 AND sent_at IS NULL`), preserves 4s minimum spacing (`MATRIX_SEND_INTERVAL_MS=4000`), honors `429` / `M_LIMIT_EXCEEDED` `retry_after_ms` (up to 3 retries), reuses the same `txnId` per logical send for idempotency, marks `sent` + `event_id` on success only, and leaves failures pending.
4. **Phase 3 (persist sent status):** commits and pushes only `data/radar.sqlite` (no force-push). On failure, a recovery snapshot is committed to a recovery branch in the **private** repo.

## cron-job.org setup (external every-minute trigger)

GitHub's built-in cron is delayed/dropped; external cron triggers `workflow_dispatch` via REST.

- **Manual prerequisite (only a repo owner can create a PAT):** a GitHub **fine-grained PAT** restricted to **Only select repositories → `car-radar-jordan-runner`** with **only `Actions: Read and write`** permission.
- **URL (no token in URL):**
  `https://api.github.com/repos/tohacars2005-hash/car-radar-jordan-runner/actions/workflows/runner.yml/dispatches`
- **Method:** `POST`
- **Headers (token goes here only):**
  - `Authorization: Bearer <FINE_GRAINED_PAT>`
  - `Accept: application/vnd.github+json`
  - `X-GitHub-Api-Version: 2022-11-28`
  - `Content-Type: application/json`
- **Body (JSON):**
  `{"ref":"main","inputs":{"mode":"live","data_branch":"main","send_matrix":"true"}}`
- **Schedule:** every 1 minute (`*/1 * * * *`). GitHub responds `204 No Content` immediately (well under 1 second).

### Cutover safety

Until `data/EXTERNAL_RUNNER_ACTIVE` is committed to `main` of the private repo, `live` dispatches on `main` exit immediately without touching SQLite or Matrix, and the private repo's `17,47 * * * *` workflow continues uninterrupted. Once cron-job.org dispatches are confirmed working, adding `data/EXTERNAL_RUNNER_ACTIVE` atomically stops the private workflow's bot steps (via its gate) and allows live runs on `main` — never two active scanners at once.
