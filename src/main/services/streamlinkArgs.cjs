'use strict';

// Shell-style grouping only: no expansion, operators, or shell execution.
function parseStreamlinkArgs(input = '') {
  const args = [];
  let value = '';
  let quote = null;
  let started = false;

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    const next = input[index + 1];
    if (char === '\\' && quote !== "'" &&
        (next === '"' || next === '\\' || (!quote && (next === "'" || /\s/.test(next || ''))))) {
      value += next;
      index++;
      started = true;
    } else if (char === quote) {
      quote = null;
    } else if (!quote && (char === '"' || char === "'")) {
      quote = char;
      started = true;
    } else if (!quote && /\s/.test(char)) {
      if (started) args.push(value);
      value = '';
      started = false;
    } else {
      value += char;
      started = true;
    }
  }

  if (quote) {
    throw new Error('Streamlink custom arguments contain an unterminated quote.');
  }
  if (started) args.push(value);
  return args;
}

// Each site's low-latency toggle and the standalone flag it owns. Both default to on.
const LOW_LATENCY = {
  kick: { setting: 'kickLowLatency', flag: '--kick-low-latency' },
  twitch: { setting: 'twitchLowLatency', flag: '--twitch-low-latency' },
};
const OWNED_FLAGS = new Set(Object.values(LOW_LATENCY).map(({ flag }) => flag));

// `platform` is the stream's site ("kick" or "twitch"); only its own low-latency toggle applies.
function buildStreamlinkArgs(streamUrl, quality, settings = {}, platform = 'kick') {
  const {
    player = 'mpv',
    customArgs = '--player-args="--cache=no --speed=1.01"',
  } = settings;
  const args = [streamUrl, quality];

  if (player && player.trim()) {
    args.push('--player', player.trim());
  }
  const lowLatency = LOW_LATENCY[platform];
  if (lowLatency && settings[lowLatency.setting] !== false) {
    args.push(lowLatency.flag);
  }

  // The toggles own these standalone options, including flags in legacy settings.
  for (const arg of parseStreamlinkArgs(customArgs)) {
    if (!OWNED_FLAGS.has(arg)) args.push(arg);
  }
  return args;
}

module.exports = { parseStreamlinkArgs, buildStreamlinkArgs };
