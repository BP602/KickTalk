// Resource attributes for main-process telemetry. Packaged builds only carry the compiled MAIN_VITE_* values, so the
// build workflow's OTEL_RESOURCE_ATTRIBUTES never reaches runtime; defaults here keep main spans aligned with the
// renderer's (service.namespace) and with the installed app (service.version, app.session.id).

// Key of one OTEL_RESOURCE_ATTRIBUTES entry as the SDK reads it: split on the first '=', trimmed, percent-decoded.
// Returns null for entries the SDK ignores (no '=' or an empty/undecodable key).
function entryKey(entry) {
  const index = entry.indexOf('=');
  if (index <= 0) return null;
  const key = entry.slice(0, index).trim();
  if (!key) return null;
  try {
    return decodeURIComponent(key);
  } catch {
    return null;
  }
}

function composeResourceAttributes({ existing, serviceName, version, sessionId }) {
  const entries = (existing || '').split(',').map((value) => value.trim()).filter(Boolean)
    .filter((entry) => {
      const key = entryKey(entry);
      return key !== 'service.version' && key !== 'app.session.id';
    });
  const has = (name) => entries.some((entry) => entryKey(entry) === name);
  entries.push(`service.version=${version}`, `app.session.id=${sessionId}`);
  if (!has('service.name')) entries.push(`service.name=${serviceName || 'kicktalk'}`);
  if (!has('service.namespace')) entries.push('service.namespace=kicktalk');
  return entries.join(',');
}

module.exports = { composeResourceAttributes };
