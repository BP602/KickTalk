# Kick Talk

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/BP602/KickTalk)

A desktop chat client for Kick with optional Twitch chat. Use either platform on its own, or pair a Kick channel and a Twitch channel in one tab.

Designed & Developed by Dark
Developed by ftk789

## Project direction

`BP602/KickTalk` is an independently maintained breakaway from the original KickTalk project. Development and releases are owned here; changes are not prepared as upstream PRs or tied to an upstream rebase/synchronization plan. Internal PRs can still be used to review work in this repository.

Original authorship, applicable license obligations and Git history are retained. GitHub's fork-network label is administrative metadata, not the project's development strategy; changing that relationship must not silently discard repository data or someone else's child fork.

## License

The `BP602/KickTalk` contributions are licensed under the [GNU General Public License, version 3](LICENSE). Inherited material and bundled third-party components retain their applicable licenses and notices.

Packaged builds include the KickTalk license and the SIL Open Font Licenses for [Inter](resources/licenses/Inter.txt) and [IBM Plex Sans](resources/licenses/IBM-Plex-Sans.txt) in the app's `resources/licenses` directory. The Plex WOFF2 assets are from IBM's published `@ibm/plex-sans-variable@1.0.0` and `@ibm/plex-sans@2.0.0` packages.

The [Carbon Design System](https://carbondesignsystem.com/) controls used in Settings, chat and its dialogs include the [Apache-2.0 license](resources/licenses/Carbon.txt) and [third-party notices](resources/licenses/Carbon-Third-Party.txt) in the same directory.

## Privacy

[PRIVACY.md](PRIVACY.md) lists what the app sends over the network. The Windows installer shows it during an interactive install, followed by options for automatic updates (on by default) and diagnostic telemetry (off by default). The app applies those choices once on its next start; Settings can change them afterwards. Silent installs and auto-updates skip both pages and leave existing settings unchanged.

## Themes

Choose **Settings → App → General → Theme → Swiss Modernist** for an engraved channel banner and a columnar chat log. Wide windows put channels on the left. The timestamp column and local performance strip start enabled; change them in **Chat → Appearance** and **Chat → Performance**. Swiss Modernist remembers those two choices separately.

Choose **Settings → App → General → Theme → Cobalt Phosphor** for an illustrated CRT layout. Numbered chatrooms sit below the composer, or along the left edge in wide windows when tab wrapping is off. The header shows which platforms are live. The artwork and scanlines are static.

Changing themes applies immediately and persists across restarts. Choose **Default** to return to the green interface with tabs at the top.

## UI scale

Chat, tabs, Settings and dialogs use tighter spacing. Chat messages and drafts use IBM Plex Sans at 14 px with a 20 px line height at 100% zoom. The rest of the interface uses Inter.

With the main app window focused, use `Ctrl+-` to reduce text and spacing, `Ctrl++` to enlarge them, and `Ctrl+0` to reset to 100%. Use `Cmd` instead of `Ctrl` on macOS. **Settings → App → General → Zoom** sets the same value (80% to 150% in 10% steps); the slider follows keyboard zoom while Settings is open.

The selected zoom is saved and restored after startup and page reloads.

## Chat refresh

In **Settings → Performance**, drag **Chat FPS limit** from 15 to 360 FPS (default 60). Lower it to save resources or match your monitor’s refresh rate. **Uncapped** uses every available display frame, except while chat is paused (scrolled up), when the list refreshes at most every 250 ms even on **Uncapped**. **Custom** uses a batching interval; previous positive batching settings carry over here. The limit controls when the list refreshes, not how many messages it accepts. Kick and Twitch continue receiving while you scroll back. A combined tab refreshes both together.

**Kick chatroom limit** and **Twitch chatroom limit**, also in **Settings → Performance**, cap how many chatrooms you can open on each platform (default 20 each; up to 50 Kick and 60 Twitch). A combined Kick and Twitch tab uses one of each. More Kick chatrooms mean more requests to Kick at startup and reconnect, and Kick may temporarily refuse them so that some chatrooms don't load. Twitch connects at most 20 channels every 10 seconds and opens extra connections as needed. Lowering a limit doesn't close open chatrooms; it only blocks adding more.

At startup, KickTalk subscribes to all saved Kick rooms right away. It loads history and emotes for the rooms on screen first, including split panes. Background rooms can still receive new messages and mentions while their history loads.

After Kick chat reconnects, KickTalk checks recent history for messages it missed. If it can’t verify that the history covers the outage, it marks the gap in chat. Long outages can exceed the history Kick provides. KickTalk keeps retrying a dropped Kick connection, backing off up to 45 seconds between attempts, and tries at once again when the network returns or the app resumes.

Kick and Twitch chat clears affect only the platform that sent them, even in a combined tab. Live 7TV emote-set, paint and badge updates apply to both platforms. When the two halves of a combined tab share an emote set, the change appears once in that tab.

Twitch chat shows subscriptions, gifts, raids, announcements, cheers, visible channel-points rewards, chat modes and your own messages held by AutoMod. KickTalk checks Twitch live status once a minute while you're signed in, so stream start and end rows can appear up to a minute late.

Turn on **Streamer & moderator events** in **Settings → Accounts** to grant Twitch extra read permissions. In your own channel this adds polls, predictions, hype trains, goals, charity events, ad breaks and custom reward redemptions. In channels you moderate it adds typed moderation notices and shoutouts. Polls and predictions are display-only. Without the extra permissions, Twitch only tells KickTalk that a user's messages were removed, not whether they were banned or timed out.

**Message Removal Notices** in **Settings → Chat Events** applies to both Kick and Twitch and is off by default. When off, affected messages already in scrollback stay visible but dimmed, without a generic notice. Turning it on hides those rows and shows a generic notice if no specific ban or timeout notice is shown. Individual message deletions, full chat clears, and the **Bans** and **Timeouts** settings are unchanged.

Hover over or focus **Chatters** to see incoming messages per second over the last minute. Open Chatters to keep the rate visible. A paired tab combines Kick and Twitch. This rate follows the open rooms even while you scroll back or switch tabs, without enabling the performance overlay.

Enable **Show chat performance** for a local readout above each composer. **In** and **Mounted** show messages per second averaged over the last 60 seconds, or since measuring began if sooner. The rates update every second, so one message every six seconds reads **0.17 msg/s**. **In** excludes history, muted senders and local echoes. **Mounted** counts first appearances in the virtualized list, not physical frames.

**Pending** is the current number waiting to mount. **Skipped** counts lines passed over without mounting in the last sample; they can still be in scrollback. **p95** is the 95th-percentile delay from store arrival to first mount in that sample. Reading history or hiding the window pauses the meter and clears the averaging window.

Watch for sustained pending counts, skips and rising delay during bursts. A large batch can exceed the viewport even when the newest line is current. The meter does not measure network loss, GPU presentation or monitor refresh rate. To replay a synthetic paired burst without a login, build the app and run `npm run test:e2e -- chat-refresh` (see GUI smoke tests).

## External player defaults

Enable Streamlink in **Settings > External Players** after installing Streamlink and mpv. Streamlink integration is off by default; the separate Kick Low Latency and Twitch Low Latency switches are on by default. Fresh settings use this command for a Kick channel:

```bash
streamlink "https://kick.com/CHANNEL" best \
  --kick-low-latency \
  --player mpv \
  --player-args="--cache=no --speed=1.01"
```

Twitch channels open at `https://www.twitch.tv/CHANNEL` with `--twitch-low-latency` in place of `--kick-low-latency`. Streamlink 7.5.0 and later filter out Twitch ads without an option; KickTalk does not pass the deprecated `--twitch-disable-ads`. To avoid ads with Twitch Turbo, set up Streamlink's own Twitch authentication; **Settings > External Players > Twitch Turbo** opens [its guide](https://streamlink.github.io/cli/plugins/twitch.html#authentication). KickTalk's Twitch sign-in cannot be used for this.

Kick Low Latency controls the standalone `--kick-low-latency` flag on Kick launches, and Twitch Low Latency controls `--twitch-low-latency` on Twitch launches. When on, a switch adds its flag once; when off, it omits the flag even if Custom Arguments contains saved copies. Neither flag is passed to the other site. Profiles without a saved switch use the on default. Saved Custom Arguments are not rewritten.

Player options stay in Custom Arguments via `--player-args`. To use the fresh defaults in an existing profile, select quality `best`, set Player Command to `mpv`, set Custom Arguments to `--player-args="--cache=no --speed=1.01"`, and turn on Kick Low Latency and Twitch Low Latency. An empty Player Command uses Streamlink's player auto-detection; empty Custom Arguments adds no custom options and does not change the toggle.

Settings changes apply to the next stream launch, not a player already running. Saved player commands and custom arguments, including explicitly cleared fields, are preserved across Settings reloads.

Custom Arguments supports single/double-quoted values and escaped spaces or quotes. Values are passed directly to Streamlink without a shell; variables and command substitutions are not expanded. Unmatched quotes produce an error before launch.

Run `npx vitest run tests/streamlinkArgs.test.js` for argument parsing and low-latency toggle regressions.

## Restart baseline

`~/Code/KickTalk` on local `main` is the canonical daily checkout. The original approved application revision is `2681e28`; the signed `restart-checkpoint-2026-10-11` tag identifies the promoted checkpoint, including the operating guide and checkout map. Accepted topic upgrades are merged locally after their recorded checks. This does not publish a release or push `main`.

`~/Code/KickTalk-restart` is a retained integration worktree on `restart/baseline`, not a second daily checkout. The other checkouts remain historical recovery sources. Folder roles are in `docs/Restart-board.excalidraw`; selected work and verification evidence live in the project linked from [AGENTS.md](AGENTS.md#project-planning-and-maintenance).

The scoped Linux validation covered startup, saved zoom across restart, saved channels, channel switching, fresh Kick messages, badges/emotes, the 7TV picker, and simulated socket reconnect with live rendering afterward. The user reported "works well" after the normal-send/reply prompt. OS suspend/resume, outage message replay and Windows/macOS packaging were not tested. The earlier isolated failed send, a broken channel thumbnail, repeated connection notices and telemetry diagnostics remain unresolved. Electron is now on the supported line documented below; audit advisories and packaging/update validation remain release blockers.

### Daily work

Start each selected task from local `main` on a small, short-lived branch:

```bash
cd ~/Code/KickTalk
git switch -c fix/short-topic main
npm ci
npm run dev
```

Use `feat/short-topic` for features. Keep one primary card active, exercise its acceptance criteria, and record evidence on the GitHub Project. Integrate approved work through a normal merge or PR; do not force-push or rewrite preserved history. On this workstation, use the `BP602` identity as documented in [AGENTS.md](AGENTS.md#access).

On GNOME Wayland, pass the tested Electron platform flag through electron-vite:

```bash
npm run dev -- -- --ozone-platform=wayland
# Run an existing production build:
npm run start -- --skipBuild -- --ozone-platform=wayland
```

### Recover preserved work

The original `feat/chat-scroll-performance` branch remains at `c712c1a`. Its five pending tracked-file changes and untracked checkout map were saved without applying or dropping any previous stash:

- Snapshot: `84b80065b1baf478046ad54d48be3964962ee888`.
- Stable local ref: `refs/recovery/restart-pre-promotion-20261011`.
- All 12 previous stashes remain; use object IDs because stash positions change.
- Full original-checkout archives: `~/Backups/KickTalk/20261011T123416Z`.
- Cutover Git/pending-work archive and accepted app-profile archive: `~/Backups/KickTalk/promotion-20261011T185745Z`.

Archives are private, same-disk backups and may contain credentials; do not publish them. Ignored local files and tool state remain in the canonical folder. No historical branch, stash, archive or temporary integration checkout was deleted.

Recover the old pending edits only in a separate worktree when deliberately reviewing them:

```bash
cd ~/Code/KickTalk
git worktree add -b recovery/pending-20261011 ../KickTalk-recovery c712c1a
git -C ../KickTalk-recovery stash apply 84b80065b1baf478046ad54d48be3964962ee888
```

That snapshot includes changes already integrated into the checkpoint; do not apply it wholesale onto daily `main`. To inspect the checkpoint without disturbing daily work, use `git worktree add --detach ../KickTalk-checkpoint restart-checkpoint-2026-10-11`. Require explicit approval before deleting recovery refs, stashes, branches, worktrees or archives.

## Recommended IDE Setup

- [VSCode](https://code.visualstudio.com/) + [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) + [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode)

## Project Setup

### Install

```bash
$ IBM_TELEMETRY_DISABLED=true npm ci
```

Use `npm ci` for contributor setup and CI. It installs `package-lock.json` without rewriting it and runs the project install/rebuild scripts; do not use `--ignore-scripts`, `--legacy-peer-deps`, or `--force` for the normal install. Commit manifest and lockfile changes together when deliberately updating dependencies. The project `postinstall` runs Electron's official `install-electron` command before rebuilding app dependencies. This supplies the executable and `path.txt` required by electron-vite 4 without a manual first invocation. Installation needs network access unless the binary is cached.

Keep `IBM_TELEMETRY_DISABLED=true` when installing or updating dependencies. Carbon's npm install hook uses this to skip IBM's development and CI telemetry; it does not affect KickTalk's in-app diagnostics setting. Both GitHub workflows set it automatically. In PowerShell, run `$env:IBM_TELEMETRY_DISABLED = 'true'` before `npm ci`.

Electron 44 tooling requires Node.js >=22.12.0. The Linux checks use Node 24.21.0 and npm 11.19.0. The old `.npmrc` contained only pnpm hoisting settings; these were removed because npm does not support them.

The original Electron 37 baseline was verified from a fresh local clone with `npm ci`: lockfile unchanged, all 831 installed package versions matching the lock, and no invalid/extraneous dependencies or peer-conflict warnings. Its production build and Electron main window/Settings smoke passed with an isolated profile. Lint completed with 0 errors and 326 existing warnings. Audit counts and unsuppressed install warnings are recorded on the dependency reproducibility project card; Windows/macOS packaging and live chat were not exercised by that install check.

Use the locked tree for subsequent upgrades. Clean installation and the scoped normal-use validation do not resolve security advisories or establish release readiness.

### Electron runtime upgrade

Electron is pinned to `44.7.0`, the latest stable checked on 2026-10-11. The [official schedule](https://releases.electronjs.org/schedule) gives Electron 44 an end-of-life date of 2027-03-02; support was rechecked on the local integration day. [44.7.0 release metadata](https://releases.electronjs.org/release/v44.7.0) lists Chromium `152.0.7977.130`, Node `24.21.0` and V8 `15.2.124.28`. The older restart checkpoint retains Electron 37 for comparison and recovery.

Only Electron and its required installer/type dependency graph change. React, Vite, electron-vite, builder and updater remain on their locked versions. No application-code migration was needed for the [documented breaking changes from 38 through 44](https://www.electronjs.org/docs/latest/breaking-changes):

| Major | Compatibility review |
| --- | --- |
| 38 | Native Wayland selection replaces `ELECTRON_OZONE_PLATFORM_HINT`; no source usage. `ORIGINAL_XDG_CURRENT_DESKTOP`, `plugin-crashed`, routing-ID APIs and protocol `session:null` behavior are unused. The app sets workspace visibility but never queries `isVisibleOnAllWorkspaces()`. macOS 11 support ends. |
| 39 | No `--host-rules`, desktop audio capture or offscreen shared-texture rendering. Local app windows deny `window.open` and open external links in the browser; remote login pages can now create resizable popups. No app popup customization needs migration. |
| 40 | Renderer copies use `navigator.clipboard`, not Electron clipboard. No macOS dSYM download workflow. |
| 41 | No PDF WebContents detection, cookie-change cause handlers or Linux `showHiddenFiles`. Authentication still reads cookies with `cookies.get()`. |
| 42 | Electron's package no longer downloads its binary in `postinstall`. The app explicitly runs official `install-electron` before its existing rebuild step: without this, electron-vite 4 reads a missing `path.txt` and fails with `Electron uninstall` after clean `npm ci`. Cookie clearing supplies only `storages`, not removed `quotas`. No offscreen scaling or named-image `hslShift` usage. macOS notifications require signing; macOS behavior remains untested. |
| 43 | Rounded corners are already explicit. Custom titlebar CSS is not Window Controls Overlay. No bitmap conversion, extension CSS injection or removed `showHiddenFiles`. The audio-file chooser has no `defaultPath`, so its initial directory now follows Downloads/home. |
| 44 | No Node-enabled subframe workers, DevTools extensions, client-certificate handler, Electron `net.request`, ANGLE library replacement, Unity API, Electron clipboard or login-item attributes. Renderer Node integration remains disabled. macOS now requires 13+. Windows x86 and Linux ARMv7 binaries are unavailable; configured Windows builds are x64, and macOS builds x64/arm64. |

`src/main/index.js` retains `contextIsolation:true`, `nodeIntegration:false` and the existing unsandboxed preload (`sandbox:false`). Preload dependencies were not refactored. Session cookie reads/clearing need no migration; the app has no protocol handlers, webRequest hooks or permission handlers affected by this review. Internal tab drag/drop uses DOM adapters, not native file paths.

Linux verification uses a fresh guest profile, not the maintainer's login: clean `npm ci`, first binary invocation, production build, main window, Settings IPC, public channel HTTP lookup, a fresh Kick WebSocket message matched to the rendered chat, tab creation/reordering, drag-to-split and physical pane resizing. Saved zoom `0.8` survived reload and process restart; observed device-pixel ratio was `0.800000011920929`. Main and Settings renderers exposed no `require` or `process`; main-process inspection confirmed isolation on and Node integration off. Lint: 0 errors, 326 existing warnings.

The maintainer reported "works" after the native desktop and zoom-shortcut/reset acceptance prompt on 2026-10-11. This is user-reported acceptance, not an automated keyboard result: GNOME denied keyboard focus to the automated Wayland window, and synthetic shortcuts did not change zoom. No new JavaScript exception, deprecation or permission error was observed; seven emote requests were aborted during reload. A guest reload clears saved rooms through the existing missing-token path. Fresh guest messages had red highlight backgrounds on both Electron 37.4.0 and 44.7.0 (`rgb(128, 0, 0)`), so that appearance predates this upgrade. No automated live message was sent, retried or moderated. Windows/macOS packaging, authentication and updates are outside this smoke. Full evidence and acceptance are on the Electron upgrade card in the project linked from [AGENTS.md](AGENTS.md#project-planning-and-maintenance); this is not release clearance.

The Electron 44 GPU process logged a Wayland/Vulkan incompatibility diagnostic while the desktop UI continued to render. No graphics workaround or warning suppression was added. The diagnostic was not present in the short Electron 37 comparison; maintainer acceptance does not establish that the diagnostic is fixed.

### Compatible runtime security upgrades

The `fix/runtime-security-upgrades` batch updates Axios `1.12.2` → `1.20.0`, ws `8.18.3` → `8.22.0`, Lodash `4.17.21` → `4.18.1`, and react-router-dom/resolved react-router `7.5.2` → `7.18.4`. Targets were checked against live npm metadata and upstream releases on 2026-10-12; existing major lines and manifest range conventions are retained. No application API migration was required.

- [Axios 1.20.0](https://github.com/axios/axios/releases/tag/v1.20.0) includes proxy/redirect and prototype-pollution hardening. Required transitives include form-data `4.0.6`, follow-redirects `1.16.1`, proxy-from-env `2.1.0`, and a nested https-proxy-agent `5.0.1`.
- [ws 8.22.0](https://github.com/websockets/ws/releases/tag/8.22.0) includes the earlier memory-disclosure and fragment/chunk exhaustion fixes. Its actual consumer is the Node event collector; renderer chat uses native browser WebSocket.
- [Lodash 4.18.1](https://github.com/lodash/lodash/releases/tag/4.18.1) retains the 4.18.0 unset/omit and template security fixes. The app uses debounce/isEqual; those consumers required no migration.
- [React Router 7.18.4](https://github.com/remix-run/react-router/blob/react-router%407.18.4/CHANGELOG.md) includes navigation/SSR security fixes and remains compatible with React `18.3.1`. There are no application router imports or router-backed views; actual navigation uses chat state and separate Electron dialog windows. No direct react-router dependency was added.

Verification: clean `npm ci` left the lockfile unchanged; all 817 installed package entries matched it, and `npm ls --all` reported no invalid/extraneous dependencies. Production build passed; lint reported 0 errors and 326 existing warnings. Temporary fixtures exercised all exported Kick/7TV Axios consumers over real loopback HTTP (including local-only send/reply/moderation and error/rate-limit branches), the actual event collector over real loopback ws, and actual React debounce/emote-cache hooks. Fixtures did not access real credentials or send requests to live services.

The production Electron Linux smoke used an isolated guest profile: public channel lookup, Kick/7TV emote loading and picker rendering, fresh inbound Kick message IDs matched to rendered messages, and transitions through all Settings sections. Main/Settings renderer console errors and JavaScript exceptions were absent. The previously recorded Wayland/Vulkan diagnostic and guest-session authorization warnings remain; no graphics workaround or warning suppression was added. Nothing was sent, retried or moderated in live chat. Authentication, Windows/macOS packaging and updates were not tested. The maintainer accepted the recorded read-only smoke with "proceed" on 2026-10-12; this is approval of the evidence, not a new manual platform/authentication check.

`npm audit` package findings fell from 74 to 66: 2 low, 27 moderate, 35 high and 2 critical remain. Axios, ws, Lodash, react-router/dom, form-data and follow-redirects no longer appear in the report; the removed external turbo-stream dependency also disappears. Remaining OpenTelemetry/runtime-transitive, build-tooling and packaging advisories are outside this batch, not resolved or proof of an application exploit. Full evidence is on the [runtime-security upgrade card](https://github.com/users/BP602/projects/1?pane=issue&itemId=268391142); this is not release readiness.

### Build toolchain upgrade

The `build/toolchain-upgrade` batch uses [electron-vite 5.0.0](https://registry.npmjs.org/electron-vite/5.0.0), [Vite 6.4.4](https://registry.npmjs.org/vite/6.4.4) and [plugin-react 4.7.0](https://registry.npmjs.org/@vitejs/plugin-react/4.7.0), checked on 2026-10-12. Vite stays on major 6 and the React plugin on major 4; their published peer ranges are compatible. Electron, React, packaging/updater and OpenTelemetry versions are unchanged. Existing caret declarations and the lockfile-respecting installation workflow remain.

Following the [electron-vite 5 migration guide](https://electron-vite.org/guide/migration), main/preload externalization now uses `build.externalizeDeps.exclude`, not the deprecated plugin. Both targets retain the same five exclusions. Renderer aliases, assets, seven HTML entries, sourcemaps and the telemetry-copy plugin are unchanged. The package scripts are unchanged; Electron arguments must follow the extra `--` separator shown in the Wayland commands above.

Verification: clean `npm ci` left the lockfile unchanged, all 819 installed package entries matched it, and `npm ls --all` found no invalid/extraneous dependencies. Production main/preload/renderer builds passed; lint reported 0 errors and 326 existing warnings. The documented `dev` command demonstrated renderer HMR without a document reload. `dev-hr` rebuilt and restarted the main process on a reversible source change; both probes were restored before the production build.

An isolated Linux production-profile smoke exercised typing, picker insertion of a synthetic inline emote, HTML5 tab-drop handlers and persisted reordered fixture tabs, the real app-info IPC response, and Settings opening. Existing local SVG assets and fonts loaded; native Electron capture supplied visual evidence. Kick HTTP was intercepted at the real preload Axios adapter and sockets at the renderer transport boundary; no live sends or moderation occurred. External CDN images were intentionally blocked, leaving the fixture emote image unloaded; the inserted node retained the correct ID/name. One donor-fetch error came from the deliberate external-network block, not a toolchain regression. Renderer JavaScript exceptions were absent. Browser screenshot/native-pointer drag interception timed out; native capture and event-driven drop checks succeeded, so native drag feel is not claimed.

Temporary production fixture builds through the actual config verified main/preload/renderer prefixes, shared `VITE_*` values, exclusion of bare keys and cross-context values, and no synthetic private main/preload value in renderer artifacts. No existing worker imports or registrations were found, so worker migration is not applicable. Fixtures were removed. Audit package findings fell from 66 to 63: Vite, Babel core and browserslist entries cleared; 1 low, 27 moderate, 33 high and 2 critical remain, including other build transitives. Existing Wayland/Vulkan and build/install diagnostics remain unsuppressed. Authentication, Windows/macOS packaging and updates were not tested. Full evidence is recorded on the build-toolchain card in the private project; this is not release readiness.

### Packaging toolchain upgrade

Packaging is pinned to [electron-builder 26.18.0](https://github.com/electron-userland/electron-builder/releases/tag/electron-builder%4026.18.0) and [electron-updater 6.8.11](https://github.com/electron-userland/electron-builder/releases/tag/electron-updater%406.8.11), selected on 2026-10-23 from the stable `v26` channel. The npm `latest` tags remain on 26.15.3 and 6.8.9; the `next` tags point to alpha majors 27 and 7. Builder 26.18.0 adds workspace/ASAR destination-boundary fixes and updates `@electron/rebuild` to the 4.2.1 line. Updater 6.8.11 rejects missing or path-valued cached update filenames. Both use `builder-util-runtime` 9.7.0.

Other direct dependency declarations and the `npm ci` workflow are unchanged. The [rebuild 4.2.1 metadata](https://registry.npmjs.org/@electron/rebuild/4.2.1) requires Node.js >=22.12.0, matching the existing tooling baseline; no separate Electron or Vite upgrade is required by these published engine requirements. `postinstall` retains `install-electron && electron-builder install-app-deps`. The explicit dependency-install command runs the native rebuild path with `buildDependenciesFromSource:true`; `npmRebuild:false` skips the separate packaging-time rebuild, and `nodeGypRebuild:false` avoids an additional root `node-gyp rebuild`.

The clean Linux `npm ci` on 2026-10-23 installed 763 packages. Official `install-electron` and `electron-builder install-app-deps` completed, including `@electron/rebuild` for x64/Electron 44.7.0. The installed `.node` scan found development-tool binaries; no production application addon was observed. This records a successful explicit rebuild, not a claim that every target has no native dependencies.

The configuration review keeps Linux AppImage, Windows x64 one-click NSIS, and macOS x64/arm64 DMG targets unchanged. Existing NSIS options, file exclusions, ASAR unpacking, entitlement configuration, GitHub release provider and `notarize:false` remain supported configuration. macOS is DMG-only: [upstream requires a ZIP target for Squirrel.Mac updates](https://github.com/electron-userland/electron-builder/blob/electron-builder%4026.18.0/packages/app-builder-lib/src/options/macOptions.ts), and the current DMG artifact name omits the architecture. These inherited macOS distribution constraints remain release-review items; this dependency upgrade does not establish working macOS updates.

Release checks for this packaging change must cover a clean `npm ci`, Linux packaging with `--publish=never` and signing disabled, an isolated packaged launch reaching chat, and both no-update and available-update responses through the actual updater against a maintainer-controlled loopback feed. Keep automatic downloading and install-on-quit off for that smoke; never install its advertised update. The existing updater enables `forceDevUpdateConfig`, and the checked-in development update configuration points at production, so a normal update check is not a safe smoke. Disable the automatic check in the isolated profile, then inject the loopback provider through main-process inspection before checking. No test-feed override is added to production code.

The advisory recheck resolved `app-builder-lib` → `@electron/rebuild` 4.2.1 → `node-gyp` 12.4.0 → `tar` 7.5.22, with the builder's direct tar dependency deduplicated to the same version. `npm audit --json` reported 42 findings (28 moderate, 14 high, no low or critical findings), with no tar entry. Remaining advisories are not resolved by this upgrade; the result does not establish exploitability or release readiness. Linux package/launch and controlled updater-feed checks are not yet recorded here. Windows/macOS packaging and updater behavior remain unverified. Signing, notarization and publishing were not run and require separate maintainer approval and credentials.

### Development

```bash
$ npm run dev or npm run dev-hr (hot reload)
```

DevTools stay closed by default in development; press F12 in any window to toggle them. Set `MAIN_VITE_KT_DEVTOOLS=1` (shell or `.env`) to have them open automatically — production builds never open DevTools automatically.

### Telemetry diagnostics

Enable telemetry in app Settings. Grafana Cloud remains the default destination from private `.env` settings; the main process holds exporter and Tempo query credentials. Renderer spans travel through the preload IPC bridge. Standard runtime `OTEL_*` endpoint/header overrides take precedence over compiled `MAIN_VITE_*` defaults.

Renderer spans are sent in batches about every second. Traces are exported when telemetry is enabled, and spans queued before an opt-out are dropped. Metrics are exported only when `OTEL_METRICS_EXPORTER=otlp` is set at runtime; release builds do not set it, so they send no metrics. 7TV presence heartbeats are not traced, and a personal 7TV emote-set update is handled and traced once rather than once per open room.

Failures carry span status `ERROR`, so Tempo's error and exception views list them. That covers renderer HTTP requests that returned 400 or higher or got no response (`error.type=error`, or `timeout` for XHR; an aborted request is not an error), Kick rooms and subscriptions that Kick refused (status message is the fixed reason), plus the existing room-load, send and runtime failures. A Kick or 7TV reconnect that is still retrying is not an error; find those by `kick.realtime.reason` or `transport.state`. Before a renderer export leaves main, the home folder in status messages and exception events is replaced with `~` (as main already does for its own exception events) and web URLs in them are reduced to their origin.

The Grafana dashboard [`docs/grafana/kicktalk-health.json`](docs/grafana/kicktalk-health.json) opens with a health row (errors, confirmed sends, send timeouts and failures, chat stalls, rooms refused by Kick, crashes and hangs, Kick reconnects), then speed (p50/p95 room load, all rooms ready at startup, send round trip), failures with recent error traces, and chat and connection detail. Media, 7TV, account and free-tier/volume panels sit in collapsed rows. **Environment**, **Version** and **Session ID** narrow every panel; paste the session from a Copy problem report to see only that launch. Each panel's menu has **Open matching traces in Explore** with the same filter. Import it in Grafana Cloud under **Dashboards → New → Import**; it expects the stack's default `grafanacloud-traces` and `grafanacloud-usage` data sources. Trace panels use TraceQL metrics, which Grafana Cloud limits to about 24 hours per query.

#### Settings telemetry health

The active **Settings → Privacy → Telemetry** surface retains the existing telemetry opt-in and shows main-process and renderer export health separately. Disabled, not configured (including invalid configuration), and no export result yet are not successful exports. “Receiver accepted” means only that the receiver accepted an export; it does not prove backend storage. A later accepted export replaces the current failure state while the last failure timestamp remains visible alongside the last-result timestamp. Reasons are fixed, safe classifications; endpoint details and raw exceptions are not displayed.

“Main process” reports main-process trace exports; “Renderer process” reports the renderer trace relay. These are trace-health results, not metric-health results: a successful metric export does not overwrite a failed trace result. Runtime metric consent gating is separate. SDK initialization remains unchanged: if telemetry was disabled at startup, enabling it later reports that a normal reload/restart is required rather than silently initializing or probing.

Opening Settings only reads/subscribes to existing health; it does not probe a receiver or export a diagnostic. **Run diagnostic** is an explicit, opt-in action using a synthetic trace. Its receiver result and backend storage/readback result are displayed independently: unavailable or not-run readback is never storage success. A returned synthetic trace ID can be copied for a controlled lookup; clipboard failure selects the ID for manual copying. The readout adds no chat, room or user identifiers, and does not expose credentials or request data. Diagnostics require valid configuration; if initialization requires a restart, the readout says so rather than claiming success.

**Copy problem report** (Settings > Privacy > Telemetry, below Telemetry health) works with telemetry on or off. The user picks a fixed category (chat stopped, send failed, media missing, freeze/crash, other) and gets a plain-text report on the clipboard, or selected for manual copying if the clipboard is unavailable: version, platform, the per-launch `app.session.id`, exporter states, realtime room counts (ready, reconnecting, failed), gateway state, the age of the last Kick chat message received in main, and how many receiving rooms have a stalled chat pipeline. With telemetry on, main also exports one `app.problem_report` span with the same counts and the report contains its trace ID; with telemetry off nothing is sent. The report contains no account names, messages or channel names. To investigate, search Tempo for `{ resource.app.session.id = "<session>" }`.

The renderer watches whether Kick chat messages reach the chat store. It reports a stall when five or more messages are pending and at least 60 seconds have passed since the first one. A subscription celebration discarded as a duplicate or a replay of a row already in the store does not count toward the threshold. Neither clears an existing stall without changing the store. `chat.pipeline.stalled` includes the room ID, pending count and age, time since the last applied message, and window visibility. `chat.pipeline.recovered` records whether a message was applied or the room closed. Healthy and quiet rooms emit neither event.

`chat.follow.stopped` reports a chat list that stopped showing new messages although the reader did not scroll. `follow.cause` is `paused` (the list paused as if the reader had scrolled up) or `short_of_end` (it still follows but rests above its newest message). `follow.distance_px` is a range and `chat.list` is `kick`, `twitch` or `combined`; the room is not included. Input on the list since it was last at its end counts as the reader scrolling, so a failure right after such input is not reported. At most one span per cause and list is sent per minute, with ten total per app launch.

Thumbnail, banner, tab avatar, emote picker channel icon and user profile image failures appear as `asset.load_failed` when telemetry is enabled. The trace shows the image role, a fixed host category, what fallback was selected (another image already loaded or pending, a placeholder, or no image), and the public room ID when known. It does not include the image URL, user identity or HTTP status: a browser image error cannot tell a 403 from a network or decode failure. Repeated failures for the same role, host category and room produce at most one span per minute, with ten spans total per launch.

Failed emote, badge and paint images use the same span with their own limit of ten per launch, and one per minute for the same role, host, variant and reason. `asset.variant` is `still` (the image shown while animation is off) or `original`. `asset.reason` is `http_4xx`, `http_5xx`, `network` or `decode` for stills the app decodes itself, and `unknown` when the browser loaded the image, since it gives no reason. A `network` or `unknown` failure is sent after 30 seconds, and only if the app stayed online without reconnecting; nothing is sent within a minute of waking from sleep. The room is not included. An original paint is a CSS background, which reports no failure at all.

Automated verification uses a fresh synthetic profile and the local LGTM flow below, never a saved account. The harness starts the actual production build on a separate headless display and refuses desktop launches before Electron starts.

`scripts/otel-smoke.mjs --local --main` can also attach to a controlled local debug session to check parent/child linkage, durations, events, status and instrumentation scope. Its default Cloud readback remains a manual diagnostic requiring private Tempo query credentials; it is not part of the isolated upgrade checks. Debug ports permit code execution and must not remain open during normal use.

For local diagnosis, the optional LGTM container receives traces and metrics without forwarding them to Cloud. Production still exports directly to Cloud; a collector is not required there.

```bash
# Tested grafana/otel-lgtm v0.36.0 image, pinned by digest:
podman run -d --name kicktalk-lgtm \
  -p 127.0.0.1:3000:3000 -p 127.0.0.1:4317:4317 -p 127.0.0.1:4318:4318 \
  -v kicktalk-lgtm-data:/data \
  docker.io/grafana/otel-lgtm@sha256:57c04cbd8e7022f32bb84c4ac005d79baf8b08e2c5be44facf11f5f1f9944ba2
# If the container already exists, use: podman start kicktalk-lgtm
```

After the local container is ready, build and run the isolated checks. Keep the host `XDG_RUNTIME_DIR` unchanged so rootless Podman can find its existing container state; the separate headless compositor isolates GUI windows.

```bash
npm run build
mkdir -p .scratch/ot
env -u DISPLAY -u WAYLAND_DISPLAY TMPDIR="$PWD/.scratch/ot" \
  gamescope --backend headless --expose-wayland -- \
  env KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope \
  npm run smoke:otel-failures -- --serial
podman exec kicktalk-lgtm curl -fsS 'http://127.0.0.1:9090/api/v1/query?query=kicktalk_up_ratio'
```

Open <http://127.0.0.1:3000>, select Explore → Tempo and paste a printed trace ID, or use TraceQL `{ resource.service.namespace = "kicktalk" }`. The Prometheus datasource receives OTLP metrics; unit `1` gauges such as `kicktalk_up` become `kicktalk_up_ratio`. Keep all ports loopback-only: this development stack permits anonymous access. `podman stop kicktalk-lgtm` stops it without deleting the data volume.

Verification on 2026-10-13: Cloud main/renderer roundtrips preserved 251.3/250.3 ms child durations and events; local main/renderer roundtrips preserved 250.6/250.2 ms. Both carried version `2.0.2`, correct error/kind/parent/scope metadata, and one parent/child pair. Local Grafana rendered the trace waterfall and Prometheus returned `kicktalk_up_ratio=1`. Build passed; lint had 0 errors and 323 warnings.

Those earlier diagnostics results are historical, not a Cloud-validation claim for the current SDK upgrade. Cross-platform packaging and live-account actions are outside the isolated checks.

#### Runtime failure and lifecycle diagnostics

Main and renderer telemetry share resource attribute `app.session.id`, a random ID generated for each main-process launch. Filter by it when comparing traces from the same running app; it is not an account/device ID and changes on restart.

| Span | Diagnostic evidence |
| --- | --- |
| `app.power.suspend`, `.resume`, `.lock_screen`, `.unlock_screen`, `.shutdown` | OS power/session events, suspended duration (`power.suspended_ms`) and age of the latest main-window load |
| `app.window.load`, `.loaded`, `.load_failed`, `.renderer_gone` | Main-window load completion/failure and renderer exit reason/code, with suspend/resume context; no page URL |
| `app.window.unresponsive`, `.responsive`, `.visibility` | Renderer hang/recovery duration and show/hide/minimize/restore transitions |
| `app.process.gone` | GPU/network/audio/other child-process role and fixed exit reason/code |
| `app.runtime.failure` | Main fatal exceptions/rejections, main-page uncaught errors/rejections, React error boundaries, preload initialization/readiness/settings failures and renderer telemetry-import failures; fixed `runtime.source` and error class. Under `npm run dev`, renderer failures after a Vite hot update also carry `dev.hmr.updates` and `dev.hmr.ms_since_update` |
| `app.auth.validation` | Anonymous/incomplete/valid/missing-identity/denied/unavailable validation results, actual HTTP status when available, previous outcome and `auth.recovered` on a later valid result |
| `transport.recovery` | One shared 7TV retry schedule/recovery/stop event, actual delay/attempt count and fixed stop reason |
| `seventv.route_anomaly` | An emote-set update has no identifier or matches no open room. Reports the set-kind category and routing outcome, without the set ID or payload. |
| `chat.follow.stopped` | A chat list stopped following new messages without the reader scrolling. Reports cause, distance range and list type, without the room. |
| `app.lifecycle.quit` | Orderly app shutdown; absence does not prove a crash |
| `renderer.page.load` | Observed page startup time, navigation type, dev-server flag and initial browser online state |
| `renderer.network.online`, `renderer.network.offline` | Browser connectivity transitions; `network.online` is Chromium's belief, not proof that Kick is reachable |
| `renderer.dev_server.disconnect`, `.connect`, `.full_reload` | Vite lifecycle events in development only; payloads/URLs are excluded |
| `connection_manager.add_chatroom` | Per-stage results and sanitized failure category/HTTP status, plus history response shape, message count and whether ingest ran |
| `connection_manager.retry_room_stages`, `.room_load_retry_exhausted` | Retry attempt/results and eventual give-up; linked to the original room-load span |

In Tempo, start with `{ name = "app.power.resume" }`, select the app session, then query `{ resource.app.session.id = "<session-id>" }` over the surrounding time range. Inspect `room_load_stage_failed` events on room-load/retry spans: `timeout`/`http_error`/`request_failed` distinguish transport failures; `ingest_failed` means the response reached renderer processing but processing threw. `room_load.history.response_shape` distinguishes `missing_data`, `missing_messages` and `messages_array`; an empty valid list has `room_load.history.message_count=0`. A preceding Vite disconnect is evidence, not a proven reload cause.

Startup lifecycle events wait briefly for SDK registration with their original observed timestamps. If a dev reload tears down IPC before export, the next page reports a single session-storage hint (`page.previous_dev_event` and its age). Only fixed event categories/timestamps are stored; consent-off clears the hint, pending events and listeners. Main power state remains tracked while opted out, but new lifecycle spans are not emitted.

Unexpected renderer/preload failures use a main-owned IPC reporting path, so they remain observable before the renderer SDK starts. The main renderer sender is validated, current telemetry consent is checked in main, and only fixed categories/numeric metadata reach spans. Raw error messages/stacks, credentials, account data, URLs and transport payloads are excluded. Main fatal errors use `uncaughtExceptionMonitor`; diagnostics do not install exception/rejection handlers that keep a broken process alive. A fatal process can exit before queued telemetry exports.

Kick reconnect episodes/attempts/terminal failures already use `kick.realtime.*` spans and recovery metrics. The new 7TV transition events complement its existing per-connection spans; they are not emitted once per room or per message. 7TV's current backoff delay caps but retries continue, so no retry-exhausted event is fabricated. Missing credentials and auth validation failures are recorded without changing validation, token-clearing or request/retry behavior.

To investigate mismatched 7TV emotes, query `{ name = "seventv.route_anomaly" }`. `route.action` describes dispatch, not whether an emote was applied: an update without a room match is currently dispatched as personal, while multiple matches use the first room. Healthy personal and single-room updates add no spans. At most one anomaly per result and kind is sent per minute, with ten total per app launch.

For an unexplained blank or frozen main window, query `{ name = "app.runtime.failure" }`, `{ name = "app.process.gone" }` or `{ name = "app.window.unresponsive" }`, then filter the surrounding time range by `resource.app.session.id`. In dev sessions, a failure with a small `dev.hmr.ms_since_update` (for example `{ name = "app.runtime.failure" && span.dev.hmr.ms_since_update < 10000 }`) is most likely a hot-reload artifact; one without `dev.hmr.*` happened before any hot update. Look for a native process exit, hang, connectivity/power transition, authentication outcome or room-load stage failure before the visible symptom. This coverage targets operational boundaries, not arbitrary console strings or click analytics.

Failed optional room-load stages retry after 5 s, 15 s, 45 s, 2 min and 5 min. Removal/replacement, re-initialization and shutdown cancel pending retries. These retries are separate from the history check after a realtime disconnect. Successful responses without a history body are distinguishable in traces. These diagnostics cannot reconstruct events from a build that did not emit them, and a receiver/network outage can still lose exports.


#### OpenTelemetry package set

The supported 2.x release train is pinned exactly: stable SDK/core/resources packages `2.12.0`, experimental exporters/instrumentations `0.223.0`, and API `1.9.0`. The API is versioned independently; `1.10.0` is outside this SDK train's peer range. Semantic conventions keep their independently versioned compatible release. Upstream [supports SDK 2.x for one year after SDK 3.0](https://github.com/open-telemetry/opentelemetry-js/blob/main/doc/3.x/migration-guide.md).

Application and test imports use `@opentelemetry/sdk-trace`, not the deprecated `sdk-trace-base`/`sdk-trace-web` wrappers. Explicit stack-context and W3C trace-context/baggage registration preserve the former browser defaults without enabling Zone. Main uses the plural `metricReaders` option; environment-driven sampling and SDK-default histogram aggregation are unchanged. The ineffective `traceSampler` option and unreachable v1 histogram-constructor branch were removed.

| Instrumentation | Decision | Reason |
| --- | --- | --- |
| Main HTTP | Keep at `0.223.0` | Preserve automatic Node HTTP tracing with upstream stable HTTP conventions. |
| Browser fetch | Keep at `0.223.0`, deprecated | Maintainer approved preserving existing browser request coverage. |
| Browser XHR | Keep at `0.223.0`, deprecated | Same coverage decision; no network-transport rewrite. |

The [upstream release notes](https://github.com/open-telemetry/opentelemetry-js/blob/experimental/v0.223.0/experimental/CHANGELOG.md) document fetch/XHR deprecation. Upstream `sdk-node` still pulls compatible `2.12.0` legacy trace wrappers and Jaeger propagator transitively; no overrides force those dependencies away. The HTTP OTLP transformer no longer depends on `protobufjs`, but `protobufjs@7.6.6` remains through Centrifuge and the gRPC proto-loader. This is not an audit-clean or blanket vulnerability-removal claim.

A clean `npm ci` left the lockfile unchanged and the inspected API/provider/SDK peer tree resolved coherently. The isolated Linux production-app suite passed all 24 application checks: synthetic send/reply failure paths, no automatic retry, stored main/renderer Tempo traces, rejected-export recovery, and disabled startup. The disabled profile made zero receiver requests over 15 seconds while the enabled control produced 52 trace requests. Network namespaces proved Kick/Cloud unreachable; payload scans found zero forbidden markers. A separate stored-trace audit inspected 89 traces/120 spans from the three synthetic renderer profiles and found no forbidden content, credential markers or private OS-identity values.

Main and renderer-origin measurements were also read back from Prometheus through the actual SDK/preload/main/exporter path:

| Stored measurement | Origin | Stored points |
| --- | --- | ---: |
| `kicktalk_process_cpu_utilization_percent{process_role="main"}` | Main process | 21 |
| `kicktalk_renderer_memory_usage_bytes{type="js_heap_used"}` | Renderer, relayed through main | 21 |

Grafana Cloud remains the configured production destination; these checks used loopback LGTM only. The existing startup-only SDK initialization/runtime consent limits remain documented under Performance telemetry.

The combined badge, reply-ownership, performance and SDK changes passed all 402 local tests, lint and production build. A final network-isolated integration run passed all 24 application checks and exited successfully using a software headless compositor. On systems with Lavapipe installed, `gamescope --prefer-vk-device 10005:0000` selects that compositor for functional checks without adding hardware-acceleration flags to KickTalk. Do not use this software-display run as GPU-performance evidence. Earlier NVIDIA-compositor runs returned exit 139 during teardown after the app checks; those wrapper failures remain separate from the app results.


#### Realtime connection diagnostics

Kick connection metrics come from the main-process controller, not renderer socket notifications. `kicktalk_websocket_connections_active` counts the shared Kick socket only after gateway acknowledgment and at least one primary room subscription acknowledgment. `kicktalk_realtime_rooms_ready` counts ready primary rooms on that gateway. Two ready rooms therefore report one socket and two rooms. Both gauges publish explicit zeros after disconnect, final-room removal or teardown. 7TV keeps its own gauge, `kicktalk_seventv_connections_total`: the shared 7TV socket publishes `1` on open and `0` on error, close or teardown, once per physical socket rather than per room.

Kick recovery uses `kicktalk_realtime_reconnect_episodes_total`, `kicktalk_realtime_reconnect_attempts_total` and `kicktalk_realtime_reconnect_delay_seconds`. Scheduled retries and attempts actually started are distinct. `kicktalk_realtime_terminal_failures_total` counts room transitions to failure; `kicktalk_realtime_private_subscription_warnings_total` counts failed private subscriptions without marking healthy public rooms unavailable. The older generic connection-error/reconnection counters now carry `transport=seventv` and count renderer notifications, not physical sockets.

Search Tempo for `{ name =~ "kick[.]realtime[.].*" }`. Spans distinguish native socket open, gateway acknowledgment, subscription acknowledgment, recovery scheduling/attempts and terminal room state. Attributes include room ID where applicable, recovery episode/attempt, scheduled delay, safe reason/classification and numeric code. Private channels are reduced to categories such as `private_userfeed`; credentials, raw private channel IDs and server-provided reason text are excluded.

In the local Prometheus datasource, query `kicktalk_websocket_connections_active_ratio{transport="kick"}` and `kicktalk_realtime_rooms_ready_ratio{transport="kick"}`. The `_ratio` suffix comes from the collector's translation of unit `1`. Filter by the current app/service instance when comparing runs.

The controlled loopback HTTP/WebSocket smoke used the actual controller, telemetry adapter, SDK and local LGTM. Fresh Prometheus samples verified held gateway/primary acknowledgments at `0/0`, one ready room at `1/1`, two rooms on one socket at `1/2`, private-feed warnings, reconnect recovery, terminal rejection, removal and repeated teardown. Tempo readback verified retry delays of 1000, 1000 and 2000 ms, transient/terminal codes and absence of synthetic secrets. No live account or send was used.

Startup with telemetry disabled skips SDK initialization. A built Electron smoke with a fresh opted-out profile and no external network route observed zero OTLP requests during startup and shutdown. Connection state is tracked across disabled transitions so later collection reflects current readiness. Runtime opt-out does not shut down an already-started SDK; trace export is not gated at runtime, while performance metrics stop exporting on opt-out (see Performance telemetry). This existing consent-lifecycle limitation is outside the connection-accounting change.

#### Performance telemetry

The main process runs one shared sampler (`src/telemetry/performance-sampler.js`) on a 10 s timer. Each tick reads `app.getAppMetrics()`, the NVIDIA source (`src/telemetry/gpu-source.js`) and the main window state. The renderer sends one snapshot per 10 s from `ChatProvider` (`createRendererTelemetryReporter`): JS heap, DOM node count, image elements, open chatrooms and split panes, long tasks, Event Timing durations and scroll-to-next-frame times. The DOM scan in `ChatPage` and the old 30 s heap reporter are removed; that reporter read a non-existent `settings` key and never started.

Consent: the sampler, GPU queries, renderer observers and timers run only while `telemetry.enabled` is true. Turning telemetry off in Settings stops collection and export of newly collected data immediately, and quitting stops them. Turning it on starts collection, but export begins only after a restart, because the SDK is initialized at startup only. An in-flight export retry of already-collected data may complete after opt-out. While consent is off, observable callbacks and the metric exporter drop values, and the GC observer is disconnected. Observable gauges use delta temporality, so an omitted series disappears instead of repeating its last value. Trace export is not gated at runtime.

Metrics (Prometheus names; OpenTelemetry unit `1` gauges carry a `_ratio` suffix):

| Metric | Type | Dimensions | Meaning |
| --- | --- | --- | --- |
| `kicktalk_process_cpu_seconds_total` | counter, s | `process_role` | CPU seconds per role from Electron's cumulative CPU per process instance (PID and creation time). The first sighting after start, opt-in or restart is a baseline only. |
| `kicktalk_process_cpu_utilization_percent` | gauge, % | `process_role` | Sum over instances in the role of CPU percent over the last 10 s interval. 100 = one full core; several renderers can exceed 100. Not Electron's `percentCPUUsage`. |
| `kicktalk_process_memory_working_set_bytes` | gauge, bytes | `process_role` | Electron `workingSetSize` (resident physical memory), summed per role. |
| `kicktalk_process_instances_ratio` | gauge | `process_role` | Live instances per role. A drop then rise marks a child exit and restart. |
| `kicktalk_renderer_memory_usage_bytes` | gauge, bytes | `type` = `js_heap_used`, `js_heap_total` | Renderer JS heap from `performance.memory`. Omitted when unavailable. |
| `kicktalk_renderer_image_elements_ratio`, `kicktalk_renderer_chatrooms_ratio`, `kicktalk_renderer_split_panes_ratio` | gauge | none | Workload counts at the last snapshot. |
| `kicktalk_renderer_long_tasks_total`, `kicktalk_renderer_long_task_seconds_total` | counter | none | Main-thread tasks over 50 ms. |
| `kicktalk_renderer_event_duration_seconds` | histogram, s | none | Event Timing durations (16 ms threshold). Input latency, not frame time. |
| `kicktalk_renderer_scroll_response_seconds` | histogram, s | none | Scroll event to the next `requestAnimationFrame` callback. JS responsiveness, not presented FPS. |
| `kicktalk_gpu_utilization_percent` | gauge, % | `scope` = `device`, `app_gpu_process` | Device: whole-GPU utilization from `nvidia-smi`. App: SM activity of the Electron GPU process from `nvidia-smi pmon`. |
| `kicktalk_gpu_memory_used_bytes`, `kicktalk_gpu_memory_total_bytes` | gauge, bytes | `scope` | Device memory in use and capacity; app GPU process memory from compute-app records. |
| `kicktalk_gpu_source_up_ratio` | gauge | `source` = `nvidia_smi`; `reason` when 0 | 1 when measured, 0 when omitted. Reasons: `not_installed`, `timeout`, `failed`, `parse_error`, `unsupported_platform`, `disabled`. |
| `kicktalk_window_state_ratio` | gauge | `state` = `visible_focused`, `visible_unfocused`, `minimized`, `hidden`, `closed` | 1 for the current BrowserWindow state, 0 for the others. `document.hidden` is not exported. |
| `kicktalk_gc_duration_seconds` | histogram, s | `kind` | Existing metric; now recorded only while consent is on. |

`kicktalk_cpu_usage_percent` is removed. It had unit `%` but observed cumulative seconds, and its only other writer never ran. Use `kicktalk_process_cpu_utilization_percent` for percent and `kicktalk_process_cpu_seconds_total` for seconds.

Semantics: the CPU counter and the percent gauge come from the same deltas. Against `/proc/<pid>/stat` in the runs below, Electron's cumulative counter matched the kernel values within 0.05 percentage points in every phase. Electron's own `percentCPUUsage` was not used because it drifted by up to 18x from the kernel reference. Device GPU values include every client on the GPU. App-process SM is exported only when `pmon` reports a value; a dash is omitted, not zero.

Queries (local LGTM Prometheus). There is no per-process instance label, so select a run by `service_version` and time range:

```promql
kicktalk_process_cpu_utilization_percent{service_name="kicktalk",service_version="2.0.2"}
sum by (process_role) (rate(kicktalk_process_cpu_seconds_total{service_name="kicktalk"}[1m])) * 100
sum by (process_role) (kicktalk_process_memory_working_set_bytes{service_name="kicktalk"})
kicktalk_renderer_memory_usage_bytes{type="js_heap_used"}
kicktalk_gpu_utilization_percent{scope="device"}
kicktalk_gpu_memory_used_bytes{scope="app_gpu_process"}
avg_over_time(kicktalk_window_state_ratio{state="hidden"}[10m])
histogram_quantile(0.95, sum by (le) (rate(kicktalk_renderer_scroll_response_seconds_bucket[5m])))
```

Platform support and limits:

- Exercised: Fedora Linux on Wayland, Electron 44.7.0, NVIDIA GeForce RTX 3080, driver 615.71.09, local LGTM image pinned above.
- Not exercised: XWayland (no X session authority was available to the harness in this environment), macOS and Windows GPU paths, AMD and Intel GPUs, real chat scrolling, injected chat messages, and emote or cosmetic workloads.
- GPU values are sampled every 10 s and use the driver's own averaging window. Device utilization includes other applications; during the runs `mpv` was decoding on the GPU and `gnome-shell` was active, with loadavg 5.6 to 8.5.
- App GPU-process SM activity did not appear in the stored runs; `pmon` reported a dash for that process. Only device utilization is confirmed.
- Cost: the sampler starts three `nvidia-smi` processes on each 10 s tick, about 95 to 140 ms wall time per tick on this machine; after repeated failures it backs off 30, 60, then 120 seconds between attempts. CPU time for those processes was not measured separately, and instrumentation overhead was not isolated from the workload.
- Cloud: metric export depends on the private `.env` setting `OTEL_METRICS_EXPORTER`. This change did not alter that setting, and Cloud metric export was not verified.

Verification uses `scripts/otel-perf-smoke.mjs` on an isolated headless display; the launch command is in [Hidden and minimized windows](#hidden-and-minimized-windows). A direct desktop launch is refused before Electron starts. `npm run smoke:otel-perf -- readback <name>` reads stored samples from local LGTM. Historical native-Wayland runs stored zero gauge samples and zero changed counters after the first 10 s of opt-out. A boot-disabled control skipped SDK initialization and stored zero samples; the scroll-response histogram stored 205 samples. Debug ports are transient and loopback-only. Use a fresh synthetic profile, never a profile with saved accounts.



### Emote and badge animation

Settings → Chat → Appearance → **Animate Emotes**: *Always* (default), *When active* or *Never*. *When active* shows the stills below once a chat pane has gone 30 seconds without a new message or pointer, scroll or keyboard input, and animates again at the next one; native Twitch GIFs keep playing. *Never* always shows still frames for Kick and 7TV message emotes, zero-width overlays, picker and suggestion entries, composer emotes, tooltips, 7TV set-update messages, animated 7TV, Kick subscriber and KickTalk badges, and names with an animated 7TV paint. A shared `IntersectionObserver` selects stills for offscreen occurrences. Document visibility pauses hidden-window animation; visible but unfocused windows keep animating. Hidden-window detection depends on the Chromium background-throttling policy from the hidden-window card.

7TV stills use the provider's `static_name` metadata, including responsive 1x to 4x sources. Files whose `static_name` equals `name` already contain a single frame. Kick GIFs, badges and sources without still metadata use `ImageDecoder` frame 0 and a PNG object URL; decoded stills are downscaled to fit the display size. At most four snapshots decode concurrently. The LRU targets 256 entries and evicts only unused snapshots; mounted occurrences retain their URLs until unmount or a source change. Failed emote decodes use the existing image error handling without re-enabling animation. Badges share the same cache and visibility policy; a failed badge decode falls back to the original source, and a failed badge image is hidden until online as before.

Production-build verification used a fresh synthetic profile and local copies of an animated Kick GIF and PETPET WebP, including overlays. All 49 emote images loaded across animated, static and restored modes, with unchanged 24 px/32 px rendered dimensions. Eight screenshot samples contained eight distinct Kick frames and five distinct 7TV frames in animation mode, one frame each in static mode, then moving frames after re-enabling animation. The same frame behavior was observed in a separate headless Gamescope compositor, which opens no window on the maintainer's desktop.

The clean combined-build run used a 1200 × 800 viewport at DPR 1. It exercised message overlays, the picker, tooltip, composer and the actual Settings switch. Three warmed animation on/off cycles made zero additional media requests, left no broken emotes and kept the sampled composer image at 24 × 24 px. Moving an emote offscreen selected its still; moving it back resumed animation.

Stored LGTM samples from that headless run (GPU-process CPU is CPU time, not GPU-engine utilization):

| Measurement | Animated | Static | Animation restored |
| --- | ---: | ---: | ---: |
| App GPU-process CPU, % of one core | 13.50 | 4.47 | 7.63 |
| Renderer CPU, % of one core | 4.90 | 2.27 | 3.43 |
| App GPU-process memory, MiB | 47 | 46 | 47 |
| Device GPU-engine utilization, % | 34.33 | 34.33 | 36.00 |

These are short, compositor-specific samples through the real app SDK and loopback OTLP exporter, not a desktop-wide savings guarantee. Device utilization includes competing workloads, and startup/transition timing affects CPU samples. A first snapshot can be pending briefly; the smoke waits for decoded image readiness rather than assuming a fixed delay.

### Hidden and minimized windows

The main window uses Chromium's default background throttling. Main-owned Kick realtime ingestion stays connected; Chromium controls background timers and rendering, and renderer code reads `document.visibilityState`. Native Wayland hide changed `document.hidden` to `true` with throttling enabled; the baseline with throttling disabled remained `false`. A visible but unfocused window remained visible.

`tests/hiddenWindowTimers.test.js` advances wall time separately from callback execution. It covers a delayed message batch, duplicate publications, overdue confirmation deadlines and an echo whose batch flush runs after the deadline on restore. Timeout-uncertain rows retain a finite `SEND_TIMEOUT` failure code so a late echo can replace the failed optimistic row; definitively rejected sends stay separate.

A production-build smoke used an isolated synthetic profile, loopback media/OTLP and the real preload event subscription. Five inbound messages and mentions were retained while hidden; reconnect state became connected, and two identical live events produced one notification at the stubbed notification boundary. After 335 seconds hidden, a pending send had failed, an echoed send had one confirmed row and a synthetic rate-limit rejection remained failed after restore. All send operations stopped at an isolated preload stub.

Stored LGTM samples from the original native hidden-window comparison:

| Measurement | Throttling disabled | Chromium default |
| --- | ---: | ---: |
| App GPU-process CPU, % of one core | 0.60 | 0.40 |
| App GPU-process memory, MiB | 78 | 63 |
| Device GPU-engine utilization, % | 40 | 46 |

Competing desktop workloads prevent attributing the device figures to KickTalk. This short comparison is not a general savings guarantee.

Four isolated hide/show cycles kept all 51 images mounted: 16 visible animated Kick sources became stills while hidden and resumed on return. Every cycle retained one app window, 15 window listeners, 24 webContents listeners and one document visibility listener. No newly created renderer timer handles remained at the visible checkpoints; the counter was installed after fixture startup and does not count pre-existing timers.

| Lifecycle state | Stored app GPU-memory range, MiB |
| --- | ---: |
| Visible | 47–52 |
| Hidden | 41–42 |

GUI smoke runs now require an isolated headless Gamescope compositor and refuse desktop launches before starting Electron. No fallback activates the maintainer's desktop:

```bash
env -u DISPLAY -u WAYLAND_DISPLAY gamescope --backend headless --expose-wayland -- \
  env KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope \
  node scripts/otel-perf-smoke.mjs run hidden-check --ozone-platform=wayland
node scripts/otel-perf-smoke.mjs readback hidden-check
```

Limits: GNOME denied scripted focus and did not honor the minimize request in the original native run; those phases are not verified. Headless Gamescope results are a separate compositor, not evidence of GNOME focus/minimize behavior. Long-session memory growth and Windows/macOS occlusion remain unmeasured. On this driver, Gamescope returned exit 139 during compositor teardown after the app checks completed; this harness failure is recorded separately from the app assertions.

### GUI smoke tests

`scripts/lib/isolated-gui-smoke.mjs` is the shared driver (Electron launch in its own process group, Chrome DevTools connection, chat-store hook, screenshots, teardown with debug-port checks). It refuses to run unless `KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope` is set and `WAYLAND_DISPLAY` is a `gamescope-*` socket, and it drops `DISPLAY` for the app. Promoted drivers: `npm run smoke:tab-avatar`, `npm run smoke:streamer-card`, `smoke:otel-failures`, `smoke:otel-perf`. All use synthetic fixtures; no account or Kick traffic. Build first (`npx electron-vite build`); reports and screenshots land in `.scratch/acceptance/<label>/`. Override the debug ports with `KT_SMOKE_PAGE_PORT` and `KT_SMOKE_INSPECT_PORT`.

```bash
# Plain command. Fails on the NVIDIA GPU with: vkCreateDevice failed (VkResult: -3)
env -u DISPLAY -u WAYLAND_DISPLAY gamescope --backend headless --expose-wayland -- \
  env KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope npm run smoke:tab-avatar -- my-label

# Working command: --prefer-vk-device 10005:0000 selects the Lavapipe software renderer
env -u DISPLAY -u WAYLAND_DISPLAY gamescope --backend headless --prefer-vk-device 10005:0000 --expose-wayland -- \
  env KT_SMOKE_DISPLAY_ISOLATION=headless-gamescope npm run smoke:tab-avatar -- my-label
```

Gamescope can exit 139 on teardown after the driver has already written its report; judge the run by `report.json`. Lavapipe output is not GPU-performance evidence.

Without `/dev/dri` (for example in a sandbox), run a promoted driver on a private Xvfb instead: `node scripts/xvfb-smoke.mjs scripts/gui-smoke/streamer-card-smoke.mjs my-label`. The runner removes `DISPLAY` and `WAYLAND_DISPLAY`, starts `Xvfb` (or `KT_XVFB`) listening on no TCP port, and gives the app only that display with `--ozone-platform=x11 --disable-gpu`. `smoke:otel-failures` and `smoke:otel-perf` still require Gamescope.

Playwright e2e specs for the built app live in `e2e/*.e2e.mjs` (shell launch, signed-out state, a synthetic chatroom with messages, a settings toggle that persists across reload, the user dialog's Open Channel link, a long stream title that scrolls in the chat header, the live viewer count in the chatters button, the chatters dialog's counts and chat/7TV lists). Build first (`npx electron-vite build`; global setup refuses a missing or stale `out/`), then run `npm run test:e2e`, optionally with spec name prefixes (`npm run test:e2e -- settings`). `scripts/e2e-isolated.mjs` starts a fresh `gamescope --backend headless --prefer-vk-device 10005:0000 --expose-wayland` per spec with `DISPLAY` and `WAYLAND_DISPLAY` removed, because Gamescope crashes (exit 139) when a second app launches in one session; keep one test per spec file. Each run is judged by its Playwright JSON report in `.scratch/e2e/reports/`, not Gamescope's exit code. Running `npx playwright test` outside that command refuses before any app starts. The app entry (`e2e/support/electron-entry.cjs`) routes `show()` through `showInactive()`, makes `focus()` a no-op, cancels non-loopback requests and gives the realtime transport no rooms. E2E is not in CI: there is no isolated display there.

Gamescope needs the GPU device nodes (`/dev/dri`) even for Lavapipe; without them, for example in a sandbox, it aborts at startup with `vkAllocateMemory failed (VkResult: -2)`. There, run `npm run test:e2e -- --xvfb` (spec prefixes still apply). Each spec then gets a private Xvfb that picks a free display number itself and listens on no TCP port. The app receives only that `DISPLAY` and runs with `--ozone-platform=x11 --disable-gpu`; the inherited `DISPLAY` and `WAYLAND_DISPLAY` are removed. The runner uses `Xvfb` from `PATH` (Fedora: `xorg-x11-server-Xvfb`); set `KT_XVFB` to use another binary.

With `--xvfb` the specs run in parallel: half the CPU threads at once, at most 8, or `--jobs N`. Gamescope mode stays one at a time. Each run keeps its reports, results and app logs in its own `.scratch/e2e/run-<pid>/`, printed at the end and removed when the next run starts.

To run a one-off Playwright spec from `.scratch` on a private Xvfb, set `KT_SPEC` and use `npm run test:gui-spec`. Each run gets its own output folder in `.scratch/gui-spec/`, so several can run at once.

`scripts/test-lane.sh` queues heavy commands across all worktrees of this repository (Linux only). Commands started with `--shared` overlap, up to half the CPU threads. Commands started without it run alone, which timing and CPU measurements need. It prints how long it waited.

```bash
scripts/test-lane.sh --shared npm run build
KT_SPEC=.scratch/my-task/check.spec.mjs scripts/test-lane.sh --shared npm run test:gui-spec
KT_SPEC=.scratch/my-task/bench.spec.mjs scripts/test-lane.sh npm run test:gui-spec
```

### Kick API contract check

`npm run check:kick-contract` requests a few public channels from kick.com and compares what comes back with what the app reads. It is read-only and unauthenticated: no account, cookie, token or message is sent or stored (requests carry only `Accept` and a generic `User-Agent`), and nothing is written to disk. It runs by hand and is not part of CI or `npm test`, because it depends on Kick's live state.

```bash
npm run check:kick-contract                         # default sample of three channels
npm run check:kick-contract -- somechannel other    # or pick channels (slugs)
npm run check:kick-contract -- --require-live --allow-mitigated --json
```

Per channel it requests the v2 payload (`/api/v2/channels/<slug>`), the v1 payload (the app's thumbnail fallback) and the emote sets (`/emotes/<slug>`), one request at a time with a short pause and a 10 s timeout (`--delay`, `--timeout`). It checks the HTTP status and content type, every field the app reads and its type, and that each image URL among them loads (HEAD, then GET; 2xx and `image/*`): profile picture, banner, subscriber badges, live thumbnail, and an emote image. The expected shape is the declarative `SPEC` in `scripts/lib/kick-contract.mjs`, written from what `kickAPI.js` and its consumers read; each field names its reader. Change it with the code that reads a field.

The output is a diff: `-` is what the app reads, `+` is what Kick returned, with notes where v1 and v2 disagree (`followers_count` vs `followersCount`, `verified` as boolean vs object). Exit status is 1 when anything fails, 2 for bad arguments.

- **FAIL**: Kick no longer matches the app. A missing or retyped field, a non-200 endpoint or an image that does not load is something the app depends on. Find the reader in `SPEC`, then fix the app or the spec.
- **MITIGATED**: an image failed, but the app already replaces it and the replacement loads. The case today is the v2 `livestream.thumbnail.url` on `stream.kick.com`, which answered 403 for every live channel on 2026-11-03; `withWorkingLiveThumbnail` takes the v1 thumbnail instead. It still exits 1, so a change on Kick's side stays visible; `--allow-mitigated` exits 0 when these are the only failures.
- **warning**: the run could not exercise something. No sampled channel was live, so livestream fields and thumbnails went unchecked (`--require-live` makes that a failure), or a live channel carried no thumbnail URL in v2 or v1, so the card shows the banner.

A failure can also be Kick rate limiting or blocking the machine running the check, or a channel that ended its stream mid-run. Re-run with a longer `--delay` or other channels before concluding the contract changed. The Vitest regression `tests/kickContract.test.js` feeds the checker fixtures and a loopback server; it never contacts Kick.

### Kick realtime transport cutover

The `fix/kick-realtime` branch replaces the rejected hosted Pusher connection with Kick's current Centrifugo transport. Main owns one `centrifuge@5.7.4` client, discovers its gateway and obtains connection/private-channel JWTs. The preload bridge exposes only desired rooms, explicit retry, network-recovered prompts and normalized state/publication events. The old shared/per-room Pusher modules and obsolete replay script are removed; 7TV remains independent.

Healthy connected room tabs have no connection badge; connecting, reconnecting, disconnected and warning states remain visible, with retry for terminal failure. Connection descriptions remain available to assistive technology, and routine transitions do not append repeated chat notices. Transient reconnects retry indefinitely with backoff capped at 45 seconds; only private-subscription renewals have a retry budget, which resets on a fresh subscription acknowledgment. Login/logout, renderer reload, removed rooms and pending refreshes have explicit lifecycle handling. Private subscription tokens use the verified `/api/v1/realtime/auth/channel` route; token failures warn without disabling healthy public chat.

```bash
npm ci
npm run test:realtime
npm run build
# Read-only public transport probe; no sends, deletions or moderation:
npm run smoke:realtime -- --room CHATROOM_ID:CHANNEL_ID --duration 300 --retry-after 90
```

Each probe record is timestamped (`at`, `elapsedMs`) and includes transport, recovery, heartbeat and native close-code metadata alongside subscription and publication metadata. The exit status is non-zero while any requested subscription is still unacknowledged. Chat content, tokens and auth headers are never printed.

Verification on 2026-10-13: 47 local regressions passed with Vitest `4.1.11` against the real SDK and isolated HTTP/WebSocket fixtures, covering bounded/fatal retries, connection and private-token renewal, permission rejection, concurrent room ownership, warning cleanup, teardown/refresh races, deduplication and stale renderer snapshots. Production build passed; lint reported 0 errors and 322 warnings. A 300-second public probe subscribed three rooms across 15 channels, received 651 unique messages and two deletion events, and recovered after an explicit retry at 90 seconds. A final 20-second read-only probe also received four messages and recovered after retry. Before the cutover, both this fork and upstream `a3570be` repeatedly closed with Pusher error 4001.

The actual app displayed seven saved rooms connected with no repeated connection rows. An isolated empty-profile cold boot verified the native main/preload path, rejection of invalid room descriptors and absence of renderer Node access. The private-channel JWT flow is confirmed by Kick's public client source and local permission/renewal fixtures; live private event arrival after that correction remains unverified.

The initially selected test runner was replaced after an audit finding; `4.1.11` is patched and supports the existing Vite `6.4.4` peer range. The final dependency audit still reports 60 package findings (1 low, 26 moderate, 32 high, 1 critical). These are release risks requiring separate review, not proof of application exploits or permission to run a broad forced upgrade.

A clean `npm ci` completed the official Electron installer/rebuild and passed the same 47 regressions and production build from the updated lockfile. Existing dependency deprecations, a git-dependency integrity warning and install-script policy warnings remain recorded as setup/release risks; they were not suppressed.

Review fixes verified on 2026-10-14: `npm run test:realtime` passed 71 tests across the controller, IPC adapter, room manager and event analyzer. Pin/unpin/repin, poll recreation and live/offline/live transitions retain opposing events; cached room re-add preserves 7TV routing; the analyzer recognizes redacted scalar types without changing historical input inference. Production build passed; lint reported 0 errors and 322 warnings.

Independent local smoke exercised the actual SDK over loopback HTTP/WebSocket: five intermittent private renewal failures recovered on one shared socket, while persistent private recovery failures stopped only the affected feed and public messages continued. A separate production smoke-runner fixture connected two rooms across ten subscriptions and recovered after explicit retry. Private recovery replaces the affected subscription and resets its retry episode on a fresh acknowledgment; events during that brief gap are not guaranteed replayed. No live events or native UI were exercised for these review fixes.

This is not release acceptance. Own-channel live send/reply acceptance has not been completed. Automated verification currently permits only local fixtures and read-only probes; live sends, deletions and moderation require fresh explicit authorization for the exact account, room and action. Never infer the target from an asynchronously changing active composer or automatically retry a live test message. The smoke/collector tools have no mutation operation.

Before an independent release is advertised as ready, record remaining private-event, own-channel send/reply, suspend/outage, packaging/update and dependency/security evidence. No version bump, package publication or release is part of this cutover. No upstream PR is planned. The profile-state migration and other unrelated backlog work remain unselected. See [the channel guide](docs/kick-websocket-channels.md) and [collector instructions](scripts/event-collection/README-event-collector.md).

### Failed-send feedback

Failed regular messages and replies keep their content and show a reason on the affected row: slow mode, rate limiting, login required, another recognized chat restriction, or a safe fallback. The preload sends only allowlisted error codes and a validated HTTP status when known across the isolation boundary; raw request objects, headers and credentials are not used as failure text.

If a Kick request times out or delivery is still unconfirmed after 30 seconds, check chat first. The message may already be visible. **Retry** asks you to choose **Send again** or **Cancel**. If Kick rejected the message, **Retry** sends it again immediately. **Copy** keeps the original text available without resending. KickTalk never retries automatically.

With telemetry enabled, `chat.input.send_message` explicitly parents `chat.send` / `chat.reply`, which parent their API spans. `message.operation_id` identifies the action across these spans; `message.temp_id` identifies its optimistic row. Local authentication failure has an operation ID but no optimistic row, API span or invented HTTP response. Fixed failure reasons, `error.type` and validated `http.response.status_code` reach the composer span. Manual retry starts a separate provider operation with new identifiers.

Confirmation produces `chat.send.confirmed` / `chat.reply.confirmed`; a 30-second unconfirmed row produces `chat.send.confirmation_timeout` / `chat.reply.confirmation_timeout` with `error.type=SEND_TIMEOUT` and `message.delivery=unconfirmed`. In the main window these are children of the original operation, even when its API request already ended. A late echo or an explicit confirmation can still confirm a timed-out row. Duplicate server publications do not consume another identical pending row. These spans exclude message bodies and credentials.

The detached Kick reply thread shows confirmation when the main chat window receives the reply back from Kick. API acceptance alone does not confirm delivery.

Confirmation-timeout spans identify where you composed the message (`app.window.page`). They show whether the send API accepted the request or was still pending (`send.api_outcome`), the room's realtime state in the main window (`realtime.room_state`, `none` when unobserved), and the time since its store last applied a chat message (`chat_pipeline.ms_since_apply`, omitted when unobserved). Ignored duplicate rows don't reset that age.

The provider owns `kicktalk_message_send_outcomes_total` and `kicktalk_message_send_transition_duration_seconds`. Each action records each applicable transition once:

- `attempted`: the regular-send or reply action began, including local authentication failures. Its duration is zero.
- `api_accepted`: the API call reported success. This does not establish delivery.
- `rejected`: the request failed or the action was blocked locally, with a fixed safe cause. A transport timeout can leave delivery uncertain.
- `confirmed`: the existing echo matcher or explicit confirmation replaced the optimistic row.
- `unconfirmed`: the optimistic row reached the 30-second confirmation deadline without confirmation.

These are transition events, not mutually exclusive final-result buckets. An echo can arrive before the API settles; a later request rejection remains a rejected request without undoing confirmed delivery. A timeout can precede eventual API acceptance or explicit confirmation. Removing or evicting a row cancels its confirmation timer without inventing a delivery outcome. Retrying is a new attempt; no transition automatically retries a message.

Transition durations are finite, nonnegative seconds from action start. Metric dimensions are bounded `outcome`, `message_type` (`regular` or `reply`) and optional allowlisted `cause`. Operation/temp IDs are trace-only. Metrics contain no identifiers, message content or credentials.

The old `kicktalk_messages_sent_total` and `kicktalk_message_send_duration_seconds` series are retired at this cutover, along with the `MESSAGE_SEND_DURATION` SLO-derived queries. Historically the sent counter counted calls to its handler unconditionally, including failed requests; it did not measure confirmed delivery. Existing data is not reinterpreted or backfilled. Repository dashboards now query the new outcome series for API acceptance, rejection, confirmation and uncertainty separately; historical dashboards must retain the old meaning for old data.

```bash
npm run test:messages
# All local regression suites (CI also runs this with coverage):
npm test
```

Verification on 2026-10-15: 51 send-failure/UI/real-SDK regressions and 71 existing realtime/tooling regressions passed. An isolated Chromium surface used the actual store, message component, parser and SCSS with synthetic bridge responses to exercise mapped/fallback/timeout text, copy, one-click retry, pending/confirmed transitions, keyboard focus and 320 px wrapping. An isolated Electron preload fixture used actual Axios over loopback HTTP for both send methods and verified safe error envelopes and stripped success responses. No saved account, live send or automatic retry was used. Production build passed; lint reported 0 errors and 319 warnings. The cause of the previously reported isolated failed send is still unknown.

Local OTEL readback initially found `[object Object]` failure descriptions and no cause code. After correction, actual renderer SDK → preload IPC → main OTLP relay → Podman `kicktalk-lgtm` produced 28 stored spans for 12 synthetic send/reply scenarios: slow mode, rate limiting, HTTP authentication rejection, unknown error, and confirmation timeouts after both accepted and still-pending requests. Real 30-second timers fired; API/timeout parent IDs, temp IDs, safe reasons, known HTTP statuses and absence of synthetic content/credentials were checked in Tempo. Local-auth traces separately verified no invented HTTP status. Grafana Explore displayed the timeout span and its `SEND_TIMEOUT` / `unconfirmed` attributes. Use the local workflow above, then search Tempo with `{ resource.service.name = "kicktalk-renderer" && span.error.type = "SEND_TIMEOUT" }`.

#### Repeatable failure-path check against local LGTM

```bash
npm run build
npm run smoke:otel-failures           # add `-- --serial` to run the five launches one after another
```

Prerequisites: the existing `kicktalk-lgtm` Podman container and `kicktalk-lgtm-data` volume from the section above (the command starts it if it is stopped and stops it again afterwards; it refuses to create, replace or delete it, and refuses to run if its ports are not loopback-only), `openssl`, and unprivileged user/network namespaces (`unshare -rn`). Nothing is installed. The harness enforces a fresh build: it exits with status 2 if any file under `src/` or `utils/` is newer than `out/main/index.js`, so run `npm run build` first.

What it does: five launches (send/reply scenarios, local-auth failure, exporter rejection/recovery, telemetry disabled at startup, telemetry disabled at runtime) run the production build with a fresh synthetic profile and synthetic tokens, each inside its own throwaway network namespace that has only a loopback interface. Chromium maps `kick.com`, `7tv.io`, `api.kicktalk.app` and `cdn.kicktalk.app` to a local HTTPS stub (throwaway certificate pinned by SPKI, removed afterwards) that scripts only the external API boundary; the real preload bridge, store, UI, OpenTelemetry SDK, IPC relay and exporters run unmodified, and the composer, reply button and Retry button are driven through the real UI. Synthetic realtime echoes enter at the existing main-to-renderer realtime IPC channel (`kick:realtime:event`); no store or telemetry helper is called to fake a transition. Export (OTLP/HTTP JSON) reaches only a counting receiver gate on the namespace's `127.0.0.1:4318`, which decodes every trace and metric payload, and either rejects with HTTP 401 or forwards to the LGTM container. Debug ports exist only inside those namespaces. Kick, Grafana Cloud and saved accounts are unreachable, and no saved profile is opened.

Two harness details keep the scripted sends reaching the stub. The preload's per-channel send guard (`utils/services/kick/kickAPI.js`) declines the ninth send inside 3 seconds locally and without a request, so the driver paces its attempts (at most seven per 3.5 seconds) and requires the stub to have answered each scripted rejection with its scripted status, rather than accepting a locally declined send as a failure. The page also runs with a tall emulated viewport, because the virtualized message list unmounts rows that scroll out of view and the peer message (the reply target) must stay mounted for every reply case.

What it proves, reading the traces back from Tempo and the metrics from the receiver: for regular and reply sends, a mapped rejection (`SLOW_MODE_ERROR`, HTTP 422, including a rejected send followed by one explicit manual retry that is then confirmed), an unknown failure (HTTP 503), a local authentication failure (composer and provider spans, no HTTP status, no request), a request accepted and confirmed by a realtime echo (repeated with a duplicate publication of the same server ID), two identical concurrent actions that stay separate, a request accepted without an echo, an echo that arrives only after the 30-second timeout (it stays a separate server row and is not a confirmation), and a request still pending after 30 seconds. It asserts the full composer → provider → API (→ confirmation or timeout) span tree with a shared operation ID and the visible row's temp ID, the ERROR status and cause/reason (equal to the text the app showed), an HTTP status only when one was received, and exactly one stub request per message with no automatic retry (the single manual retry produces exactly one more). From the exported OTLP metrics it asserts exact cumulative counts and histogram observation counts for `kicktalk_message_send_outcomes_total` / `kicktalk_message_send_transition_duration_seconds` per outcome, message type and cause (latest snapshot per series, never a sum of repeated exports), only the bounded `outcome`, `message_type` and `cause` labels, monotonic counters, zero attempted-duration and measured timeout durations. It also asserts that receiver rejection (401) is survived and later recovered by both the main-process SDK and the renderer relay, that spans exported during rejection are neither replayed nor stored, that the two export paths are distinct (separate services and exporters), that a telemetry-disabled profile makes zero receiver requests while the enabled runs make many, that switching telemetry off at runtime (`window.app.store.set('telemetry', { enabled: false })`) leaves zero trace, relay or periodic metric requests at the receiver afterwards, and that no synthetic content or credential appears in any exported or stored payload.

Output is one `PASS`/`FAIL` line per check with trace and temp IDs only. The exit status is 0 only if every check passed (2 for unmet prerequisites). Every wait is bounded, and the temporary directory, sockets, certificate and any leftover processes are removed on success, failure or interruption. A full run takes about a minute with the default concurrent launches, because the real 30-second confirmation timers and Tempo ingestion dominate. The failed and unconfirmed spans it creates are intentional test data in the local LGTM volume; nothing is sent to Kick.

### Twitch chat (optional)

Kick and Twitch sign-ins are independent. You can use Kick without signing in to Twitch, or use Twitch without signing in to Kick. KickTalk does not contact Twitch until you choose to sign in to Twitch.

- **Sign in:** choose **Sign in to Twitch** in **Settings → Accounts**. Twitch opens in your browser and returns to a loopback address on this computer (`http://localhost:17653/twitch/callback`). To switch Twitch accounts, sign out there, then sign in with the other account. Twitch credentials are kept in the OS secure storage when it is available; otherwise the sign-in lasts for the current session only and you sign in again after restart. The app validates saved sessions at startup and validates the token hourly while signed in.
- **Add channels:** sign in to Twitch before adding a Twitch channel in **Add Chatroom**. Fill in only the Twitch field for a Twitch-only tab, or fill in both fields to pair a Twitch channel with a Kick channel.
- **Linked channel suggestions:** after signing in to Twitch, enter a Kick or Twitch channel in **Add Chatroom**. The **7TV matching** dot pulses during lookup and turns steady green when 7TV responds, even if there's no verified match. You can edit or clear a suggestion, enter the other channel yourself, or add just one channel. Matching names never connect automatically.
- **Combined by default, or separate:** in **Add Chatroom**, choose **Combined** for one shared tab or **Separate** for two tabs. A combined tab is anchored on the Kick channel and uses one avatar. It prefers Kick by default; right-click the tab and choose **Use Twitch Profile Icon** to switch, or **Use Kick Profile Icon** to switch back. If the preferred image is unavailable, the tab uses the other one. Hover or keyboard-focus a tab to see its platform logos over the avatar. A faint edge marks each row's platform (green for Kick, purple for Twitch). Right-click the tab and choose **Separate Kick and Twitch** to get independent tabs, then **Combine with …** to merge them again.
- **Joining an open tab:** when you add only one channel and exactly one verified 7TV-linked counterpart is already open in its own, unpaired tab, the new channel joins that tab. Existing pairs stay as they are. If you clear a suggested counterpart, the channel opens in its own tab.
- **Connection status:** the header shows muted Kick and Twitch logos. Hover or keyboard-focus a logo to reveal its platform color and connection details. A dot flags a connection that isn't ready or may have missed messages. Click a failed or dropped connection to retry it.
- **Chatters:** the combined chat header adds the available Kick and Twitch viewer counts; it doesn't deduplicate people watching on both platforms. Open Chatters for the separate counts and searchable chatter lists. Twitch lists people seen in the chat messages KickTalk still has, not everyone watching. Kick's 7TV viewer list is unchanged.
- **Sending:** the logo at the left of the message box shows the destination. If only one platform is live, an empty composer defaults to it. Once you start a draft, a stream starting or ending won’t switch platforms. Send or clear the draft to release that lock. To switch manually, click the logo or press **Ctrl+Shift+S** (**Cmd+Shift+S** on macOS). Each platform keeps its own draft. A message never goes to both. Replies stay on the original platform until you send or cancel them.
- **Shared chat:** Twitch Shared Chat messages from another channel in the session are labeled with their source channel.
- **Chat GIFs:** native Twitch GIFs received in chat render inline. KickTalk shows the caption instead if **Animate Emotes** is set to *Never*, your system requests reduced motion, or the image is unavailable. GIF display is separate from link previews; KickTalk doesn’t send native GIFs.
- **Emote refresh:** right-click the chat header and choose **Refresh Emotes**, or press **F5** in the pane. Each available platform gets one status line that updates in place after its native and 7TV requests finish. If you’re signed out of Twitch, a combined pane refreshes only Kick.
- **Link previews:** **Settings → Chat → Appearance → Link Previews** applies to both platforms. **Clips and images** shows Kick clip cards and supported images; **All links** also shows webpage previews where available.
- **Search:** use **Ctrl+F** (**Cmd+F** on macOS) or the chat header's **Search** action to search retained messages and replies by text or sender. A combined tab searches both platforms and labels each result. Search does not fetch older chat.
- **Twitch user cards:** click a Twitch username in chat to open their card and read the messages KickTalk still has from that user in that room. The log stays in memory and updates while the card is open. It does not fetch older messages or require extra Twitch permissions.
- **Twitch reply threads:** click the quoted message in a Twitch reply to open the conversation and reply from that window. Threads use only messages KickTalk still has in that room; they do not fetch older replies.
- **Mentions and highlights:** live Twitch mentions, replies to you, and configured phrases use the existing **Settings → Notifications → Mentions** controls. Messages loaded from history do not trigger alerts.
- **Chat history (off by default):** turn on **Load Twitch chat history** in **Settings → Accounts** to show up to 100 recent messages when a Twitch chat opens, and to fill in messages missed while Twitch chat reconnects. History comes from the third-party [Recent Messages](https://recent-messages.robotty.de/) service, which receives the channel names you open but never your Twitch sign-in. History rows are never counted as mentions or unread messages. With history off, KickTalk shows only chat received while it is connected.
- **Reconnect gaps:** one chat line follows the interruption from reconnecting through any opted-in history recovery. It says what was restored, whether history may still be incomplete, or if reconnecting or restoring failed. Repeated drops before live chat resumes or history fills the gap reuse that line.
- **Local mutes:** [Mute a Twitch chatter](#muted-users) to hide their messages in KickTalk without changing anything on Twitch.
- **Rejected messages:** when Twitch rejects the text itself, choose **Edit message** instead of resending it unchanged. The editor keeps the original reply target. Change the text and press Enter to send, or choose **Cancel edit**. A different draft stays intact.
- **Uncertain sends:** if KickTalk cannot confirm a Twitch send, the row is marked uncertain. Check chat before retrying.

For development, register a **public** Twitch application with redirect URL `http://localhost:17653/twitch/callback` and set its Client ID as `MAIN_VITE_KT_TWITCH_CLIENT_ID` (see `.env.example`). The app uses no client secret. Twitch behavior against the live service has not been verified in this document.

### 7TV paints and badges

**Settings → Chat → Appearance → 7TV Paints** and **7TV Badges** (both on by default). Turning one off shows usernames in their normal color, or hides 7TV badges, in chat, the user card and the chatters list. Changes apply to open windows immediately.

### Kick moderation feedback

Quick moderation controls and the Kick user card show when a ban, timeout, or unban is pending and whether Kick accepted it. The provider’s moderation event is still the chat receipt; a failed or unconfirmed action is shown next to the controls.

### Muted users

On **Kick and Twitch**, hover over another chatter’s message and use **Mute**, or click their username and choose **Mute** on the user card. Unmute from the card if it’s still open, or from **Settings → Chat → Muted Users**.

Kick mutes apply to your Kick account. Twitch mutes are saved on this device for each Twitch account and take effect again when you sign in to that account, including after a restart. They don’t affect Twitch.

### Live notifications

Right-click a chatroom tab and choose **Notify When Live** (or **Stop Notifying When Live**), or switch streamers on in **Settings > Notifications > Live**. Both write `liveNotifications.streamers` (chatroom ids: the Kick id, or `twitch:<user id>`) in the electron-store settings and stay in sync. Every streamer is off by default. A combined Kick and Twitch tab switches both of its rooms, which keep that choice if separated. The Settings window lists the tabs that were open in the main window when Settings was opened, in tab order (the main window passes the roster). Rooms added while Settings is open appear the next time it is opened.

A native OS notification ("<streamer> is live", with the stream title) is shown only for an offline-to-live transition delivered as a `StreamerIsLive` or `LivestreamUpdated` push event. Clicking it restores and focuses the window and selects that room. Startup, reconnect and the initial chatroom-info fetch only update state and never notify; a repeat event for the same livestream id does not re-notify, and an event whose `created_at` is more than 5 minutes old is treated as stale. If **Enable Notifications** and **Sound** are on in Settings, the existing notification sound also plays; the OS notification itself is silent.

Twitch rooms notify ("<streamer> is live on Twitch") when the once-a-minute live check finds a new broadcast after a known offline status, so the notification can arrive up to a minute after the stream starts. The first check after opening a room or signing in only records the status. The same broadcast id, broadcast start, 5-minute staleness and sound rules apply. A combined tab notifies once: a platform going live while the other one is already live stays silent.

The renderer sends `{ chatroomId, streamerName, streamTitle }` over `liveNotification:show`; main (`src/main/services/liveNotification.cjs`) accepts it only from the main window, validates and bounds it, and issues the `Notification`. A missed live event (for example while the machine was suspended) means no notification; see the board card on live status after suspend/wake.

```bash
npm run test:live
```

### Chat auto-scroll

Hover over a message to hold the chat in place while you read it or click an action. If you select text, chat stays still until you clear the selection. Live scrolling catches up afterward unless you’ve scrolled back manually. Use **Scroll to bottom** to return to live chat.

### Jump to a mention

Open **Mentions** from the bell and choose **Jump to message** to see the original message in context. KickTalk briefly highlights it and pauses live scrolling. Choose **Scroll to bottom** to catch up. If the message is hidden or no longer in chat history, the jump opens the channel at the latest messages instead.

### Chat scrollbar markers

Each chat pane marks highlighted messages and your own messages in the native scrollbar track, beneath the thumb. Highlight markers reuse the message-row highlight rule and your configured highlight color at 70% opacity. Own-message markers use the signed-in user's identity and the theme's muted tertiary text color at 45% opacity. Single-category marks span the track; positions containing both categories split into two halves. No scrollbar means no visible marks.

Markers cover the pane's retained, filtered history, including rows outside the viewport. Trimming a message removes its marker and repositions the remaining marks. Positions are approximated by message index and grouped into 5px track cells; variable-height rows can differ from their exact scroll offsets. Markers do not intercept scrolling or provide click-to-jump.

### Build

```bash
# For windows
$ npm run build:win

# For macOS
$ npm run build:mac

# For Linux
$ npm run build:linux
```
