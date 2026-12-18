const { app, net } = require("electron");
const { autoUpdater } = require("electron-updater");
const { spawn, execFile } = require("child_process");
const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");

const REPO_URL = "https://github.com/tarunxhttps/callboard";
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const run = promisify(execFile);

/**
 * Checks GitHub Releases every hour and downloads a newer Callboard on its own. Builds are not signed,
 * so electron-updater's Squirrel installer would reject them; instead Callboard unpacks the zip and
 * swaps its own bundle after it quits (same approach as Atlas).
 */
class Updater {
  constructor(onReady) {
    this.onReady = onReady;
    this.busy = false;
    this.ready = null;
    this.swapping = false;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.on("update-available", (info) => this.download(info));
    // Without a listener, an "error" event (for example offline) would crash the main process.
    autoUpdater.on("error", (err) => console.warn(`[update] check failed: ${err.message}`));
    // A downloaded update the user did not restart for is installed when Callboard quits.
    app.on("will-quit", () => this.ready && this.swap(false));
  }

  start() {
    if (!app.isPackaged) return;
    this.check();
    setInterval(() => this.check(), CHECK_INTERVAL_MS);
  }

  readyVersion() {
    return this.ready?.version ?? null;
  }

  installNow() {
    if (!this.ready) return;
    this.swap(true);
    app.quit();
  }

  async check() {
    if (this.busy || this.ready) return;
    try {
      await autoUpdater.checkForUpdates();
    } catch {
      // Already reported through the "error" listener.
    }
  }

  async download(info) {
    if (this.busy || this.ready) return;
    this.busy = true;
    try {
      const bundle = path.resolve(app.getPath("exe"), "../../..");
      if (bundle.includes("/AppTranslocation/")) throw new Error("Move Callboard to Applications and open it from there to get updates.");
      fs.accessSync(path.dirname(bundle), fs.constants.W_OK);

      const file = info.files.find((f) => f.url.endsWith("-mac.zip") && f.url.includes("-arm64-") === (process.arch === "arm64"));
      if (!file) throw new Error(`Callboard ${info.version} has no build for this Mac (${process.arch}).`);

      const response = await net.fetch(`${REPO_URL}/releases/download/v${info.version}/${file.url}`);
      if (!response.ok) throw new Error(`Download of ${info.version} failed (HTTP ${response.status}).`);
      const zip = Buffer.from(await response.arrayBuffer());
      if (createHash("sha512").update(zip).digest("base64") !== file.sha512) throw new Error(`The ${info.version} download is corrupt.`);

      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "callboard-update-"));
      const zipPath = path.join(workDir, file.url);
      fs.writeFileSync(zipPath, zip);
      await run("ditto", ["-x", "-k", zipPath, workDir]);
      const newBundle = path.join(workDir, "Callboard.app");
      if (!fs.existsSync(newBundle)) throw new Error(`The ${info.version} download has no Callboard.app inside.`);

      this.ready = { version: info.version, bundle, newBundle };
      console.log(`[update] ${info.version} downloaded`);
      this.onReady(info.version);
    } catch (err) {
      console.warn(`[update] ${err.message}`);
    } finally {
      this.busy = false;
    }
  }

  // Paths go in as positional arguments so they are never parsed as shell code.
  swap(relaunch) {
    if (this.swapping) return;
    this.swapping = true;
    const script = [
      'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done',
      'mv "$2" "$2.old" || exit 1',
      'if mv "$3" "$2"; then rm -rf "$2.old"; else mv "$2.old" "$2"; fi',
      '[ "$4" = "1" ] && open "$2"',
    ].join("\n");
    spawn("/bin/sh", ["-c", script, "callboard-update", String(process.pid), this.ready.bundle, this.ready.newBundle, relaunch ? "1" : "0"], {
      detached: true,
      stdio: "ignore",
    }).unref();
  }
}

module.exports = { Updater };
