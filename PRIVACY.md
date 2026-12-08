# KickTalk privacy policy

KickTalk is a desktop chat client for Kick. It has no KickTalk account system and no advertising. This policy describes what the app sends over the network and how to control it.

## Content you ask for

Using the app contacts the services that provide the chat you open. These requests reveal your IP address and the channels you open to each service, under that service's own privacy policy:

- Kick (kick.com and its servers): sign-in, chat, channel information, emotes, sending messages and moderation actions you take.
- 7TV (7tv.io, 7tv.app): emotes, badges and paints for the channels you open.
- KickTalk cosmetics (api.kicktalk.app, cdn.kicktalk.app): KickTalk badges and the supporter list.
- Streamlink, only when you enable it in Settings and launch a stream.

Your Kick session is stored on your computer and sent only to Kick.

## Automatic updates

When Auto Update is on, the app checks the KickTalk releases on GitHub (github.com/BP602/KickTalk) at startup and downloads new versions. GitHub receives your IP address and the app version. Turn this off in the Windows installer or in Settings > General > Auto Update.

## Diagnostic telemetry

Telemetry is off unless you turn it on, either in the Windows installer or in Settings > General > Telemetry & Analytics. When on, the app sends performance and reliability data to the KickTalk maintainer's Grafana Cloud account (Grafana Labs). This includes the app version, operating system type and version, process CPU, memory and GPU usage, window state, connection and message-send outcomes, request timings, and the names and IDs of the Kick channels where these happen, so problems with a channel can be investigated.

Telemetry does not include your name, your Kick account or other chatters' accounts, your computer's name or user folder, message text or IDs, passwords or session tokens. Data is grouped by a random ID that changes every time the app starts, so it is not linked to you. Like any server, Grafana Labs receives your IP address when data is uploaded.

Settings > General > Report a problem copies a report you can paste into a bug report. It contains the app version, operating system, the random ID of the current app start, and how many channels are connected. It contains no names, account details or messages. With telemetry off, nothing is sent; with telemetry on, one report event with the same information is sent so the maintainer can find the session.

Turning telemetry off stops collection immediately. Data already sent is kept by Grafana Cloud under the maintainer's retention settings.

## Contact

Questions and deletion requests: open an issue at github.com/BP602/KickTalk.
