// Contract of the public, read-only Kick endpoints KickTalk depends on, and the checks that compare live responses
// with it. Pure apart from the injected `fetch`: the CLI (scripts/check-kick-contract.mjs) supplies the real one,
// tests supply fixtures. Nothing here reads a cookie, token or account; requests carry only the headers built in
// `requestInit`.
//
// The spec below is derived from what the code reads, not from a recorded response. `readBy` names the consumer
// so a field can be removed here when the app stops reading it. Path syntax: `a.b` nests, `a[]` visits every
// array item. A field whose ancestor is null or absent is skipped; the ancestor has its own entry and reports.
//
// Field options: `type` (one type or a list of `string|number|boolean|object|array`), `optional` (key may be
// absent), `nullable` (value may be null), `image` (the string value is an image URL that must load; `max` caps
// the URLs probed per field, `url` maps the value to the URL the app builds from it), `mitigation` (a failing
// image is covered while the named other image loads).

export const KICK_ORIGIN = 'https://kick.com';
export const DEFAULT_CHANNELS = ['kaicenat', 'adinross', 'xqc'];
export const USER_AGENT = 'KickTalk-contract-check (read-only, unauthenticated)';

const KICK_API = 'utils/services/kick/kickAPI.js';
const STREAMER_INFO = 'src/renderer/src/components/Chat/StreamerInfo.jsx';
const CHAT_PROVIDER = 'src/renderer/src/providers/ChatProvider.jsx';
const EMOTE_PICKER = 'src/renderer/src/components/Chat/Input/EmoteDialogs.jsx';
const KICK_EMOTE_SECTIONS = 'src/renderer/src/components/Chat/Input/useAccessibleKickEmotes.js';

