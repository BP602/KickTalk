import { afterEach, describe, expect, it, vi } from "vitest";
import { applyAutoUpdateSetting } from "../src/main/utils/update.js";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock("electron-updater", () => ({ autoUpdater: {} }));
vi.mock("electron-log", () => ({ default: { info: vi.fn(), error: vi.fn() } }));
vi.mock("../utils/config.js", () => ({ default: { get: vi.fn(), set: vi.fn() } }));

describe("applyAutoUpdateSetting", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps downloads and install-on-quit off even when enabled while the packaged smoke is in check-only mode", () => {
    vi.stubEnv("KT_SMOKE_UPDATE_CHECK_ONLY", "1");
    const updater = { autoDownload: true, autoInstallOnAppQuit: true };

    applyAutoUpdateSetting(updater, true, null);

    expect(updater).toEqual({ autoDownload: false, autoInstallOnAppQuit: false });
  });

  it("stops downloads and install-on-quit and cancels the in-flight download when disabled", () => {
    const updater = { autoDownload: true, autoInstallOnAppQuit: true };
    const cancellationToken = { cancel: vi.fn() };

    applyAutoUpdateSetting(updater, false, cancellationToken);

    expect(updater).toEqual({ autoDownload: false, autoInstallOnAppQuit: false });
    expect(cancellationToken.cancel).toHaveBeenCalledTimes(1);
  });

  it("restores downloads and install-on-quit without cancelling when enabled", () => {
    const updater = { autoDownload: false, autoInstallOnAppQuit: false };
    const cancellationToken = { cancel: vi.fn() };

    applyAutoUpdateSetting(updater, true, cancellationToken);

    expect(updater).toEqual({ autoDownload: true, autoInstallOnAppQuit: true });
    expect(cancellationToken.cancel).not.toHaveBeenCalled();
  });

  it("disables cleanly when no update check has produced a cancellation token yet", () => {
    const updater = { autoDownload: true, autoInstallOnAppQuit: true };

    expect(() => applyAutoUpdateSetting(updater, false, null)).not.toThrow();
    expect(updater).toEqual({ autoDownload: false, autoInstallOnAppQuit: false });
  });
});
