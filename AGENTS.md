# Repository Guidelines

`AGENTS.md` is the sole maintained repository instruction file. Edit it directly; do not add duplicate instruction files or synchronization workflows.

## Project direction

- `BP602/KickTalk` is an independently maintained breakaway project. Product decisions, fixes and releases are owned here; this is not a staging fork for contributions to `KickTalkOrg/KickTalk`.
- Default to this repository's development and release workflow. Internal PRs may be used for review; do not plan upstream PRs, rebases or automatic upstream synchronization unless the user explicitly selects that work.
- Preserve original attribution, applicable licenses and Git history. Historical upstream comparisons and retained reference checkouts do not create an integration obligation.
- GitHub's fork-network designation is a separate administrative matter. Do not delete/recreate the repository, discard repository metadata, alter someone else's child fork, or remove preserved local refs/checkouts merely to remove the fork label. Detachment requires a preservation plan and explicit approval of any irreversible effects.


## Project planning and maintenance

- Task board: [KickTalk restart](https://github.com/users/BP602/projects/1/views/1), owned by `BP602`, project `1`. Use it as the source of truth for selected work, priorities, dependencies, and completion evidence.
- Read the project README and relevant cards before substantial work. Reuse an existing card where the scope matches; otherwise create a private draft with the outcome, acceptance criteria, sources, and blockers. Do not start unrelated backlog work without a user request.
- Repository issues are not used for tracking; private draft cards on the board are the tracker. Issue-backed cards are legacy: their GitHub issue state is irrelevant to disposition, so archive or update the card rather than commenting on or closing the issue.
- `docs/Restart-board.excalidraw` is the checkout map, not a second live task tracker. Keep its folder roles accurate when checkouts change; maintain task status in GitHub Projects.

### Access

Use the `BP602` account explicitly on this workstation:

```bash
GIT_IDENTITY_ACCOUNT=bp602 gh project view 1 --owner BP602 --format json
GIT_IDENTITY_ACCOUNT=bp602 gh project item-list 1 --owner BP602 --limit 100 --format json
GIT_IDENTITY_ACCOUNT=bp602 gh project field-list 1 --owner BP602 --format json
```

- Reading requires `read:project`; creating/editing draft cards, fields, or project metadata requires `project`. If access fails, report the missing permission and any unsynced updates. Do not claim the board was updated or switch accounts to bypass the failure.
- For one card, use `node scripts/board.mjs find|show|status|body` instead of downloading the board; run it without arguments for usage. Use `item-list` only to review many cards.
- Resolve current field and option IDs from GitHub rather than hardcoding them. If the item count exceeds the returned list, increase the limit or paginate before deciding a matching card is absent.
- Keep the project private. Prefer draft items for recovery/planning work; create public repository issues or publish draft items only when the user requests it. Never include credentials, auth stores, raw request headers, or message contents in task evidence.

### Maintain cards while working

- `Backlog`: historical reports or unselected work. `Ready`: scoped work with prerequisites satisfied. `In progress`: work actually underway. `In review`: awaiting review or acceptance evidence. `Done`: acceptance criteria met with recorded evidence.
- When starting a selected task, move its card to `In progress`. Keep one primary restart card active; delegated subtasks remain within that card's scope.
- Update the card at meaningful checkpoints, scope changes, and blockers, not for every tool call. Record decisions and the specific information needed to unblock work.
- There is no `Blocked` status in the current workflow. Keep unstarted blocked work in `Backlog` with a `Blocked by` section; use `In review` only when implementation is complete and review or validation is pending. Do not leave blocked work marked `Ready` or actively `In progress`.
- Move a card to `Done` only after exercising the changed behavior and satisfying its acceptance criteria. Record the result, relevant commit/PR or file references, and any untested behavior or unresolved failures. A successful build alone does not prove live chat or sending works.
- Before handoff, sync the relevant card's status and evidence, or explicitly report why it could not be synced. Do not mark preservation, consolidation, or fixes complete merely because a plan was written.
- Revalidate historical issues and PRs against current code, discussion, and GitHub state before changing their disposition. Do not bulk-close old cards, alter the workflow, or treat old performance/security claims as current findings without evidence.

### Recovery boundaries

- Preserve all checkouts, stash objects, and uncommitted/untracked work before integration. An ordinary clone does not preserve dirty files or all stashes.
- A board card is not permission to pop/drop stashes, hard-reset, prune refs, force-push, delete branches, or mass-apply an old cherry-pick script. Require explicit authorization for destructive recovery actions.
- Keep unrelated old work archived for selective review. Do not import the entire testing branch or begin a framework migration as part of establishing the restart baseline.

### Daily development

- `~/Code/KickTalk` on local `main` is the canonical daily checkout. `~/Code/KickTalk-restart` is retained for integration and recovery, not daily work; removing it requires explicit approval.
- Start selected work on a small, short-lived `fix/*`, `feat/*`, or appropriate Conventional Commit topic branch from local `main`. Keep the existing lockfile-respecting install and acceptance-evidence workflow.
- In a new worktree, link the dependencies: `ln -s "$(git rev-parse --path-format=absolute --git-common-dir)/../node_modules" node_modules`. Run `npm ci` there only when the branch changes dependencies or builds an installer; an app packaged from linked dependencies does not start. Each full copy adds about 5,500 folders; a hundred of them exceeded the system's file-watcher limit for any tool that watches the whole checkout.
- The checkpoint, archive locations, and exact recovery snapshot are documented in [README.md](README.md#restart-baseline). Recover historical edits in a separate worktree; do not reapply the pre-promotion snapshot onto daily `main`.
- Promotion is a local development checkpoint. It does not authorize a push, release, branch deletion, or stash cleanup, and it does not resolve the recorded failed-send or dependency risks.

### Waiting for things

- Do not guess with a fixed `sleep`. Poll the state the next step needs (a port that answers, a log line, a file) every 0.5 to 1 second, with a deadline that fails with a clear message.
- To wait for another agent or a background job, use the tool that returns when it reports, not a long `sleep`.
- A fixed wait is right only to show that something does not happen. Say so in a comment.

### Agent scratch files

- Use `<workspace>/.scratch/` for temporary scripts, logs, screenshots, and other disposable agent artifacts instead of `/tmp` or other paths outside the workspace. This avoids unnecessary permission prompts for out-of-workspace writes.
- Create task-specific subdirectories as needed. When a tool supports a temporary-directory setting, point it there (for example, set `TMPDIR` to the absolute path of `<workspace>/.scratch/`).
- Keep `.scratch/` gitignored. Never commit scratch artifacts or delete another task's files.

## Electron‑Vite Patterns

- App stack: electron‑vite + React. Prefer electron‑vite conventions over raw Electron.
- Preload loading: from main, point to the built preload (e.g., `join(__dirname, '../preload/index.js')`); in ESM, use `fileURLToPath(new URL('../preload/index.js', import.meta.url))`.
- Security: keep `contextIsolation: true`; avoid direct Node APIs in renderer.
- Assets: resolve via Vite URLs (e.g., `new URL('./icon.png', import.meta.url)`).
- Docs: when unsure, use Context7 to consult electron‑vite/Electron/Vite docs and confirm patterns.

## Project Structure

- Source root: `src/`
- Main (Electron, Node context): `src/main/`
- Preload bridges: `src/preload/`
- Renderer (React): `src/renderer/src/**` (components, hooks, assets, styles)
- Telemetry: `src/telemetry/**`, `src/renderer/src/telemetry/**`
- Build output: bundled `out/`; installers in `dist/`
- Config: `electron.vite.config.mjs` (main, preload, renderer builds)
- Docs/examples: `docs/`; load/perf artifacts: `tests/`

## Preload Bridges

- API surface: expose minimal, purpose‑built functions via `contextBridge.exposeInMainWorld`.
- Isolation: keep `contextIsolation: true` and avoid exposing raw Node.
- Contract: document each exposed method and validate inputs on the main side.

## IPC Model

- Request/response: main registers `ipcMain.handle('channel', fn)`; renderer calls `ipcRenderer.invoke('channel', payload)`.
- Events: use `ipcRenderer.send`/`ipcMain.on` for fire‑and‑forget; prefer namespaced channels like `app:settings:get`.
- Safety: validate/sanitize payloads in main; avoid wildcards and dynamic eval.
- Example: renderer `await window.electron.ping()` ↔ main `ipcMain.handle('ping', () => 'pong')`.

## Env & Secrets

- Access: use `import.meta.env` with electron‑vite’s scoped prefixes.
- Default prefixes (active):
  - Context‑scoped: `MAIN_VITE_*` (main), `PRELOAD_VITE_*` (preload), `RENDERER_VITE_*` (renderer)
  - Shared non‑secrets: `VITE_*`
  - Unprefixed keys are ignored by Vite.
- KickTalk naming:
  - Use `MAIN_VITE_KT_*`, `PRELOAD_VITE_KT_*`, `RENDERER_VITE_KT_*` for app‑specific vars per context.
  - Avoid bare `KT_*` in renderer; it is not exposed via `import.meta.env` with the default config.
  - If you need bare `KT_*` available, add an `envPrefix` override in `electron.vite.config.mjs` (not enabled now).
- Secrets: keep in `process.env`/`MAIN_VITE_*` (main only); never expose secrets to renderer.
- Setup: create `.env` from `.env.example`. Packaging excludes docs/tests—avoid bloat.

## Telemetry

- Instrumentation: OpenTelemetry under `src/telemetry/**` and `src/renderer/src/telemetry/**`.
- Export: send traces/metrics directly to Grafana Cloud via OTLP HTTP (no collector).
- Config: set OTLP endpoint/keys via `.env` using main‑safe prefixes (see “Env & Secrets”). Never expose secrets to renderer.

## Testing

- GUI tests must not open or activate windows on the maintainer's desktop. Use a separate headless display/compositor, or keep windows hidden from construction through teardown. Never fall back to the desktop if isolation fails; report the unverified visual or focus behavior. Do not call `focus()` or activate/restore test windows on the maintainer's display.
- Runner: Vitest. `npm test` runs every suite; `npm run test:coverage` adds a v8 coverage report for `src/` and `utils/` (text summary, HTML in `coverage/`). CI runs `npm run lint` and `npm run test:coverage` on Node 22 and 24 for every push and PR to `main`; lint fails only on errors. CI skips the installers when only files listed in `scripts/ci-needs-packaging.mjs` changed since the last green run.
- While working, run `npm run test:changed`: it picks the tests affected by uncommitted changes, or by everything since a commit with `-- --base main`. Use it instead of plain `vitest --changed`, which misses tests that load main-process code with `createRequire`. Run the whole suite once before a merge.
- Shared store harness lives in `tests/support/`: `storeIsolation.js` (stubs the connection manager, fetch queue, cosmetics, 7TV and Kick API modules the real ChatProvider store imports), `componentStubs.js` (badge and mod-action components), `messageStubs.js` (MessageParser and timestamp formatting) and `memoryLocalStorage.js` (in-memory `localStorage` for jsdom suites). Import the helpers a suite needs before its first store import; their `vi.mock` calls apply only to modules imported after them. A suite that needs a different variant keeps its own `vi.mock` for that module.
- Environments come from `test.projects` in `vitest.config.mjs`: `node` (default) runs every test file, and `jsdom` runs only the files listed in `jsdomTests`. Do not add `// @vitest-environment` comments; add a new DOM suite to `jsdomTests`. Run one project with `npx vitest run --project jsdom`.
- Run `npm run test:realtime` for the controller, IPC adapter, room-manager/7TV routing and collector/analyzer suites in `tests/kickRealtime*.test.js` (all but `kickRealtimeSession`; the gateway fixture they share is `tests/support/realtimeFixture.js`), `tests/connectionManager.test.js` and `tests/eventAnalyzer.test.js`.
- Run `npm run test:messages` for failed-send association, safe reasons, timeout uncertainty, confirmation/retry transitions, actual message server rendering and real OpenTelemetry SDK span export in `tests/failedSends.test.jsx`, plus reply-thread badge rendering in `tests/replyThreadBadges.test.jsx`. These suites use the installed React DOM server renderer without adding a DOM test dependency. SDK in-memory export callbacks need a 1 ms fake-timer advance before flushing; do not drain pending 30-second confirmation timers accidentally.
- Run `npm run test:live` for going-live notification rules (offline-to-live only; silent initial, stale and repeat events; per-streamer opt-in; sound gating) in `tests/liveNotifications.test.jsx` and the main-process notifier and payload validation in `tests/liveNotifier.test.js`. Never trigger a real Kick event for this; inject synthetic realtime publications. To count real notifications in an app smoke run, wrap `Notification.prototype.show` from the main-process inspector; `dbus-monitor` reports two `Notify` calls per notification on this workstation because the notification daemon forwards each call.
- Transport fixtures use real loopback HTTP/WebSocket traffic and synthetic credentials; tests must not access Kick or a saved account.
- For local checks, build with `npm run build:local`: it rebuilds only main, preload or renderer when their inputs changed, and nothing otherwise (`-- --force` rebuilds all). CI and packaging use the full `npm run build`.
- E2E: `npm run build:local`, then `npm run test:e2e` runs the Playwright specs in `e2e/` (one test per file), each in its own headless Gamescope session; see README "GUI smoke tests". For the whole suite, use the Xvfb mode described there: it runs specs in parallel and is several times faster. It uses most of the machine, so start it through `scripts/test-lane.sh` without `--shared`. Not run in CI.
- When several agents or worktrees run heavy commands at once, start each through `scripts/test-lane.sh`. Use `--shared` for builds, unit tests and GUI specs that only pass or fail; it also limits their workers, without which overlapping unit runs fail on timeouts. Use no flag for anything that reports CPU or timing numbers; it then runs alone. Do not write a new lock or copy a spec runner per task: run a one-off spec with `KT_SPEC=.scratch/<task>/<name>.spec.mjs scripts/test-lane.sh [--shared] npm run test:gui-spec`.
- For React component tests, use React Testing Library with Vitest. Naming: `Component.test.jsx`; colocate or use `__tests__/`.
- Keep tests deterministic and isolated; stub Electron bridges only at their public seam.
- Live sends, deletions and moderation require explicit approval for the exact account, room and action. Verify the target immediately before the mutation; never infer it from an asynchronously changing active composer or automatically retry a live test message.

## Dev & Build

- See `README.md` for development commands (`npm run dev`, build/package, lint/format).

## Commits & PRs

- Conventional Commits (`feat:`, `fix:`, `chore:`, `build:` …).
- PRs: include description, linked issues, before/after screenshots for UI changes, and risk/telemetry notes.
- CI hygiene: run lint/build locally; do not commit `dist/`.

## Releases

- When creating new releases, use `docs/Release-notes-template.md` as the structure template.
- Create release notes file as `docs/Release-notes-v{VERSION}.md` following the template format.
- Only include sections that have actual content (omit empty sections).
- Update both local markdown files and GitHub release notes to match.

# When you need to call tools from the shell, **use this rubric**:

- Find Files: `fd`
- Find Text: `rg` (ripgrep)
- Never run `grep -r` or `find .` from the repository root. They ignore `.gitignore` and walk every checkout in `.worktrees/` plus `.scratch/`, which takes about 30 seconds instead of milliseconds.
- `rg` and `fd` skip ignored and hidden files without saying so. To search a worktree or scratch folder, pass its path (`rg <pattern> .worktrees/<name>`). To include tracked dotfiles such as `.github/`, use `git grep`.
- Find Code Structure (TS/TSX): `ast-grep`
  - **Default to TypeScript:**  
    - `.ts` → `ast-grep --lang ts -p '<pattern>'`  
    - `.tsx` (React) → `ast-grep --lang tsx -p '<pattern>'`
    - `.js` → `ast-grep --lang js -p '<pattern>'`
    - `.jsx` (React) → `ast-grep --lang jsx -p '<pattern>'`
    - JSON → `ast-grep --lang json -p '<pattern>'`
  - For other languages, set `--lang` appropriately (e.g., `--lang rust`).
- `lsp`: `jsconfig.json` decides which files the language server knows, and `.lsp.json` makes it wait for the project instead of answering early from one file. A worktree without `jsconfig.json` gets incomplete references; confirm those with `rg`.
- Select among matches: pipe to `fzf`
- JSON: `jq`
- YAML/XML: `yq`

If ast-grep is available avoid tools `rg` or `grep` unless a plain‑text search is explicitly requested.