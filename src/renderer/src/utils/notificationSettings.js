// Mirrors the main-owned `notifications` setting for alert handling: one read at startup and one
// `store:updated` subscription instead of a read per chat row. Object writes merge keys over the
// last known object (matching SettingsProvider); deletes clear the value and re-read the store.
// Live writes that race a full read are replayed over that snapshot so unchanged keys are kept.
// A failed read stays off and is retried once on the next demand or write, with concurrent demands
// sharing that read. `ready()` waits for cold start or a pending reset; `current()` is the latest value.
export function createNotificationSettingsMirror(store, onChange) {
  if (typeof store?.get !== "function") {
    return { current: () => undefined, phrases: () => null, ready: async () => {}, stop: () => {} };
  }
  let value;
  let known = false;
  let overrides = [];
  let activeLoad = 0;
  let waiting = null;
  const settled = Promise.resolve();

  const beginWait = () => {
    if (!waiting) {
      let resolve;
      const promise = new Promise((done) => {
        resolve = done;
      });
      waiting = { promise, resolve };
    }
    return waiting.promise;
  };
  const finishWait = () => {
    const pending = waiting;
    waiting = null;
    pending?.resolve();
  };
  const publish = (next) => {
    value = next;
    onChange?.(value);
  };
  const mergeOverrides = (base) => {
    if (!overrides.length) return base;
    let merged = base && typeof base === "object" ? base : {};
    for (const patch of overrides) merged = { ...merged, ...patch };
    return merged;
  };

  // Alert phrases are matched case-insensitively; lowercase string items once per snapshot/array.
  let normalizedPhrases = null;
  let normalizedPhrasesSource = null;
  const phrases = () => {
    const source = Array.isArray(value?.phrases) ? value.phrases : null;
    if (normalizedPhrasesSource !== source) {
      const normalized = source
        ?.filter((phrase) => typeof phrase === "string")
        .map((phrase) => phrase.toLowerCase());
      normalizedPhrasesSource = source;
      normalizedPhrases = normalized?.length ? normalized : null;
    }
    return normalizedPhrases;
  };

  const load = () => {
    const token = ++activeLoad;
    const wait = beginWait();
    void (async () => {
      try {
        const next = await store.get("notifications");
        if (token !== activeLoad) return;
        const merged = mergeOverrides(next);
        overrides = [];
        known = true;
        activeLoad = 0;
        publish(merged);
        finishWait();
      } catch (error) {
        console.error("[Notifications]: Failed to read alert settings:", error);
        if (token !== activeLoad) return;
        activeLoad = 0;
        // Keep `known` false and any raced writes; the next demand or write retries once, coalesced.
        finishWait();
      }
    })();
    return wait;
  };

  const reset = () => {
    known = false;
    overrides = [];
    publish(undefined);
    load();
  };

  const off = store.onUpdate?.((data) => {
    if (!data || !Object.hasOwn(data, "notifications")) return;
    const next = data.notifications;
    if (next && typeof next === "object") {
      if (known) {
        publish({ ...value, ...next });
      } else {
        overrides.push(next);
        if (!activeLoad) void load();
      }
    } else {
      reset();
    }
  });
  load();

  return {
    current: () => value,
    phrases,
    ready: () => {
      if (known) return settled;
      return activeLoad ? beginWait() : load();
    },
    stop: () => {
      activeLoad++;
      off?.();
      finishWait();
    },
  };
}
