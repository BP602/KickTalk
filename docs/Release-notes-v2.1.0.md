# KickTalk v2.1.0 Release Notes

First release from the independently maintained BP602/KickTalk repository. It rebuilds the realtime layer after Kick retired the old Pusher endpoint, upgrades to Electron 44, and adds failed-send diagnostics.

## 🚀 New Features
- **Go-live notifications**: a desktop notification when a followed streamer goes offline to live, opt-in per streamer, with sound gating. Initial, stale and repeated events stay silent.
- **Scrollbar markers**: mentions and your own messages are marked on the chat scrollbar.
- **Animate emotes setting**: Kick and 7TV emotes can be shown as a static first frame. Emote actions stay available in static mode.
- **Low-latency Kick playback**: new default-on setting. Quoted Streamlink arguments are preserved.
- **Failed sends explain themselves**: a failed or unconfirmed message shows a safe reason. A late echo after the 30-second timeout confirms the message, and a pending send is preferred over an older uncertain match.
- **Telemetry health in Settings**: shows main and renderer exporter state, recovery, and a manual diagnostic.

## 🐛 Bug Fixes & Improvements
- **Realtime**: the Kick transport moved from the dead Pusher endpoint to the Centrifugo gateway. Reconnects are bounded, fatal closes are terminal, and connection system messages are coalesced.
- **Live thumbnails**: loaded from the v1 channel payload instead of the stream.kick.com URL that returns 403. The channel banner shows first and the add-channel lookup uses the same source.
- **Profile images**: chatroom tabs and other profile images fall back to default icons when loading fails, and stale tab pictures refresh.
- **Split panes**: a reply is sent from the composer that opened it.
- **Reply thread and user dialogs**: KickTalk badges are resolved per sender.
- **Auto Update off**: no longer downloads updates or installs on quit.
- **Emotes**: no repeated Kick emote refetch, no emote-button icon churn, no duplicate React keys in emote suggestions.
- **Signed-out start** no longer clears saved chatrooms.
- **Hidden and minimized window**: Chromium background throttling is restored for the main window while realtime ingestion and notifications continue.

## 🔧 Technical Improvements
- Electron 44.7.0, an updated Vite toolchain, runtime security updates, reproducible `npm ci` installs, electron-builder 26.18.0 and electron-updater 6.8.11.
- OpenTelemetry SDK and exporters aligned on one supported release train.
- Send outcomes (attempted, accepted, rejected, confirmed, unconfirmed) are recorded once per transition. The ambiguous messages-sent counter and send-duration histogram are retired, with no backfill.
- Operational tracing for renderer hangs, child-process exits, runtime exceptions, auth validation outcomes, 7TV retry and recovery, and room-load stages with bounded retry. The new IPC validates the sender and current consent, and exports fixed categories only (no error text, stacks, URLs, credentials or message content).
- Process-role CPU and memory, NVIDIA GPU and window-state sampling, exported as delta gauges.
- Vitest node and jsdom projects, a shared store test harness, Playwright Electron end-to-end tests in headless Gamescope, and CI running lint and tests with coverage on every push and PR.

## ⚠️ Breaking Changes
- The `messages-sent` counter and the send-duration histogram no longer exist. Dashboards that read them need the new send-outcome metrics.

## 🔄 Migration Notes
- Electron 44 and the new realtime transport are not covered by automated packaged-build checks on Windows or macOS. This release was validated on Linux only.
- Release binaries are not code-signed.

---
**Full Changelog**: [v2.0.2...v2.1.0](https://github.com/BP602/KickTalk/compare/v2.0.2...v2.1.0)
