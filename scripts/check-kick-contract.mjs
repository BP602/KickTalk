#!/usr/bin/env node
// Opt-in check that Kick's public, read-only endpoints still match what KickTalk reads. Not run in CI.
// Unauthenticated: no account, cookie, token or message is sent or stored. See README, "Kick API contract check".
import { parseArgs } from 'node:util';
import { DEFAULT_CHANNELS, KICK_ORIGIN, formatReport, runContractCheck } from './lib/kick-contract.mjs';

const usage = `Usage: node scripts/check-kick-contract.mjs [options] [channel-slug ...]

Requests each channel's v2 payload, v1 payload and emote sets from kick.com, checks them against the fields the app
reads, and checks that every image URL among them loads. Sequential and unauthenticated. Exits 1 on any failure.

Options:
  --channels a,b,c     Channel slugs (default: ${DEFAULT_CHANNELS.join(',')}). Slugs may also be positional.
  --timeout <ms>       Per-request timeout (default 10000).
  --delay <ms>         Pause between requests (default 300).
  --require-live       Fail when none of the sampled channels is live (live fields cannot be checked otherwise).
  --allow-mitigated    Exit 0 when the only failures are ones the app already works around.
  --json               Print the report as JSON instead of text.
  -h, --help           Show this help.`;

// Returns the exit status instead of calling process.exit(): an exit right after a large write to a pipe can
// truncate the output, so the process ends on its own once stdout has drained.
async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        channels: { type: 'string' },
        timeout: { type: 'string', default: '10000' },
        delay: { type: 'string', default: '300' },
        origin: { type: 'string', default: KICK_ORIGIN },
        'require-live': { type: 'boolean', default: false },
        'allow-mitigated': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    console.error(`${error.message}\n\n${usage}`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    console.log(usage);
    return 0;
  }

  const channels = [...(values.channels ? values.channels.split(',') : []), ...positionals].map((slug) => slug.trim()).filter(Boolean);
  const timeoutMs = Number(values.timeout);
  const delayMs = Number(values.delay);
  const invalid = channels.find((slug) => !/^[a-z0-9_-]{1,25}$/i.test(slug));
  if (invalid || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(delayMs) || delayMs < 0) {
    console.error(`${invalid ? `Invalid channel slug: ${invalid}` : 'Invalid --timeout or --delay'}\n\n${usage}`);
    return 2;
  }

  const report = await runContractCheck({
    channels: channels.length > 0 ? channels : DEFAULT_CHANNELS,
    origin: values.origin,
    timeoutMs,
    delayMs,
    requireLive: values['require-live'],
    allowMitigated: values['allow-mitigated'],
  });

  const stripRefs = (key, value) => (key === 'field' || key === 'mitigation' ? undefined : value);
  console.log(values.json ? JSON.stringify(report, stripRefs, 2) : formatReport(report));
  return report.summary.failed ? 1 : 0;
}

process.exitCode = await main();
