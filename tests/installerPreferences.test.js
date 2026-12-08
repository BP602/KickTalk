import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Conf from "conf";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyInstallerPreferences } from "../src/main/utils/installerPreferences.js";

// electron-store extends Conf, so this exercises the same dot-path persistence the app uses.
describe("applyInstallerPreferences", () => {
  let dir;
  let store;
  let file;
  const writeChoices = (choices) => writeFileSync(file, typeof choices === "string" ? choices : JSON.stringify(choices));

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kt-installer-prefs-"));
    store = new Conf({ cwd: path.join(dir, "profile"), projectName: "kick-talk-test" });
    file = path.join(dir, "install-preferences.json");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("leaves settings untouched when the installer wrote no choices", () => {
    store.set("general.autoUpdate", false);

    expect(applyInstallerPreferences(store, file)).toBe(false);
    expect(store.store).toEqual({ general: { autoUpdate: false } });
  });

  it("applies the installer choices once and keeps later Settings changes", () => {
    store.set("general.showTabImages", true);
    writeChoices({ id: "{A}", autoUpdate: false, telemetry: true });

    expect(applyInstallerPreferences(store, file)).toBe(true);
    expect(store.get("general")).toEqual({ showTabImages: true, autoUpdate: false });
    expect(store.get("telemetry.enabled")).toBe(true);

    store.set("telemetry.enabled", false);
    expect(applyInstallerPreferences(store, file)).toBe(false);
    expect(store.get("telemetry.enabled")).toBe(false);
  });

  it("applies the choices of a later interactive install", () => {
    writeChoices({ id: "{A}", autoUpdate: true, telemetry: true });
    applyInstallerPreferences(store, file);
    writeChoices({ id: "{B}", autoUpdate: true, telemetry: false });

    expect(applyInstallerPreferences(store, file)).toBe(true);
    expect(store.get("telemetry.enabled")).toBe(false);
  });

  it("ignores malformed files and values that are not booleans", () => {
    writeChoices("{not json");
    expect(applyInstallerPreferences(store, file)).toBe(false);

    writeChoices({ autoUpdate: false, telemetry: true });
    expect(applyInstallerPreferences(store, file)).toBe(false);

    writeChoices({ id: "{C}", autoUpdate: "false", telemetry: 1 });
    expect(applyInstallerPreferences(store, file)).toBe(true);
    expect(store.store).toEqual({ installerPreferencesId: "{C}" });
  });
});
