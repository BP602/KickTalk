import { describe, expect, it } from "vitest";
import { MAX_ZOOM_FACTOR, MIN_ZOOM_FACTOR, getZoomShortcutAction, normalizeZoomFactor, stepZoomFactor } from "../src/main/zoom.js";

describe("normalizeZoomFactor", () => {
  it("clamps to the 80%..150% range", () => {
    expect(normalizeZoomFactor(0.1)).toBe(MIN_ZOOM_FACTOR);
    expect(normalizeZoomFactor(-3)).toBe(MIN_ZOOM_FACTOR);
    expect(normalizeZoomFactor(9)).toBe(MAX_ZOOM_FACTOR);
    expect(normalizeZoomFactor(1.5000001)).toBe(1.5);
  });

  it("rounds to one decimal", () => {
    expect(normalizeZoomFactor(1.1000000000000001)).toBe(1.1);
    expect(normalizeZoomFactor(0.9999999999999999)).toBe(1);
    expect(normalizeZoomFactor(1.26)).toBe(1.3);
  });

  it("rejects values that are not finite numbers", () => {
    for (const bad of [NaN, Infinity, -Infinity, "1.2", null, undefined, {}, []]) {
      expect(normalizeZoomFactor(bad)).toBeNull();
    }
  });
});

describe("getZoomShortcutAction", () => {
  it.each([
    [{ key: "+", control: true }, "in"],
    [{ key: "=", meta: true }, "in"],
    [{ key: "-", control: true }, "out"],
    [{ key: "0", meta: true }, "reset"],
    [{ key: "-", alt: true }, null],
    [{ key: "+", shift: true }, null],
    [{ key: "1", control: true }, null],
  ])("maps %j to %s", (input, action) => {
    expect(getZoomShortcutAction(input)).toBe(action);
  });
});

describe("stepZoomFactor", () => {
  it("lands exactly on 1 and 1.5 when stepping up from 0.8", () => {
    let zoom = 0.8;
    const seen = [];
    for (let i = 0; i < 7; i++) {
      zoom = stepZoomFactor(zoom, "in");
      seen.push(zoom);
    }
    expect(seen).toEqual([0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5]);
  });

  it("lands exactly on 1 when stepping down from 1.5 and stops at 0.8", () => {
    let zoom = 1.5;
    for (let i = 0; i < 5; i++) zoom = stepZoomFactor(zoom, "out");
    expect(zoom).toBe(1);
    for (let i = 0; i < 10; i++) zoom = stepZoomFactor(zoom, "out");
    expect(zoom).toBe(0.8);
  });

  it("stays at the limits instead of overshooting", () => {
    expect(stepZoomFactor(1.5, "in")).toBe(1.5);
    expect(stepZoomFactor(0.8, "out")).toBe(0.8);
  });

  it("steps from the nearest valid level when the current factor carries float error", () => {
    expect(stepZoomFactor(0.9000000000000001, "in")).toBe(1);
    expect(stepZoomFactor(1.0999999999999999, "out")).toBe(1);
  });

  it("falls back to 100% as the base when the current factor is unusable", () => {
    expect(stepZoomFactor(NaN, "in")).toBe(1.1);
    expect(stepZoomFactor(undefined, "out")).toBe(0.9);
  });
});