export const SPEC = {
  // getChannelInfo / getChannelChatroomInfo: the app's single source of room identity, chat modes and live state.
  channelV2: {
    label: 'channel v2',
    path: (slug) => `/api/v2/channels/${slug}`,
    fields: [
      { path: 'id', type: 'number', readBy: CHAT_PROVIDER },
      { path: 'user_id', type: 'number', readBy: `${CHAT_PROVIDER} (7TV lookup, room validity)` },
      { path: 'slug', type: 'string', readBy: STREAMER_INFO },
      { path: 'user', type: 'object', readBy: CHAT_PROVIDER },
      { path: 'user.username', type: 'string', readBy: CHAT_PROVIDER },
      {
        path: 'user.profile_pic',
        type: 'string',
        nullable: true,
        image: { max: 1 },
        readBy: `${STREAMER_INFO}, src/renderer/src/utils/chatroomProfile.js`,
      },
      { path: 'banner_image', type: 'object', optional: true, nullable: true, readBy: STREAMER_INFO },
      { path: 'banner_image.url', type: 'string', image: { max: 1 }, readBy: STREAMER_INFO },
      { path: 'chatroom', type: 'object', readBy: CHAT_PROVIDER },
      { path: 'chatroom.id', type: 'number', readBy: `${CHAT_PROVIDER} addChatroom` },
      { path: 'chatroom.chat_mode', type: 'string', readBy: 'src/renderer/src/components/Chat/Input/index.jsx' },
      { path: 'chatroom.followers_mode', type: 'boolean', readBy: CHAT_PROVIDER },
      { path: 'chatroom.emotes_mode', type: 'boolean', optional: true, readBy: CHAT_PROVIDER },
      { path: 'chatroom.subscribers_mode', type: 'boolean', optional: true, readBy: CHAT_PROVIDER },
      { path: 'chatroom.slow_mode', type: 'boolean', optional: true, readBy: CHAT_PROVIDER },
      { path: 'subscriber_badges', type: 'array', readBy: 'src/renderer/src/components/Cosmetics/Badges.jsx' },
      { path: 'subscriber_badges[]', type: 'object', readBy: 'utils/constants.js kickBadgeMap' },
      { path: 'subscriber_badges[].months', type: 'number', readBy: 'utils/constants.js kickBadgeMap' },
      { path: 'subscriber_badges[].badge_image', type: 'object', readBy: 'utils/constants.js kickBadgeMap' },
      {
        path: 'subscriber_badges[].badge_image.src',
        type: 'string',
        image: { max: 2 },
        readBy: 'utils/constants.js kickBadgeMap',
      },
      { path: 'livestream', type: 'object', nullable: true, readBy: `${KICK_API} withWorkingLiveThumbnail` },
      { path: 'livestream.id', type: 'number', readBy: STREAMER_INFO },
      { path: 'livestream.is_live', type: 'boolean', readBy: `${CHAT_PROVIDER} setInitialChatroomInfo` },
      { path: 'livestream.viewer_count', type: 'number', readBy: STREAMER_INFO },
      { path: 'livestream.session_title', type: 'string', nullable: true, readBy: STREAMER_INFO },
      { path: 'livestream.created_at', type: 'string', readBy: `${STREAMER_INFO}, src/renderer/src/utils/liveNotifications.js` },
      { path: 'livestream.thumbnail', type: 'object', nullable: true, readBy: STREAMER_INFO },
      {
        // 2026-11-03: stream.kick.com answered 403 for every live channel. The app replaces this field from v1
        // (withWorkingLiveThumbnail), so a failure here is mitigated while the v1 thumbnail still loads.
        path: 'livestream.thumbnail.url',
        type: 'string',
        image: { max: 1 },
        mitigation: { endpoint: 'channelV1', path: 'livestream.thumbnail.url', by: `${KICK_API} withWorkingLiveThumbnail` },
        readBy: `${STREAMER_INFO}, StreamerCardImage.jsx`,
      },
    ],
  },
  // withWorkingLiveThumbnail: the fallback source of `livestream.thumbnail`. Only that field is read.
  channelV1: {
    label: 'channel v1',
    path: (slug) => `/api/v1/channels/${slug}`,
    fields: [
      { path: 'livestream', type: 'object', nullable: true, readBy: `${KICK_API} withWorkingLiveThumbnail` },
      { path: 'livestream.thumbnail', type: 'object', nullable: true, readBy: `${KICK_API} withWorkingLiveThumbnail` },
      { path: 'livestream.thumbnail.url', type: 'string', image: { max: 1 }, readBy: `${KICK_API} withWorkingLiveThumbnail` },
    ],
  },
  // getKickEmotes: sets for the picker and for message rendering. The array is checked as `sets`.
  emotes: {
    label: 'emotes',
    path: (slug) => `/emotes/${slug}`,
    wrap: 'sets',
    fields: [
      { path: 'sets', type: 'array', readBy: `${KICK_API} processKickEmotes` },
      { path: 'sets[]', type: 'object', readBy: `${KICK_API} processKickEmotes` },
      { path: 'sets[].id', type: ['number', 'string'], readBy: KICK_EMOTE_SECTIONS },
      // Absent on the channel's own set; processKickEmotes names it `channel_set`.
      { path: 'sets[].name', type: 'string', optional: true, nullable: true, readBy: `${KICK_API} processKickEmotes` },
      { path: 'sets[].user', type: 'object', optional: true, nullable: true, readBy: EMOTE_PICKER },
      { path: 'sets[].user.profile_pic', type: 'string', nullable: true, image: { max: 1 }, readBy: EMOTE_PICKER },
      { path: 'sets[].emotes', type: 'array', readBy: KICK_EMOTE_SECTIONS },
      { path: 'sets[].emotes[]', type: 'object', readBy: KICK_EMOTE_SECTIONS },
      {
        // The app builds the image URL from the id (Cosmetics/emoteAssets.js kickUrl).
        path: 'sets[].emotes[].id',
        type: 'number',
        image: { max: 1, url: (id) => `https://files.kick.com/emotes/${id}/fullsize` },
        readBy: 'src/renderer/src/components/Cosmetics/emoteAssets.js',
      },
      { path: 'sets[].emotes[].name', type: 'string', readBy: EMOTE_PICKER },
      { path: 'sets[].emotes[].subscribers_only', type: 'boolean', optional: true, readBy: EMOTE_PICKER },
    ],
  },
};

const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

const typeMatches = (value, type) => {
  const actual = typeOf(value);
  if (actual === 'number') return type === 'number' && Number.isFinite(value);
  return actual === type;
};

const describeType = (field) => {
  const types = Array.isArray(field.type) ? field.type.join('|') : field.type;
  return field.nullable ? `${types}|null` : types;
};

