import { useEffect, useState, useSyncExternalStore } from "react";

// The single visibility signal for emote animation: document.visibilityState, which Electron reports as hidden when
// the window is hidden or minimized. One document listener serves every subscriber. It is added when the first
// subscriber arrives and removed when the last one leaves, so emote occurrences never add listeners of their own.
export const createVisibilitySignal = (doc) => {
  const listeners = new Set();
  const notify = () => listeners.forEach((listener) => listener());

  return {
    subscribe(listener) {
      if (listeners.size === 0) doc.addEventListener("visibilitychange", notify);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) doc.removeEventListener("visibilitychange", notify);
      };
    },
    isVisible: () => doc.visibilityState !== "hidden",
  };
};

export const documentVisibility = createVisibilitySignal(globalThis.document);

export const useDocumentVisible = () => useSyncExternalStore(documentVisibility.subscribe, documentVisibility.isVisible, () => true);

// One observer serves all emote occurrences; offscreen emotes use stills, not JS animation loops.
const intersections = new Map();
let intersectionObserver = null;

// Pass `rendered` when the element comes and goes while its owner stays mounted, so the new element is observed.
export const useElementVisible = (elementRef, rendered = true) => {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const element = elementRef.current;
    if (!element || typeof IntersectionObserver === "undefined") return undefined;
    if (!intersectionObserver) {
      intersectionObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => intersections.get(entry.target)?.(entry.isIntersecting));
      });
    }
    intersections.set(element, setVisible);
    intersectionObserver.observe(element);
    return () => {
      intersectionObserver.unobserve(element);
      intersections.delete(element);
      if (intersections.size === 0) {
        intersectionObserver.disconnect();
        intersectionObserver = null;
      }
    };
  }, [elementRef, rendered]);
  return visible;
};
