const { app, BrowserWindow, ipcMain, shell } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Updater } = require("./updater");

const CLAUDE_BIN = path.join(os.homedir(), ".local/bin/claude");
// The packaged app's own folder is read-only, so profile, data and the Claude run live in userData.
const WORK_DIR = app.getPath("userData");
const CONFIG_FILE = path.join(WORK_DIR, "config.json");
const DATA_DIR = path.join(WORK_DIR, "data");
const PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, "refresh-prompt.txt"), "utf8");
const ONCALL_BOT_ID = "U09R03RRE4B";
const ANTON_BOT_ID = "U0BSVJZPREV";
const INTERVAL_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 8 * 60 * 1000;
const LOOKUP_MODEL = "haiku";
const LOOKBACK_DAYS = 14;
const DAY_MS = 864e5;

const TOOLS = {
  SEARCH: "mcp__claude_ai_Slack__slack_search_public_and_private",
  THREAD: "mcp__claude_ai_Slack__slack_read_thread",
  PROFILE: "mcp__claude_ai_Slack__slack_read_user_profile",
};
const REFRESH_TOOLS = [TOOLS.SEARCH, TOOLS.THREAD, "Read", "Edit", "Write", "Bash(date:*)"];
const STATE = { IDLE: "idle", RUNNING: "running", OK: "ok", ERROR: "error" };
const SLACK_UNAVAILABLE = "SLACK_UNAVAILABLE";
const SLACK_FAILED_TEXT = "Checking Slack failed. Please make sure your Claude account has the Slack connector connected.";
const SLACK_FAILURE_RULE = `If the Slack tool is not available or the call fails, print exactly ${SLACK_UNAVAILABLE} and nothing else.`;

let win = null;
let running = false;
let timer = null;
let config = readJson(CONFIG_FILE);
let lastStatus = { state: STATE.IDLE, text: "Waiting for the first check" };
// Moves made while a check runs; the check rewrites the data file, so they are applied again after it.
const movesDuringCheck = new Map();
const STATUS_LABEL = { open: "Open", inprogress: "In progress", done: "Done" };
const updater = new Updater((version) => win?.webContents.send("update-ready", version));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

function dataFileFor(cfg) {
  const team = cfg.team.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return path.join(DATA_DIR, `${cfg.userId}-${team}.json`);
}

