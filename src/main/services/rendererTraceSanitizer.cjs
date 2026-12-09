'use strict';

const { pathToFileURL } = require('node:url');

// Renderer spans reach main as OTLP JSON. Status descriptions and exception events carry untrusted text: stack
// frames name the install folder under the user's home (on Windows, the account name) and error messages can
// quote request URLs with account IDs. Home folders become "~" and web URLs keep only their origin.
const WEB_URL = /\b(?:https?|wss?):\/\/[^\s'"()<>]+/g;

function createTextSanitizer(home) {
  const homes = home
    ? [...new Set([home, home.replace(/\\/g, '/'), pathToFileURL(home).pathname])].sort((a, b) => b.length - a.length)
    : [];
  return (text) => {
    let out = text.replace(WEB_URL, (url) => {
      try { return new URL(url).origin; } catch { return '[url]'; }
    });
    for (const prefix of homes) out = out.split(prefix).join('~');
    return out;
  };
}

// Rewrites the export in place and returns it.
function sanitizeRendererExport(exportJson, home) {
  const clean = createTextSanitizer(home);
  for (const resourceSpans of exportJson.resourceSpans) {
    for (const scopeSpans of resourceSpans?.scopeSpans ?? []) {
      for (const span of scopeSpans?.spans ?? []) {
        if (typeof span?.status?.message === 'string') span.status.message = clean(span.status.message);
        for (const event of span?.events ?? []) {
          if (event?.name !== 'exception') continue;
          for (const attribute of event.attributes ?? []) {
            if (typeof attribute?.value?.stringValue === 'string') attribute.value.stringValue = clean(attribute.value.stringValue);
          }
        }
      }
    }
  }
  return exportJson;
}

module.exports = { sanitizeRendererExport };