// Walk `path` through `payload`. Yields `{ path, value, state }` per concrete location, `state` being `present`,
// `missing` (key absent) or `blocked` (an ancestor is not an object/array, which that ancestor reports itself).
function* locate(payload, segments, prefix = '') {
  if (segments.length === 0) {
    yield { path: prefix, value: payload, state: 'present' };
    return;
  }
  const [segment, ...rest] = segments;
  const each = segment.endsWith('[]');
  const key = each ? segment.slice(0, -2) : segment;
  const here = prefix ? `${prefix}.${key}` : key;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    yield { path: here, value: undefined, state: 'blocked' };
    return;
  }
  if (!(key in payload)) {
    yield { path: here, value: undefined, state: rest.length === 0 && !each ? 'missing' : 'blocked' };
    return;
  }
  const value = payload[key];
  if (!each) {
    yield* locate(value, rest, here);
    return;
  }
  if (!Array.isArray(value)) {
    yield { path: here, value: undefined, state: 'blocked' };
    return;
  }
  for (let i = 0; i < value.length; i++) yield* locate(value[i], rest, `${here}[${i}]`);
}

/**
 * Compare `payload` with `fields`.
 * @returns {{ problems: object[], images: object[] }} `problems` are `{ kind, path, field, expected, actual }`
 * (`kind`: `missing` | `type`); `images` are `{ field, path, url }` for every image the spec says to probe.
 * A payload that is not an object (`null`, an array) is one `(root)` problem and no field is walked.
 */
export function validateShape(payload, fields) {
  const problems = [];
  const images = [];
  if (typeOf(payload) !== 'object') {
    problems.push({ kind: 'type', path: '(root)', field: null, expected: 'object', actual: typeOf(payload) });
    return { problems, images };
  }
  const perField = new Map();
  for (const field of fields) {
    for (const hit of locate(payload, field.path.split('.'))) {
      if (hit.state === 'blocked') continue;
      const where = hit.path;
      if (hit.state === 'missing') {
        if (!field.optional) problems.push({ kind: 'missing', path: where, field, expected: describeType(field), actual: 'absent' });
        continue;
      }
      const { value } = hit;
      if (value === null) {
        if (!field.nullable) problems.push({ kind: 'type', path: where, field, expected: describeType(field), actual: 'null' });
        continue;
      }
      const types = Array.isArray(field.type) ? field.type : [field.type];
      if (!types.some((type) => typeMatches(value, type))) {
        problems.push({ kind: 'type', path: where, field, expected: describeType(field), actual: typeOf(value) });
        continue;
      }
      if (!field.image) continue;
      const count = perField.get(field.path) ?? 0;
      if (count >= (field.image.max ?? 1)) continue;
      perField.set(field.path, count + 1);
      const url = field.image.url ? field.image.url(value) : value;
      images.push({ field, path: where, url });
    }
  }
  return { problems, images };
}

// Differences between the v1 and v2 channel payloads a person comparing them would trip over: renamed keys
// (`followers_count` / `followersCount`) and changed types (`verified` boolean / object). Informational.
export function compareChannelShapes(v1, v2) {
  const normalize = (key) => key.toLowerCase().replaceAll('_', '');
  const index = (payload) => new Map(Object.keys(payload).map((key) => [normalize(key), key]));
  const first = index(v1);
  const notes = [];
  for (const [id, key2] of index(v2)) {
    const key1 = first.get(id);
    if (key1 === undefined) continue;
    const type1 = typeOf(v1[key1]);
    const type2 = typeOf(v2[key2]);
    if (key1 !== key2) notes.push(`v1 \`${key1}\` is v2 \`${key2}\``);
    if (type1 !== type2 && type1 !== 'null' && type2 !== 'null') notes.push(`\`${key2}\` is ${type1} in v1 and ${type2} in v2`);
  }
  return notes;
}

const requestInit = (method, accept, signal) => ({
  method,
  headers: { Accept: accept, 'User-Agent': USER_AGENT },
  credentials: 'omit',
  redirect: 'follow',
  cache: 'no-store',
  signal,
});

// Strip the query: CDN URLs can carry signatures that do not belong in a report.
const displayUrl = (url) => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    // An unparseable value (a relative signed URL, say) may still carry a signature: never echo it.
    return '<invalid url>';
  }
};

/**
 * Probe one image URL: HEAD, then GET when HEAD does not succeed (some CDNs refuse HEAD). It loads when the
 * final status is 2xx and the content type is `image/*`. Never throws.
 */
