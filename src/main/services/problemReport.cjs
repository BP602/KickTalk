'use strict';

// A problem report the user copies into a bug report: enough to find the session in telemetry
// and to see the connection state at that moment, without account names, messages or channel names.
const SYMPTOMS = {
  chat_stopped: 'Chat stopped updating',
  send_failed: 'Messages fail to send',
  media_missing: 'Images or emotes missing',
  freeze_crash: 'Freeze or crash',
  other: 'Something else',
};
const PROBLEM_SYMPTOMS = new Set(Object.keys(SYMPTOMS));

const notificationAge = (ms) => {
  if (ms === null || ms === undefined) return 'no EventSub notification received yet';
  const seconds = Math.round(ms / 1000);
  return seconds < 120 ? `last EventSub notification ${seconds} s ago` : `last EventSub notification ${Math.round(seconds / 60)} min ago`;
};

// Counts and state only: no account, channel or error text beyond the internal auth error code.
function twitchLine(twitch) {
  if (!twitch.signedIn) return `Twitch: signed out${twitch.authError ? ` (auth error: ${twitch.authError})` : ''}`;
  const shards = `${twitch.shards} EventSub ${twitch.shards === 1 ? 'shard' : 'shards'}`;
  return `Twitch: signed in; ${twitch.rooms} rooms (${twitch.ready} ready, ${twitch.reconnecting} reconnecting, ` +
    `${twitch.failed} failed); ${shards}; ${notificationAge(twitch.msSinceLastNotification)}`;
}

const chatMessageAge = (ms) => {
  if (ms === null) return 'no chat messages received yet';
  const seconds = Math.round(ms / 1000);
  return seconds < 120 ? `last chat message ${seconds} s ago` : `last chat message ${Math.round(seconds / 60)} min ago`;
};

function createProblemReport({
  symptom, at, appVersion, electronVersion, platform, osRelease, sessionId,
  telemetryEnabled, health, realtime, pipeline, twitch, traceId,
}) {
  const exporter = (entry) => (typeof entry?.state === 'string' ? entry.state : 'unknown');
  const trace = traceId || (telemetryEnabled ? 'not sent (telemetry is not active yet)' : 'not sent (telemetry is off)');
  return [
    'KickTalk problem report',
    `Problem: ${SYMPTOMS[symptom]}`,
    `Time: ${at.toISOString()}`,
    `Version: KickTalk ${appVersion}, Electron ${electronVersion}, ${platform} ${osRelease}`,
    `Session: ${sessionId}`,
    `Telemetry: ${telemetryEnabled ? `on (main ${exporter(health?.main)}, renderer ${exporter(health?.renderer)})` : 'off'}`,
    `Report trace: ${trace}`,
    `Realtime: ${realtime.rooms} rooms (${realtime.ready} ready, ${realtime.reconnecting} reconnecting, ${realtime.failed} failed); ` +
      `gateway ${realtime.gatewayConnected ? 'connected' : 'disconnected'}; ${chatMessageAge(realtime.msSinceLastChatMessage)}`,
    ...(twitch ? [twitchLine(twitch)] : []),
    `Chat pipeline: ${pipeline ? `${pipeline.stalled} of ${pipeline.rooms} receiving rooms stalled` : 'main window did not answer'}`,
    'This report contains no account names, messages or channel names.',
  ].join('\n');
}

module.exports = { PROBLEM_SYMPTOMS, createProblemReport };
