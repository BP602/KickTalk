import { readFileSync } from "fs";

// The Windows installer writes the update and telemetry choices from its privacy page next to the executable
// (build/installer.nsh). Each interactive install has a new id, so the choices are applied once; later changes
// in Settings are kept until the installer runs interactively again. Returns whether choices were applied.
export const applyInstallerPreferences = (store, file) => {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }

  let choices;
  try {
    choices = JSON.parse(text);
  } catch {
    console.warn("[Installer preferences]: Ignoring unreadable", file);
    return false;
  }
  if (typeof choices?.id !== "string" || choices.id === store.get("installerPreferencesId")) return false;

  if (typeof choices.autoUpdate === "boolean") store.set("general.autoUpdate", choices.autoUpdate);
  if (typeof choices.telemetry === "boolean") store.set("telemetry.enabled", choices.telemetry);
  store.set("installerPreferencesId", choices.id);
  return true;
};