export async function probeImage(url, { fetch, timeoutMs = 10_000, pace }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { url, ok: false, problem: 'not a URL' };
  }
  if (parsed.protocol !== 'https:') return { url, ok: false, problem: `not https (${parsed.protocol})` };
  let last;
  for (const method of ['HEAD', 'GET']) {
    try {
      await pace?.();
      const response = await fetch(url, requestInit(method, 'image/*', AbortSignal.timeout(timeoutMs)));
      response.body?.cancel?.().catch(() => {});
      const contentType = response.headers.get('content-type') ?? '';
      const ok = response.status >= 200 && response.status < 300 && /^image\//i.test(contentType);
      last = { url, ok, status: response.status, contentType: contentType.split(';')[0] || 'none', via: method };
      if (ok) return last;
    } catch (error) {
      last = { url, ok: false, via: method, problem: error?.name === 'TimeoutError' ? 'timed out' : `request failed (${error?.cause?.code ?? error?.message ?? error})` };
    }
  }
  return {
    ...last,
    problem: last.problem ?? (last.status >= 200 && last.status < 300 ? `content-type ${last.contentType}, not an image` : `HTTP ${last.status} ${last.contentType}`),
  };
}

async function fetchJson(url, { fetch, timeoutMs, pace }) {
  try {
    await pace?.();
    const response = await fetch(url, requestInit('GET', 'application/json', AbortSignal.timeout(timeoutMs)));
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0];
    if (response.status !== 200) {
      response.body?.cancel?.().catch(() => {});
      return { status: response.status, contentType, problem: `HTTP ${response.status}` };
    }
    if (!/json/i.test(contentType)) {
      response.body?.cancel?.().catch(() => {});
      return { status: response.status, contentType, problem: `content-type ${contentType || 'none'}, expected JSON` };
    }
    try {
      return { status: response.status, contentType, body: await response.json() };
    } catch {
      return { status: response.status, contentType, problem: 'body is not valid JSON' };
    }
  } catch (error) {
    return { problem: error?.name === 'TimeoutError' ? 'timed out' : `request failed (${error?.cause?.code ?? error?.message ?? error})` };
  }
}

/**
 * Request each channel's v2 payload, v1 payload and emote sets, check the shape against `spec`, and probe every
 * image the spec names. Sequential, with `delayMs` between requests. Never throws for a bad response.
 * @returns {Promise<object>} `{ channels, summary }`; `summary.failed` is true when the run should exit non-zero.
 */
