import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const { composeResourceAttributes } =
  createRequire(import.meta.url)('../src/main/services/telemetryResource.cjs');

const parse = (value) => Object.fromEntries(value.split(',').map((entry) => entry.split('=')));

describe('main telemetry resource attributes', () => {
  it('labels a packaged release as production with the app version and renderer-matching namespace', () => {
    // A packaged build has only the compiled environment/service name: no OTEL_RESOURCE_ATTRIBUTES from the workflow.
    const attributes = parse(composeResourceAttributes({
      existing: 'service.name=kicktalk,deployment.environment=production',
      serviceName: 'kicktalk', version: '2.1.0', sessionId: 'session-1',
    }));
    expect(attributes).toEqual({
      'service.name': 'kicktalk',
      'deployment.environment': 'production',
      'service.version': '2.1.0',
      'app.session.id': 'session-1',
      'service.namespace': 'kicktalk',
    });
  });

  it('replaces a build-time version or session ID but keeps explicit namespace and name overrides', () => {
    const attributes = parse(composeResourceAttributes({
      existing: 'service.version=v0.0.0,app.session.id=old,service.namespace=custom,service.name=other',
      serviceName: 'kicktalk', version: '2.1.0', sessionId: 'session-2',
    }));
    expect(attributes).toMatchObject({
      'service.version': '2.1.0', 'app.session.id': 'session-2', 'service.namespace': 'custom', 'service.name': 'other',
    });
  });

  it.each([
    ['whitespace around the key', ' service.namespace = custom '],
    ['a percent-encoded key', 'service%2Enamespace=custom'],
    ['a percent-encoded value', 'service.namespace=cus%74om'],
  ])('keeps an explicit namespace override written with %s', (_, entry) => {
    const result = composeResourceAttributes({ existing: entry, version: '2.1.0', sessionId: 's' });
    expect(result.split(',').filter((value) => /service(\.|%2E)namespace/i.test(value.split('=')[0].trim()))).toHaveLength(1);
    expect(result).not.toContain('service.namespace=kicktalk');
  });

  it('replaces a build-time version or session ID written with spaces or encoding', () => {
    const result = composeResourceAttributes({
      existing: ' service.version = v0.0.0 ,app%2Esession%2Eid=old', version: '2.1.0', sessionId: 's',
    });
    expect(result).not.toMatch(/v0\.0\.0|old/);
    expect(parse(result)).toMatchObject({ 'service.version': '2.1.0', 'app.session.id': 's' });
  });

  it('falls back to the default service name when nothing is configured', () => {
    expect(parse(composeResourceAttributes({ version: '2.1.0', sessionId: 's' }))['service.name']).toBe('kicktalk');
  });
});
