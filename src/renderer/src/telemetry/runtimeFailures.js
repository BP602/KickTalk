// Vite hot updates under `npm run dev` leave stale module bindings and hook state behind, which throw ReferenceErrors
// and TypeErrors a packaged build never sees. Failures carry the hot-update count and the time since the last update
// so those artifacts can be told apart. Builds have no `import.meta.hot`, so nothing is added there.
// Consent is enforced in main; this only shapes the fixed categories sent over the runtime-event IPC.
export function createRuntimeFailureReporter({
  hot,
  now = () => performance.now(),
  report = (...args) => window.app?.telemetry?.recordRuntimeFailure?.(...args),
} = {}) {
  let updates = 0;
  let lastUpdateAt = 0;
  hot?.on('vite:beforeUpdate', () => {
    updates += 1;
    lastUpdateAt = now();
  });
  return (source, error) => {
    const hmr = updates ? { updates, msSinceUpdate: Math.round(now() - lastUpdateAt) } : undefined;
    try {
      report(source, error?.name, hmr)?.catch?.(() => {});
    } catch {
      // A diagnostic failure must not change renderer behavior.
    }
  };
}

export const recordRuntimeFailure = createRuntimeFailureReporter({ hot: import.meta.hot });