export async function runContractCheck({
  channels = DEFAULT_CHANNELS,
  origin = KICK_ORIGIN,
  fetch = globalThis.fetch,
  spec = SPEC,
  timeoutMs = 10_000,
  delayMs = 300,
  requireLive = false,
  allowMitigated = false,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  // Every HTTP request, including the GET that follows a refused HEAD, waits `delayMs` after the previous one.
  let requests = 0;
  const pace = async () => {
    if (requests++ > 0 && delayMs > 0) await sleep(delayMs);
  };
  const io = { fetch, timeoutMs, pace };
  const imageCache = new Map();
  const probe = async (url) => {
    if (!imageCache.has(url)) imageCache.set(url, await probeImage(url, io));
    return imageCache.get(url);
  };

  const results = [];
  for (const slug of channels) {
    const channel = { slug, endpoints: [], findings: [], notes: [], warnings: [], live: false };
    const bodies = {};
    const imageResults = new Map();

    for (const id of ['channelV2', 'channelV1', 'emotes']) {
      const endpoint = spec[id];
      // The app asks v1 for `channel.slug || channelName`: the canonical slug from v2 when it has one.
      const canonical = id === 'channelV1' && bodies.channelV2?.slug ? String(bodies.channelV2.slug) : slug;
      const url = `${origin}${endpoint.path(encodeURIComponent(canonical))}`;
      const response = await fetchJson(url, io);
      const entry = { id, label: endpoint.label, url: displayUrl(url), status: response.status, contentType: response.contentType };
      channel.endpoints.push(entry);
      if (response.problem) {
        channel.findings.push({ level: 'fail', endpoint: id, label: endpoint.label, path: '(response)', expected: 'HTTP 200 JSON', actual: response.problem });
        continue;
      }
      bodies[id] = response.body;
      const payload = endpoint.wrap ? { [endpoint.wrap]: response.body } : response.body;
      const { problems, images } = validateShape(payload, endpoint.fields);
      for (const problem of problems) {
        channel.findings.push({ level: 'fail', endpoint: id, label: endpoint.label, path: problem.path, expected: problem.expected, actual: problem.actual });
      }
      for (const image of images) {
        const result = await probe(image.url);
        imageResults.set(`${id}:${image.field.path}`, result);
        if (result.ok) continue;
        channel.findings.push({
          level: 'fail',
          endpoint: id,
          label: endpoint.label,
          path: image.path,
          expected: 'image loads (2xx image/*)',
          actual: result.problem,
          url: displayUrl(image.url),
          mitigation: image.field.mitigation,
        });
      }
    }

    // Live as the app decides it (setInitialChatroomInfo: `livestream?.is_live`).
    channel.live = Boolean(bodies.channelV2?.livestream?.is_live);
    const hasThumbnail = (body) => typeof body?.livestream?.thumbnail?.url === 'string';
    if (channel.live && !hasThumbnail(bodies.channelV2) && !hasThumbnail(bodies.channelV1)) {
      channel.warnings.push(`${slug} is live but neither v2 nor v1 carries a thumbnail URL: the streamer card falls back to the banner`);
    }
    // A failing image is mitigated when the app's stated replacement loaded for this channel.
    for (const finding of channel.findings) {
      if (!finding.mitigation) continue;
      const replacement = imageResults.get(`${finding.mitigation.endpoint}:${finding.mitigation.path}`);
      if (replacement?.ok) {
        finding.mitigated = true;
        finding.note = `app replaces it with the loadable ${spec[finding.mitigation.endpoint].label} \`${finding.mitigation.path}\` (${finding.mitigation.by})`;
      } else {
        finding.note = `replacement ${spec[finding.mitigation.endpoint].label} \`${finding.mitigation.path}\` is not available either`;
      }
    }
    if (bodies.channelV1 && bodies.channelV2 && typeOf(bodies.channelV1) === 'object' && typeOf(bodies.channelV2) === 'object') {
      channel.notes.push(...compareChannelShapes(bodies.channelV1, bodies.channelV2));
    }
    results.push(channel);
  }

  const findings = results.flatMap((channel) => channel.findings);
  const live = results.filter((channel) => channel.live).length;
  const unmitigated = findings.filter((finding) => !finding.mitigated).length;
  const mitigated = findings.length - unmitigated;
  const warnings = results.flatMap((channel) => channel.warnings);
  if (live === 0) warnings.unshift('no sampled channel was live: livestream fields and the live thumbnail were not exercised');
  const failed = unmitigated > 0 || (mitigated > 0 && !allowMitigated) || (requireLive && live === 0);
  return { channels: results, summary: { failures: findings.length, unmitigated, mitigated, live, warnings, requireLive, failed } };
}

const indent = (text) => `  ${text}`;

/** Render a report as the diff the script prints: `-` is what the app reads, `+` is what Kick returned. */
export function formatReport(report) {
  const lines = [];
  for (const channel of report.channels) {
    lines.push(`${channel.slug}${channel.live ? ' (live)' : ''}`);
    for (const endpoint of channel.endpoints) {
      lines.push(indent(`${endpoint.label.padEnd(10)} ${endpoint.url}  HTTP ${endpoint.status ?? '-'} ${endpoint.contentType ?? ''}`.trimEnd()));
    }
    for (const finding of channel.findings) {
      lines.push(indent(`${finding.mitigated ? 'MITIGATED' : 'FAIL'} ${finding.label} ${finding.path}`));
      lines.push(indent(`  - ${finding.expected}`));
      lines.push(indent(`  + ${finding.actual}${finding.url ? `  ${finding.url}` : ''}`));
      if (finding.note) lines.push(indent(`  = ${finding.note}`));
    }
    for (const note of channel.notes) lines.push(indent(`note: ${note}`));
    if (channel.findings.length === 0) lines.push(indent('ok'));
  }
  const { summary } = report;
  for (const warning of summary.warnings) lines.push(`${summary.requireLive ? 'FAIL' : 'warning'}: ${warning}`);
  lines.push(
    `${summary.failed ? 'FAILED' : 'PASSED'}: ${summary.unmitigated} failing, ${summary.mitigated} mitigated, ${summary.live}/${report.channels.length} channels live`,
  );
  return lines.join('\n');
}
