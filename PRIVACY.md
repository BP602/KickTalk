# KickTalk privacy policy

KickTalk is a desktop chat client for Kick, with optional Twitch chat. You can use Twitch without signing in to Kick. It has no KickTalk account system and no advertising. This policy describes what the app sends over the network and how to control it.

## Content you ask for

Using the app contacts the services that provide the chat you open. These requests reveal your IP address and the channels you open to each service, under that service's own privacy policy:

- Kick (kick.com and its servers): sign-in, chat, recent messages when a room opens or reconnects, channel information, emotes, sending messages and moderation actions you take.
- 7TV (7tv.io, 7tv.app): emotes, badges and paints for the channels you open. If you sign in to Kick with a linked 7TV account, KickTalk periodically sends your 7TV ID and each open Kick channel's ID to 7TV, even when you aren't chatting. It reports a channel more often while a recent message of yours is probably still on other people's screens. KickTalk works that out on your computer. These updates can make your presence and cosmetics visible to others. They don't include the message text. Only after you sign in to Twitch, **Add Chatroom** can send a channel's platform ID to 7TV to find links to channels on the other platform. KickTalk does not automatically connect channels with matching names.
- KickTalk cosmetics (api.kicktalk.app, cdn.kicktalk.app): KickTalk badges and the supporter list.
- Twitch (twitch.tv, id.twitch.tv, api.twitch.tv, eventsub.wss.twitch.tv and Twitch media servers): sign-in, token validation at startup for a saved session and hourly while signed in, channel lookup, the live status of open Twitch channels once a minute, chat events, badges and emotes for standalone or paired Twitch channels, and Twitch messages you send. KickTalk does not contact Twitch before you choose to sign in to Twitch. You must be signed in to Twitch to add a Twitch channel. Unless you turn on Twitch chat history, Twitch chat is current-chat only: nothing earlier is loaded, and messages missed during a reconnect are not recovered.
- Recent Messages (recent-messages.robotty.de), only when you turn on **Load Twitch chat history** in **Settings > Accounts** (off by default): recent chat for the Twitch channels you open, and the messages missed while Twitch chat reconnects. The service receives the channel names and your IP address, never your Twitch credentials.
- Streamlink, only when you enable it in Settings and launch a stream.
- Link previews: **Settings > Chat > Appearance > Link Previews** controls automatic requests for links in Kick and Twitch chat. Preview hosts receive your IP address. **Clips and images** loads Kick clip details and images from supported hosts. **All links** also requests eligible linked HTTPS pages and their preview images. Choose **Off** to stop automatic preview requests.

**Streamer & moderator events** in **Settings > Accounts** is off by default. Turning it on asks Twitch for additional read permissions. While enabled, KickTalk asks Twitch which channels you moderate and subscribes to eligible events in your own channel and the channels you moderate. Turning it off stops those subscriptions without signing you out or revoking the grant on Twitch.

Your Kick session is stored on your computer and sent only to Kick.

Your Twitch credentials are stored on your computer, encrypted with the operating system's secure storage when available; otherwise they last only for the current session. They are sent only to Twitch and are never exposed to the app's windows. The app has no Twitch client secret. Signing out in **Settings > Accounts** removes the Twitch session. To switch Twitch accounts, sign out and then sign in with the other account. Local Twitch mutes are kept in memory and are cleared on sign-out, account changes, or restart. Mutes are not sent to Twitch.

## Automatic updates

When Auto Update is on, the app checks the KickTalk releases on GitHub (github.com/BP602/KickTalk) at startup and downloads new versions. GitHub receives your IP address and the app version. Turn this off in the Windows installer or in Settings > General > Auto Update.

## Diagnostic telemetry

Telemetry is off unless you turn it on, either in the Windows installer or in Settings > General > Telemetry & Analytics. When on, the app sends performance and reliability data to the KickTalk maintainer's Grafana Cloud account (Grafana Labs). This includes the app version, operating system type and version, process CPU, memory and GPU usage, window state, connection and message-send outcomes, request timings, and the names and IDs of the Kick channels and the IDs of the Twitch channels where these happen, so problems with a channel can be investigated.

Telemetry does not include Twitch credentials or tokens, your Twitch account name or ID, other chatters' account names or IDs, or Twitch message content. Telemetry does not include your name, your Kick account or other chatters' accounts, your computer's name or user folder, message text or IDs, passwords or session tokens. Data is grouped by a random ID that changes every time the app starts, so it is not linked to you. Like any server, Grafana Labs receives your IP address when data is uploaded.

Settings > General > Report a problem copies a report you can paste into a bug report. It contains the app version, operating system, the random ID of the current app start, and how many channels are connected. It contains no names, account details or messages. With telemetry off, nothing is sent; with telemetry on, one report event with the same information is sent so the maintainer can find the session.

Turning telemetry off stops collection immediately. Data already sent is kept by Grafana Cloud under the maintainer's retention settings.

## Contact

Questions and deletion requests: open an issue at github.com/BP602/KickTalk.
