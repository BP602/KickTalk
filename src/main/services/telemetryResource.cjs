// Resource attributes for main-process telemetry. Packaged builds only carry the compiled MAIN_VITE_* values, so the
// build workflow's OTEL_RESOURCE_ATTRIBUTES never reaches runtime; defaults here keep main spans aligned with the
// renderer's (service.namespace) and with the installed app (service.version, app.session.id).
function composeResourceAttributes({ existing, serviceName, version, sessionId }) {
  const attributes = (existing || '')
    .split(',').map((value) => value.trim()).filter(Boolean)
    .filter((value) => !value.startsWith('service.version=') && !value.startsWith('app.session.id='));
  attributes.push(`service.version=${version}`, `app.session.id=${sessionId}`);
  if (!attributes.some((value) => value.startsWith('service.name='))) {
    attributes.push(`service.name=${serviceName || 'kicktalk'}`);
  }
  if (!attributes.some((value) => value.startsWith('service.namespace='))) {
    attributes.push('service.namespace=kicktalk');
  }
  return attributes.join(',');
}

module.exports = { composeResourceAttributes };