// Runs Claude Code headless and resolves with its exit code and output.
function runClaude(prompt, tools, model) {
  // A nested Claude Code run refuses to start when these are inherited from a parent session.
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.ELECTRON_RUN_AS_NODE;

  const args = ["-p", prompt, "--allowedTools", tools.join(","), "--permission-mode", "acceptEdits"];
  if (model) args.push("--model", model);

  return new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, args, { cwd: WORK_DIR, env });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const kill = setTimeout(() => child.kill("SIGTERM"), RUN_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(kill);
      resolve({ code: -1, output: `Could not start claude: ${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(kill);
      resolve({ code, output: output.trim() });
    });
  });
}

const slackFailed = ({ code, output }) => code !== 0 || output.includes(SLACK_UNAVAILABLE);

// Lookups for the Profile page: any Slack failure becomes the connector message.
async function slackLookup(prompt, tool, open, close) {
  const result = await runClaude(`${prompt} ${SLACK_FAILURE_RULE}`, [tool], LOOKUP_MODEL);
  const start = result.output.indexOf(open);
  const end = result.output.lastIndexOf(close);
  if (slackFailed(result) || start === -1 || end <= start) {
    console.log(`[oncall] lookup failed: ${result.output.slice(0, 300)}`);
    throw new Error(SLACK_FAILED_TEXT);
  }
  return JSON.parse(result.output.slice(start, end + 1));
}

function setStatus(status) {
  lastStatus = { ...status, at: new Date().toISOString() };
  console.log(`[oncall] ${status.state}: ${status.text}`);
  win?.webContents.send("status", lastStatus);
}

function refreshPrompt(cfg) {
  // Slack's after: is exclusive and day-based, so search from the day before the last good check.
  const after = cfg.lastCheckOn ? isoDay(Date.parse(cfg.lastCheckOn) - DAY_MS) : cfg.since;
  return PROMPT_TEMPLATE
    .replaceAll("{{USER_ID}}", cfg.userId)
    .replaceAll("{{USER_NAME}}", cfg.userName)
    .replaceAll("{{TEAM}}", cfg.team)
    .replaceAll("{{SINCE}}", cfg.since)
    .replaceAll("{{AFTER}}", after)
    .replaceAll("{{BOT_ID}}", ONCALL_BOT_ID)
    .replaceAll("{{ANTON_ID}}", ANTON_BOT_ID)
    .replaceAll("{{DATA_FILE}}", path.relative(WORK_DIR, dataFileFor(cfg)));
}

function applyMove(cfg, id, status, movedAt) {
  const file = dataFileFor(cfg);
  const data = readJson(file);
  const issue = data?.issues.find((i) => i.id === id);
  if (!issue) return;
  Object.assign(issue, { status, manual: true, movedAt, reason: `Moved by you to ${STATUS_LABEL[status]}.` });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function writeConfig(next) {
  config = next;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

async function refresh() {
  if (running || !config) return;
  running = true;
  const checkedFor = config;
  setStatus({ state: STATE.RUNNING, text: "Checking Slack…" });
  const result = await runClaude(refreshPrompt(checkedFor), REFRESH_TOOLS);
  const lastLine = result.output.split("\n").pop() || "";
  const failed = slackFailed(result);
  for (const [id, move] of movesDuringCheck) applyMove(checkedFor, id, move.status, move.movedAt);
  movesDuringCheck.clear();
  running = false;
  if (failed) console.log(`[oncall] check output: ${result.output.slice(0, 300)}`);
  if (!failed && config === checkedFor) writeConfig({ ...config, lastCheckOn: isoDay(Date.now()) });
  setStatus(failed
    ? { state: STATE.ERROR, text: SLACK_FAILED_TEXT }
    : { state: STATE.OK, text: lastLine || "No change" });
  win?.reload();
}

function startChecks() {
  clearInterval(timer);
  timer = setInterval(refresh, INTERVAL_MS);
  refresh();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    title: "Callboard",
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  win.loadFile("index.html");
  // Cards open Slack threads with slack:// links; hand them to macOS so the Slack app opens.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
  win.on("closed", () => (win = null));
}

ipcMain.handle("refresh-now", () => refresh());
ipcMain.handle("get-update", () => updater.readyVersion());
ipcMain.handle("install-update", () => updater.installNow());
ipcMain.handle("get-status", () => lastStatus);
ipcMain.handle("get-config", () => config);
ipcMain.handle("get-data", () => (config && readJson(dataFileFor(config))) || { updatedAt: "never", issues: [] });

ipcMain.handle("move-issue", (_event, { id, status }) => {
  if (!config || !STATUS_LABEL[status]) return;
  const movedAt = new Date().toISOString();
  applyMove(config, id, status, movedAt);
  if (running) movesDuringCheck.set(id, { status, movedAt });
});

ipcMain.handle("lookup-user", async (_event, userId) => {
  if (!/^U[A-Z0-9]{6,}$/.test(userId)) throw new Error("A Slack ID starts with U, for example U0B4FC7RS86.");
  const prompt = `Call ${TOOLS.PROFILE} with user_id "${userId}" and response_format "concise". `
    + `Print only one JSON object {"id","name","title"} for that user, nothing else.`;
  return slackLookup(prompt, TOOLS.PROFILE, "{", "}");
});

ipcMain.handle("lookup-teams", async () => {
  const prompt = `Call ${TOOLS.SEARCH} with keywords ["on-call"], filters "from:<@${ONCALL_BOT_ID}> after:${isoDay(Date.now() - 30 * DAY_MS)}", `
    + `include_bots true, include_context false, response_format "concise", limit 20, sort "timestamp". Read up to 3 pages with the cursor. `
    + `The messages look like ":bell: <Team> on-call: <@U…|Name>". Collect the distinct team names, trimmed. `
    + `Print only a JSON array of the team names sorted A-Z, nothing else.`;
  return slackLookup(prompt, TOOLS.SEARCH, "[", "]");
});

ipcMain.handle("save-profile", (_event, { userId, userName, team }) => {
  const sameProfile = config && config.userId === userId && config.team === team;
  writeConfig(sameProfile
    ? { ...config, userName }
    : { userId, userName, team, since: isoDay(Date.now() - LOOKBACK_DAYS * DAY_MS) });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const dataFile = dataFileFor(config);
  if (!fs.existsSync(dataFile)) fs.writeFileSync(dataFile, JSON.stringify({ updatedAt: "never", issues: [] }, null, 2));
  if (!sameProfile) startChecks();
  return config;
});

app.whenReady().then(() => {
  createWindow();
  if (config) startChecks();
  updater.start();
  app.on("activate", () => {
    if (!win) createWindow();
  });
});

// Keep checking Slack in the background when the window is closed (macOS dock behaviour).
app.on("window-all-closed", () => {});
