const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const { autoUpdater } = require("electron-updater");
const { Client } = require("minecraft-launcher-core");
const path = require("path");
const axios = require("axios");
const fs = require("fs");
const fsp = require("fs/promises");
const zlib = require("zlib");
const { spawn } = require("child_process");
const { pipeline } = require("stream/promises");
const nbt = require("prismarine-nbt");

let win;
const launcher = new Client();

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    frame: false,
    backgroundColor: "#020617",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  win.on("closed", () => { win = null; });
}

app.whenReady().then(() => {
  createWindow();
  setupAutoUpdater();

  if (app.isPackaged) {
    autoUpdater.checkForUpdatesAndNotify();
  }
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

ipcMain.on("minimize", () => { if (win) win.minimize(); });
ipcMain.on("maximize", () => { if (!win) return; win.isMaximized() ? win.unmaximize() : win.maximize(); });
ipcMain.on("close", () => { if (win) win.close(); });

function getGameDir() { return path.join(app.getPath("appData"), ".life-launcher"); }
function getModsDir() { return path.join(getGameDir(), "mods"); }
function getServersFilePath() { return path.join(getGameDir(), "servers.dat"); }
function getJavaRootDir() { return path.join(getGameDir(), "java"); }
function parseMcVersion(version) {
  const clean = String(version || "").split("-")[0];
  const parts = clean.split(".").map((x) => Number.parseInt(x, 10));
  return { major: parts[0] || 1, minor: parts[1] || 0, patch: parts[2] || 0, clean };
}
function getRequiredJavaMajor(mcVersion) {
  const v = parseMcVersion(mcVersion);
  if (v.major === 1 && v.minor <= 16) return 8;
  if (v.major === 1 && v.minor === 20 && v.patch >= 5) return 21;
  if (v.major === 1 && v.minor >= 21) return 21;
  return 17;
}
function getJavaHome(javaMajor) { return path.join(getJavaRootDir(), `java${javaMajor}`); }
function getJavaBin(javaMajor) {
  const exe = process.platform === "win32" ? "javaw.exe" : "java";
  return path.join(getJavaHome(javaMajor), "bin", exe);
}
function getInstallerJavaBin(javaMajor) {
  const exe = process.platform === "win32" ? "java.exe" : "java";
  return path.join(getJavaHome(javaMajor), "bin", exe);
}
function isJavaInstalled(javaMajor) { return fs.existsSync(getJavaBin(javaMajor)) || fs.existsSync(getInstallerJavaBin(javaMajor)); }
function getAdoptiumJavaUrls(javaMajor) {
  const os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
  const arch = process.arch === "arm64" ? "aarch64" : "x64";
  return [
    `https://api.adoptium.net/v3/binary/latest/${javaMajor}/ga/${os}/${arch}/jre/hotspot/normal/eclipse`,
    `https://api.adoptium.net/v3/binary/latest/${javaMajor}/ga/${os}/${arch}/jdk/hotspot/normal/eclipse`
  ];
}
function findJavaCandidate(dir) {
  const exe1 = process.platform === "win32" ? "javaw.exe" : "java";
  const exe2 = process.platform === "win32" ? "java.exe" : "java";
  if (fs.existsSync(path.join(dir, "bin", exe1)) || fs.existsSync(path.join(dir, "bin", exe2))) return dir;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    if (fs.existsSync(path.join(cur, "bin", exe1)) || fs.existsSync(path.join(cur, "bin", exe2))) return cur;
    for (const e of entries) if (e.isDirectory()) stack.push(path.join(cur, e.name));
  }
  return null;
}
async function extractZip(zipPath, outDir) {
  ensureDir(path.dirname(outDir));
  if (process.platform === "win32") {
    const safeZip = String(zipPath).replace(/'/g, "''");
    const safeOut = String(outDir).replace(/'/g, "''");
    await runProcess("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `if (Test-Path '${safeOut}') { Remove-Item '${safeOut}' -Recurse -Force }; New-Item -ItemType Directory -Path '${safeOut}' | Out-Null; Expand-Archive -LiteralPath '${safeZip}' -DestinationPath '${safeOut}' -Force`], path.dirname(zipPath));
  } else {
    await runProcess("sh", ["-c", `rm -rf "${outDir}" && mkdir -p "${outDir}" && unzip -q "${zipPath}" -d "${outDir}"`], path.dirname(zipPath));
  }
}
async function ensureJavaRuntime(javaMajor) {
  ensureLauncherStructure(getGameDir());
  ensureDir(getJavaRootDir());
  if (isJavaInstalled(javaMajor)) {
    const installed = fs.existsSync(getJavaBin(javaMajor)) ? getJavaBin(javaMajor) : getInstallerJavaBin(javaMajor);
    sendLog("info", `Java ${javaMajor} уже установлена: ${installed}`);
    return installed;
  }
  
  sendLaunchState("installing", { loader: `java${javaMajor}` });
  sendLaunchProgress(12);
  sendLog("info", `Java ${javaMajor} не найдена. Скачиваю встроенную Java Temurin...`);
  const workDir = path.join(getGameDir(), "installer-work", "java");
  ensureDir(workDir);
  const zipPath = path.join(workDir, `temurin-java${javaMajor}.zip`);
  await downloadFromMirrors(getAdoptiumJavaUrls(javaMajor), zipPath, `Java ${javaMajor}`);
  sendLog("info", `Распаковка Java ${javaMajor}...`);
  const extractDir = path.join(workDir, `extract-java${javaMajor}`);
  await extractZip(zipPath, extractDir);
  const candidate = findJavaCandidate(extractDir);
  if (!candidate) throw new Error(`Java ${javaMajor}: после распаковки не найден bin/java`);
  const target = getJavaHome(javaMajor);
  try { if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true }); } catch {}
  fs.cpSync(candidate, target, { recursive: true, force: true });
  try { fs.unlinkSync(zipPath); } catch {}
  try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
  const installed = fs.existsSync(getJavaBin(javaMajor)) ? getJavaBin(javaMajor) : getInstallerJavaBin(javaMajor);
  if (!fs.existsSync(installed)) throw new Error(`Java ${javaMajor}: установка завершилась, но java не найден`);
  sendLog("info", `Java ${javaMajor} установлена: ${installed}`);
  return installed;
}
async function ensureJavaForMinecraft(mcVersion) {
  const javaMajor = getRequiredJavaMajor(mcVersion);
  sendLog("info", `Для Minecraft ${mcVersion} требуется Java ${javaMajor}`);
  return ensureJavaRuntime(javaMajor);
}
async function ensureInstallerJavaForMinecraft(mcVersion) {
  const javaMajor = getRequiredJavaMajor(mcVersion);
  await ensureJavaRuntime(javaMajor);
  const installerJava = getInstallerJavaBin(javaMajor);
  return fs.existsSync(installerJava) ? installerJava : getJavaBin(javaMajor);
}
function getSettingsFilePath() { return path.join(getGameDir(), "settings.json"); }
function readSettingsFile() {
  ensureLauncherStructure(getGameDir());
  const filePath = getSettingsFilePath();
  const defaults = { version: 1, sync: { enabled: false, provider: "local-file", updatedAt: null }, values: {} };
  try {
    if (!fs.existsSync(filePath)) { fs.writeFileSync(filePath, JSON.stringify(defaults, null, 2)); return defaults; }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { ...defaults, ...parsed, values: { ...(parsed.values || {}) } };
  } catch {
    try { if (fs.existsSync(filePath)) fs.copyFileSync(filePath, `${filePath}.broken-${Date.now()}`); } catch {}
    return defaults;
  }
}

function getVersionManifestCachePath() { return path.join(getGameDir(), "version_manifest_cache.json"); }
function readVersionManifestCache() {
  try {
    const p = getVersionManifestCachePath();
    if (!fs.existsSync(p)) return null;
    const cached = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!cached || !cached.versions || !Array.isArray(cached.versions)) return null;
    return cached;
  } catch { return null; }
}
function writeVersionManifestCache(data) {
  ensureLauncherStructure(getGameDir());
  const payload = { ...data, cachedAt: new Date().toISOString() };
  fs.writeFileSync(getVersionManifestCachePath(), JSON.stringify(payload, null, 2));
  return payload;
}
async function fetchVersionManifest(forceRefresh = false) {
  const cached = readVersionManifestCache();
  const maxAgeMs = 12 * 60 * 60 * 1000;
  const cachedAt = cached?.cachedAt ? Date.parse(cached.cachedAt) : 0;
  if (!forceRefresh && cached && cachedAt && Date.now() - cachedAt < maxAgeMs) return { ...cached, fromCache: true };
  try {
    const res = await requestWithRetry("https://launchermeta.mojang.com/mc/game/version_manifest.json", { headers: { "User-Agent": "LifeLauncher/1.0", "Cache-Control": forceRefresh ? "no-cache" : "max-age=43200" } }, 2, 700);
    return { ...writeVersionManifestCache(res.data), fromCache: false };
  } catch (err) {
    if (cached) return { ...cached, fromCache: true, cacheFallback: true };
    throw err;
  }
}

function writeSettingsFile(values = {}) {
  ensureLauncherStructure(getGameDir());
  const current = readSettingsFile();
  const payload = { ...current, version: 1, sync: { ...(current.sync || {}), updatedAt: new Date().toISOString() }, values: { ...(current.values || {}), ...(values || {}) } };
  fs.writeFileSync(getSettingsFilePath(), JSON.stringify(payload, null, 2));
  return payload;
}
function ensureDir(dirPath) { if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true }); }
function ensureLauncherStructure(gameDir) {
  ensureDir(gameDir);
  ensureDir(path.join(gameDir, "versions"));
  ensureDir(path.join(gameDir, "libraries"));
  ensureDir(path.join(gameDir, "assets"));
  ensureDir(path.join(gameDir, "natives"));
  ensureDir(path.join(gameDir, "mods"));
  ensureDir(path.join(gameDir, "backgrounds"));
}
function ensureMinecraftProfile(gameDir) {
  ensureLauncherStructure(gameDir);
  const launcherProfilesPath = path.join(gameDir, "launcher_profiles.json");
  if (!fs.existsSync(launcherProfilesPath)) fs.writeFileSync(launcherProfilesPath, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2));
}

function getAccessFilePath() { return path.join(getGameDir(), "profile_access.json"); }
function getLauncherPlayerId() {
  ensureLauncherStructure(getGameDir());
  const filePath = getAccessFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (saved && saved.playerId) return String(saved.playerId);
    }
  } catch {}
  const crypto = require("crypto");
  const playerId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(filePath, JSON.stringify({ playerId, createdAt: new Date().toISOString() }, null, 2));
  return playerId;
}
function getPlayerAccess() {
  const playerId = getLauncherPlayerId();
  const roleConfigPath = path.join(__dirname, "role-config.json");
  let config = { admins: [], moderators: [] };
  try { if (fs.existsSync(roleConfigPath)) config = JSON.parse(fs.readFileSync(roleConfigPath, "utf8")); } catch {}
  const admins = Array.isArray(config.admins) ? config.admins : [];
  const moderators = Array.isArray(config.moderators) ? config.moderators : [];
  const role = admins.includes(playerId) ? "admin" : moderators.includes(playerId) ? "moderator" : "player";
  return { playerId, role, isAdmin: role === "admin", isModerator: role === "moderator" };
}


function getLinksConfigPath() { return path.join(__dirname, "links-config.json"); }
function ensureLinksConfig() {
  const linksConfigPath = getLinksConfigPath();
  if (!fs.existsSync(linksConfigPath)) {
    fs.writeFileSync(linksConfigPath, JSON.stringify({ links: [
      { id: "site", title: "Официальный сайт", url: "https://example.com", icon: "🌐" },
      { id: "discord", title: "Discord сервер", url: "https://discord.gg/your-server", icon: "💬" },
      { id: "vk", title: "Группа ВКонтакте", url: "https://vk.com/your-group", icon: "◌" },
      { id: "support", title: "Поддержка", url: "https://example.com/support", icon: "🛟" }
    ] }, null, 2));
  }
  return linksConfigPath;
}
function getUsefulLinks() {
  const linksConfigPath = ensureLinksConfig();
  try {
    const config = JSON.parse(fs.readFileSync(linksConfigPath, "utf8"));
    return Array.isArray(config.links) ? config.links.filter((link) => link && link.title && link.url).map((link) => ({
      id: String(link.id || link.title), title: String(link.title), url: String(link.url), icon: String(link.icon || "↗")
    })) : [];
  } catch { return []; }
}
function isSafeExternalUrl(url) {
  try { const parsed = new URL(String(url)); return parsed.protocol === "https:" || parsed.protocol === "http:"; }
  catch { return false; }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function sendLog(type, text) { if (win && !win.isDestroyed()) win.webContents.send("log", { type, text: String(text) }); }
function setupAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("checking-for-update", () => sendLog("info", "Проверка обновлений лаунчера..."));
  autoUpdater.on("update-available", () => sendLog("info", "Найдено обновление. Скачиваю..."));
  autoUpdater.on("update-not-available", () => sendLog("info", "Обновлений нет."));
  autoUpdater.on("download-progress", (p) => sendLog("progress", `Обновление лаунчера: ${Math.round(p.percent)}%`));
  autoUpdater.on("update-downloaded", () => {
    sendLog("info", "Обновление скачано. Перезапуск...");
    
    setTimeout(() => {
      autoUpdater.quitAndInstall();
    }, 2000);
  });
  autoUpdater.on("error", (e) => sendLog("error", `Ошибка автообновления: ${e.message || e}`));
}
function sendLaunchState(state, extra = {}) { if (win && !win.isDestroyed()) win.webContents.send("launch-state", { state, ...extra }); }
function sendLaunchProgress(value) { if (win && !win.isDestroyed()) win.webContents.send("launch-progress", { value: Math.max(0, Math.min(100, Number(value) || 0)) }); }

function parseServerAddress(address) {
  const clean = String(address || "").trim();
  if (!clean) return null;
  const parts = clean.split(":");
  const host = parts[0]?.trim();
  const port = Number(parts[1] || 25565);
  if (!host) return null;
  return { host, port: Number.isFinite(port) ? port : 25565, address: port && port !== 25565 ? `${host}:${port}` : host };
}

function createOfflineUuid(username) {
  const crypto = require("crypto");
  const hash = crypto.createHash("md5").update(`OfflinePlayer:${username}`, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return [hex.substring(0, 8), hex.substring(8, 12), hex.substring(12, 16), hex.substring(16, 20), hex.substring(20, 32)].join("");
}

function createOfflineAuthorization(username) {
  const cleanName = String(username || "Player").replace(/[^A-Za-z0-9_]/g, "").slice(0, 16) || "Player";
  const uuid = createOfflineUuid(cleanName);
  return { access_token: "0", client_token: uuid, uuid, name: cleanName, user_properties: "{}", meta: { type: "legacy", demo: false } };
}

async function readServersDat() {
  const serversPath = getServersFilePath();
  if (!fs.existsSync(serversPath)) return [];
  try {
    const buffer = await fsp.readFile(serversPath);
    const parsed = await nbt.parse(buffer);
    const value = nbt.simplify(parsed.parsed || parsed);
    return Array.isArray(value.servers) ? value.servers : [];
  } catch {
    return [];
  }
}

async function writeServersDat(servers) {
  const serversPath = getServersFilePath();
  ensureLauncherStructure(getGameDir());
  const safeServers = Array.isArray(servers) ? servers : [];
  const serverValues = safeServers.map((server) => ({
    name: { type: "string", value: String(server.name || "Minecraft Server") },
    ip: { type: "string", value: String(server.ip || "") },
    hideAddress: { type: "byte", value: Number(server.hideAddress || 0) },
    acceptTextures: { type: "byte", value: Number(server.acceptTextures || 0) }
  }));
  const data = { type: "compound", name: "", value: { servers: { type: "list", value: { type: "compound", value: serverValues } } } };
  const rawBuffer = await nbt.writeUncompressed(data);
  const gzipBuffer = zlib.gzipSync(rawBuffer);
  await fsp.writeFile(serversPath, gzipBuffer);
}

async function requestWithRetry(url, options = {}, retries = 3, delayMs = 1200) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try { return await axios.get(url, { timeout: 30000, ...options }); }
    catch (err) {
      lastError = err;
      sendLog("debug", `Ошибка запроса (${attempt}/${retries}): ${url} | code=${err?.code || "UNKNOWN"} | status=${err?.response?.status || "NO_STATUS"}`);
      if (attempt < retries) await sleep(delayMs);
    }
  }
  throw lastError;
}

async function validateDownloadedFile(destination, minBytes = 1024) {
  const stat = await fsp.stat(destination);
  if (!stat.size || stat.size < minBytes) throw new Error(`Скачанный файл слишком маленький: ${stat.size} bytes`);
  return true;
}

async function trySystemDownload(url, destination) {
  ensureDir(path.dirname(destination));
  const tmp = `${destination}.part`;
  try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  if (process.platform === "win32") {
    const safeUrl = String(url).replace(/'/g, "''");
    const safeTmp = String(tmp).replace(/'/g, "''");
    await runProcess("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '${safeUrl}' -OutFile '${safeTmp}' -UseBasicParsing`], path.dirname(destination));
  } else {
    await runProcess("curl", ["-L", "--fail", "--retry", "3", "--retry-delay", "2", "-A", "LifeLauncher/1.0", "-o", tmp, url], path.dirname(destination));
  }
  await validateDownloadedFile(tmp);
  try { if (fs.existsSync(destination)) fs.unlinkSync(destination); } catch {}
  fs.renameSync(tmp, destination);
}

async function downloadFileWithRetry(url, destination, retries = 5, delayMs = 2200) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      ensureDir(path.dirname(destination));
      const tmp = `${destination}.part`;
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      const response = await axios({ method: "get", url, responseType: "stream", timeout: 120000, maxRedirects: 8, maxBodyLength: Infinity, maxContentLength: Infinity, headers: { "User-Agent": "LifeLauncher/1.0 (+Electron)", "Accept": "application/java-archive,application/octet-stream,*/*", "Connection": "close" }, validateStatus: (status) => status >= 200 && status < 300 });
      await pipeline(response.data, fs.createWriteStream(tmp));
      await validateDownloadedFile(tmp);
      try { if (fs.existsSync(destination)) fs.unlinkSync(destination); } catch {}
      fs.renameSync(tmp, destination);
      return;
    } catch (err) {
      lastError = err;
      try { if (fs.existsSync(`${destination}.part`)) fs.unlinkSync(`${destination}.part`); } catch {}
      sendLog("debug", `Ошибка скачивания (${attempt}/${retries}): ${url} | code=${err?.code || "UNKNOWN"} | status=${err?.response?.status || "NO_STATUS"}`);
      if (attempt < retries) await sleep(delayMs * attempt);
    }
  }
  sendLog("info", "Обычная загрузка не прошла, пробую системный загрузчик Windows/curl...");
  try { await trySystemDownload(url, destination); return; }
  catch (systemErr) { sendLog("debug", `Системный загрузчик тоже не смог скачать файл: ${systemErr?.message || systemErr}`); }
  throw lastError;
}

async function downloadFromMirrors(urls, destination, label = "файл") {
  let lastError;
  for (const url of urls) {
    try { if (fs.existsSync(destination)) { await validateDownloadedFile(destination); sendLog("info", `${label} уже есть локально: ${path.basename(destination)}`); return url; } }
    catch { try { fs.unlinkSync(destination); } catch {} }
    try { sendLog("info", `Скачивание ${label}: ${url}`); await downloadFileWithRetry(url, destination); return url; }
    catch (err) { lastError = err; sendLog("error", `${label}: не удалось скачать с источника: ${url}`); }
  }
  throw lastError || new Error(`${label}: все источники недоступны`);
}

async function fetchText(url) { const response = await requestWithRetry(url, { responseType: "text" }); return String(response.data || ""); }

function runProcess(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd, windowsHide: true });
    let stdoutText = ""; let stderrText = "";
    proc.stdout.on("data", (data) => { const text = data.toString(); stdoutText += text; sendLog("info", text.trim()); });
    proc.stderr.on("data", (data) => { const text = data.toString(); stderrText += text; sendLog("error", text.trim()); });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => code === 0 ? resolve({ stdoutText, stderrText }) : reject(new Error(`Процесс завершился с кодом ${code}\n${stderrText || stdoutText}`)));
  });
}
function copyForgeLibraries(tempMcDir, launcherDir) {
  const srcLibraries = path.join(tempMcDir, "libraries");
  const dstLibraries = path.join(launcherDir, "libraries");
  if (!fs.existsSync(srcLibraries)) return;
  ensureDir(dstLibraries);
  fs.cpSync(srcLibraries, dstLibraries, { recursive: true, force: true });
}
function findInstalledForgeVersion(versionsDir, mcVersion) {
  if (!fs.existsSync(versionsDir)) return null;
  return fs.readdirSync(versionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).find((name) => {
    const lower = name.toLowerCase();
    return name.includes(mcVersion) && lower.includes("forge") && fs.existsSync(path.join(versionsDir, name, `${name}.json`));
  }) || null;
}
function getDefaultMinecraftDir() {
  return path.join(app.getPath("appData"), ".minecraft");
}

function readVersionJsonSafe(versionsDir, profileId) {
  try {
    const jsonPath = path.join(versionsDir, profileId, `${profileId}.json`);
    if (!fs.existsSync(jsonPath)) return null;
    return JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  } catch {
    return null;
  }
}

function copyOptiFineInstallToLauncher(sourceMcDir, launcherDir, profileId) {
  const srcVersionDir = path.join(sourceMcDir, "versions", profileId);
  const dstVersionDir = path.join(launcherDir, "versions", profileId);
  if (!fs.existsSync(srcVersionDir)) throw new Error(`OptiFine: папка профиля не найдена: ${srcVersionDir}`);
  ensureLauncherStructure(launcherDir);
  fs.cpSync(srcVersionDir, dstVersionDir, { recursive: true, force: true });
  copyForgeLibraries(sourceMcDir, launcherDir);
  return dstVersionDir;
}

ipcMain.handle("get-game-dir", async () => { const gameDir = getGameDir(); ensureLauncherStructure(gameDir); return gameDir; });
ipcMain.handle("get-settings", async () => readSettingsFile());
ipcMain.handle("save-settings", async (_, values) => writeSettingsFile(values));
ipcMain.handle("get-loader-cache", async () => readLoaderCache());
ipcMain.handle("get-version-manifest", async (_, forceRefresh) => fetchVersionManifest(!!forceRefresh));
ipcMain.handle("check-launcher-updates", async () => { if (!app.isPackaged) return { skipped: true, reason: "dev" }; await autoUpdater.checkForUpdatesAndNotify(); return { ok: true }; });
ipcMain.handle("get-player-access", async () => getPlayerAccess());
ipcMain.handle("get-useful-links", async () => getUsefulLinks());
ipcMain.handle("open-external-link", async (_, url) => { if (!isSafeExternalUrl(url)) throw new Error("Недопустимая ссылка"); await shell.openExternal(String(url)); return true; });
ipcMain.handle("open-role-config", async () => {
  const roleConfigPath = path.join(__dirname, "role-config.json");
  if (!fs.existsSync(roleConfigPath)) fs.writeFileSync(roleConfigPath, JSON.stringify({ admins: [], moderators: [] }, null, 2));
  await shell.openPath(roleConfigPath);
  return roleConfigPath;
});

ipcMain.handle("open-game-dir", async () => { const gameDir = getGameDir(); ensureLauncherStructure(gameDir); await shell.openPath(gameDir); return gameDir; });
ipcMain.handle("open-mods-dir", async () => { const modsDir = getModsDir(); ensureDir(modsDir); await shell.openPath(modsDir); return modsDir; });
ipcMain.handle("choose-background", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, { title: "Выбери фон", properties: ["openFile"], filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp", "gif"] }] });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
ipcMain.handle("choose-avatar", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, { title: "Выбери аватар профиля", properties: ["openFile"], filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp", "gif"] }] });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
ipcMain.handle("list-installed-versions", async () => {
  const gameDir = getGameDir(); const versionsDir = path.join(gameDir, "versions"); ensureLauncherStructure(gameDir);
  if (!fs.existsSync(versionsDir)) return [];
  return fs.readdirSync(versionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).filter((name) => fs.existsSync(path.join(versionsDir, name, `${name}.json`))).sort();
});
ipcMain.handle("choose-mod-jar", async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, { title: "Выбери мод .jar", properties: ["openFile", "multiSelections"], filters: [{ name: "Minecraft mods", extensions: ["jar"] }] });
  if (result.canceled || !result.filePaths.length) return [];
  const modsDir = getModsDir(); ensureDir(modsDir); const copied = [];
  for (const filePath of result.filePaths) { const fileName = path.basename(filePath); await fsp.copyFile(filePath, path.join(modsDir, fileName)); copied.push(fileName); }
  return copied;
});
ipcMain.handle("list-mods", async () => {
  const modsDir = getModsDir(); ensureDir(modsDir);
  return fs.readdirSync(modsDir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".jar")).map((d) => ({ name: d.name, path: path.join(modsDir, d.name) })).sort((a, b) => a.name.localeCompare(b.name));
});
ipcMain.handle("delete-mod", async (_, modName) => {
  const safeName = path.basename(String(modName || ""));
  if (!safeName || !safeName.toLowerCase().endsWith(".jar")) return false;
  const modPath = path.join(getModsDir(), safeName);
  if (fs.existsSync(modPath)) { await fsp.unlink(modPath); return true; }
  return false;
});
ipcMain.handle("list-offline-servers", async () => (await readServersDat()).map((s) => ({ name: s.name || "Minecraft Server", ip: s.ip || "" })));
ipcMain.handle("add-offline-server", async (_, server) => {
  const parsed = parseServerAddress(server?.ip); if (!parsed) throw new Error("Укажи IP сервера");
  const name = String(server?.name || parsed.host).trim() || parsed.host; const servers = await readServersDat();
  if (!servers.some((s) => String(s.ip).toLowerCase() === parsed.address.toLowerCase())) servers.push({ name, ip: parsed.address });
  await writeServersDat(servers);
  return servers.map((s) => ({ name: s.name || "Minecraft Server", ip: s.ip || "" }));
});
ipcMain.handle("delete-offline-server", async (_, ip) => {
  const target = String(ip || "").toLowerCase();
  const filtered = (await readServersDat()).filter((s) => String(s.ip || "").toLowerCase() !== target);
  await writeServersDat(filtered);
  const servers = await readServersDat();
  return servers.map((s) => ({ name: s.name || "Minecraft Server", ip: s.ip || "" }));
});

function getLoaderCachePath() { return path.join(getGameDir(), "loader-cache.json"); }
function readLoaderCache() { try { return fs.existsSync(getLoaderCachePath()) ? JSON.parse(fs.readFileSync(getLoaderCachePath(), "utf8")) : {}; } catch { return {}; } }
function writeLoaderCache(cache) { ensureLauncherStructure(getGameDir()); fs.writeFileSync(getLoaderCachePath(), JSON.stringify(cache || {}, null, 2)); }
function cacheLoaderProfile(loader, mcVersion, profileId, meta = {}) { const cache = readLoaderCache(); cache[`${loader}:${mcVersion}`] = { loader, mcVersion, profileId, installedAt: new Date().toISOString(), ...meta }; writeLoaderCache(cache); }
function findCachedProfile(loader, mcVersion, gameDir) { const row = readLoaderCache()[`${loader}:${mcVersion}`]; if (row?.profileId && fs.existsSync(path.join(gameDir, "versions", row.profileId, `${row.profileId}.json`))) return row.profileId; return null; }
async function runInstallerWithFallback(label, installerPath, cwd, javaPath = "java") { const variants = [["--installClient"], ["--install-client"]]; let lastError; for (const args of variants) { try { sendLog("info", `${label}: ${path.basename(javaPath)} -jar ${path.basename(installerPath)} ${args.join(" ")}`); return await runProcess(javaPath, ["-jar", installerPath, ...args], cwd); } catch(e) { lastError=e; sendLog("error", `${label}: вариант ${args.join(" ")} не сработал: ${e.message}`); } } if (String(lastError?.message || "").toLowerCase().includes("enoent")) throw new Error("Java не найдена или повреждена. Лаунчер попробует скачать встроенную Java при следующем запуске."); throw lastError || new Error(`${label}: installer не запустился`); }
function assertVersionJson(gameDir, profileId, loaderName) { const jsonPath = path.join(gameDir, "versions", profileId, `${profileId}.json`); if (!fs.existsSync(jsonPath)) throw new Error(`${loaderName}: профиль ${profileId} не найден после установки`); try { JSON.parse(fs.readFileSync(jsonPath, "utf8")); } catch { throw new Error(`${loaderName}: повреждён json профиля ${profileId}`); } }
async function installFabric(version, gameDir) {
  ensureLauncherStructure(gameDir); sendLog("info", `Подготовка Fabric для ${version}...`); sendLaunchState("installing", { loader: "fabric" }); sendLaunchProgress(18);
  const cached = findCachedProfile("fabric", version, gameDir); if (cached) { sendLog("info", `Fabric уже установлен: ${cached}`); sendLaunchProgress(45); return { mcVersion: version, customVersion: cached, loader: "fabric" }; }
  const loaderRes = await requestWithRetry("https://meta.fabricmc.net/v2/versions/loader"); const loaderVersion = loaderRes.data?.[0]?.version;
  if (!loaderVersion) throw new Error("Не удалось получить версию Fabric Loader");
  const profileId = `fabric-loader-${loaderVersion}-${version}`; const dir = path.join(gameDir, "versions", profileId); const jsonPath = path.join(dir, `${profileId}.json`);
  if (fs.existsSync(jsonPath)) { cacheLoaderProfile("fabric", version, profileId, { loaderVersion }); sendLog("info", `Fabric уже установлен: ${profileId}`); sendLaunchProgress(45); return { mcVersion: version, customVersion: profileId, loader: "fabric" }; }
  let res; try { res = await requestWithRetry(`https://meta.fabricmc.net/v2/versions/loader/${version}/${loaderVersion}/profile/json`); } catch { throw new Error(`Fabric profile не найден для ${version}`); }
  ensureDir(dir); fs.writeFileSync(jsonPath, JSON.stringify(res.data, null, 2)); assertVersionJson(gameDir, profileId, "Fabric"); cacheLoaderProfile("fabric", version, profileId, { loaderVersion }); sendLog("info", `Fabric установлен: ${profileId}`); sendLaunchProgress(45);
  return { mcVersion: version, customVersion: profileId, loader: "fabric" };
}
async function installForge(version, launcherDir) {
  const installerJavaPath = await ensureInstallerJavaForMinecraft(version);
  const tempMcDir = path.join(getGameDir(), "installer-work", "forge"); ensureMinecraftProfile(tempMcDir); ensureLauncherStructure(launcherDir);
  sendLog("info", `Поиск Forge для Minecraft ${version}...`); sendLaunchState("installing", { loader: "forge" }); sendLaunchProgress(16);
  const meta = await requestWithRetry("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json");
  const promos = meta.data.promos || {}; const forgeVersion = promos[`${version}-recommended`] || promos[`${version}-latest`];
  if (!forgeVersion) throw new Error(`Forge не найден для версии ${version}`);
  const fullVersion = `${version}-${forgeVersion}`; const tempVersionsDir = path.join(tempMcDir, "versions"); const launcherVersionsDir = path.join(launcherDir, "versions");
  const cached = findCachedProfile("forge", version, launcherDir); if (cached) { sendLog("info", `Forge уже установлен: ${cached}`); sendLaunchProgress(45); return { mcVersion: version, customVersion: cached, loader: "forge" }; }
  const launcherAlreadyInstalled = findInstalledForgeVersion(launcherVersionsDir, version);
  if (launcherAlreadyInstalled) { cacheLoaderProfile("forge", version, launcherAlreadyInstalled, { forgeVersion }); sendLog("info", `Forge уже установлен: ${launcherAlreadyInstalled}`); sendLaunchProgress(45); return { mcVersion: version, customVersion: launcherAlreadyInstalled, loader: "forge" }; }
  const installerPath = path.join(tempMcDir, `forge-installer-${fullVersion}.jar`);
  await downloadFromMirrors([`https://maven.minecraftforge.net/net/minecraftforge/forge/${fullVersion}/forge-${fullVersion}-installer.jar`], installerPath, "Forge installer");
  sendLog("info", "Запуск Forge installer во временную .minecraft..."); sendLaunchProgress(34);
  await runInstallerWithFallback("Forge installer", installerPath, tempMcDir, installerJavaPath);
  const installedForgeDir = findInstalledForgeVersion(tempVersionsDir, version); if (!installedForgeDir) throw new Error(`Forge installer отработал, но версия не найдена в ${tempVersionsDir}`);
  fs.cpSync(path.join(tempVersionsDir, installedForgeDir), path.join(launcherVersionsDir, installedForgeDir), { recursive: true, force: true }); copyForgeLibraries(tempMcDir, launcherDir);
  assertVersionJson(launcherDir, installedForgeDir, "Forge"); cacheLoaderProfile("forge", version, installedForgeDir, { forgeVersion }); sendLog("info", `Forge скопирован в .life-launcher: ${installedForgeDir}`); sendLaunchProgress(50);
  return { mcVersion: version, customVersion: installedForgeDir, loader: "forge" };
}
function findInstalledOptiFineVersion(versionsDir, mcVersion) {
  if (!fs.existsSync(versionsDir)) return null;
  return fs.readdirSync(versionsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .find((name) => {
      const lower = name.toLowerCase();
      return name.includes(mcVersion) && lower.includes("optifine") && fs.existsSync(path.join(versionsDir, name, `${name}.json`));
    }) || null;
}

async function getOptiFineVersionInfo(mcVersion) {
  sendLog("info", `Поиск OptiFine для Minecraft ${mcVersion}...`);
  const mirrors = [
    "https://bmclapi2.bangbang93.com/optifine/versionList",
    "https://download.mcbbs.net/optifine/versionList"
  ];
  let list = [];
  let lastError;
  for (const url of mirrors) {
    try {
      const res = await requestWithRetry(url, { responseType: "json" }, 3, 1200);
      if (Array.isArray(res.data)) { list = res.data; break; }
    } catch (e) { lastError = e; sendLog("debug", `OptiFine API недоступен: ${url} | ${e?.code || e?.message || e}`); }
  }
  if (!list.length) throw lastError || new Error("Не удалось получить список OptiFine");
  const variants = list
    .filter((v) => String(v.mcversion) === String(mcVersion) && String(v.type || "").toUpperCase().includes("HD_U"))
    .sort((a, b) => String(b.patch || "").localeCompare(String(a.patch || ""), undefined, { numeric: true }));
  if (!variants.length) throw new Error(`OptiFine не найден для Minecraft ${mcVersion}`);
  return variants[0];
}

function getOptiFineFileName(info) {
  return `OptiFine_${info.mcversion}_${info.type}_${info.patch}.jar`.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function getOptiFineDownloadUrls(info) {
  const mc = encodeURIComponent(info.mcversion);
  const type = encodeURIComponent(info.type);
  const patch = encodeURIComponent(info.patch);
  return [
    `https://bmclapi2.bangbang93.com/optifine/${mc}/${type}/${patch}`,
    `https://download.mcbbs.net/optifine/${mc}/${type}/${patch}`
  ];
}

async function ensureOptiFineJar(mcVersion, targetDir) {
  ensureDir(targetDir);
  const existing = fs.readdirSync(targetDir).find((name) => {
    const lower = name.toLowerCase();
    return lower.includes("optifine") && lower.includes(String(mcVersion).toLowerCase()) && lower.endsWith(".jar");
  });
  if (existing) {
    const existingPath = path.join(targetDir, existing);
    try { await validateDownloadedFile(existingPath, 64 * 1024); sendLog("info", `OptiFine уже установлен: ${existing}`); return existingPath; }
    catch { try { fs.unlinkSync(existingPath); } catch {} }
  }
  const info = await getOptiFineVersionInfo(mcVersion);
  const fileName = getOptiFineFileName(info);
  const destination = path.join(targetDir, fileName);
  sendLog("info", `Найдена версия OptiFine: ${info.mcversion} ${info.type} ${info.patch}`);
  await downloadFromMirrors(getOptiFineDownloadUrls(info), destination, "OptiFine");
  await validateDownloadedFile(destination, 64 * 1024);
  sendLog("info", `OptiFine скачан: ${fileName}`);
  return destination;
}

async function installOptiFine(version, launcherDir) {
  const installerJavaPath = await ensureInstallerJavaForMinecraft(version);
  ensureLauncherStructure(launcherDir);
  sendLaunchState("installing", { loader: "optifine" });
  sendLaunchProgress(18);

  const cached = findCachedProfile("optifine", version, launcherDir);
  if (cached) {
    sendLog("info", `OptiFine уже установлен: ${cached}`);
    sendLaunchProgress(45);
    return { mcVersion: version, customVersion: cached, loader: "optifine" };
  }

  const launcherVersionsDir = path.join(launcherDir, "versions");
  const already = findInstalledOptiFineVersion(launcherVersionsDir, version);
  if (already) {
    cacheLoaderProfile("optifine", version, already);
    sendLog("info", `OptiFine уже установлен: ${already}`);
    sendLaunchProgress(45);
    return { mcVersion: version, customVersion: already, loader: "optifine" };
  }

  const tempMcDir = path.join(getGameDir(), "installer-work", "optifine-clean");
  const defaultMcDir = getDefaultMinecraftDir();
  const tempVersionsDir = path.join(tempMcDir, "versions");
  const defaultVersionsDir = path.join(defaultMcDir, "versions");

  try { fs.rmSync(tempMcDir, { recursive: true, force: true }); } catch {}
  ensureMinecraftProfile(tempMcDir);

  const installerPath = await ensureOptiFineJar(version, path.join(getGameDir(), "installer-work", "optifine-downloads"));
  sendLog("info", "Чистая установка OptiFine во временную папку...");
  sendLaunchProgress(34);
  await runInstallerWithFallback("OptiFine installer", installerPath, tempMcDir, installerJavaPath);

  let installedOptiFineDir = findInstalledOptiFineVersion(tempVersionsDir, version);
  let sourceMcDir = tempMcDir;

  if (!installedOptiFineDir) {
    installedOptiFineDir = findInstalledOptiFineVersion(defaultVersionsDir, version);
    sourceMcDir = defaultMcDir;
  }

  if (!installedOptiFineDir) {
    throw new Error(`OptiFine installer отработал, но профиль не найден ни в ${tempVersionsDir}, ни в ${defaultVersionsDir}`);
  }

  copyOptiFineInstallToLauncher(sourceMcDir, launcherDir, installedOptiFineDir);
  assertVersionJson(launcherDir, installedOptiFineDir, "OptiFine");
  cacheLoaderProfile("optifine", version, installedOptiFineDir, { cleanInstall: true, sourceMcDir });
  sendLog("info", `OptiFine установлен чистым профилем: ${installedOptiFineDir}`);
  sendLaunchProgress(50);
  return { mcVersion: version, customVersion: installedOptiFineDir, loader: "optifine" };
}

async function installForgeOptifine(version, gameDir) {
  const forgeConfig = await installForge(version, gameDir);
  const modsDir = path.join(gameDir, "mods");
  ensureDir(modsDir);
  try {
    const jarPath = await ensureOptiFineJar(version, modsDir);
    sendLog("info", `OptiFine установлен в mods: ${path.basename(jarPath)}`);
  } catch (e) {
    sendLog("error", `Не удалось автоустановить OptiFine: ${e.message || e}`);
    sendLog("info", "Можно положить OptiFine .jar в папку mods вручную и повторить запуск Forge + OptiFine.");
  }
  return forgeConfig;
}

ipcMain.on("launch", async (_, data) => {
  if (!data) return;
  try {
    launcher.removeAllListeners();
    const gameDir = getGameDir(); ensureLauncherStructure(gameDir);
    let launchConfig = { mcVersion: data.version, customVersion: null, forgeJar: null };
    const launchJavaPath = await ensureJavaForMinecraft(data.version);
    sendLaunchState("preparing"); sendLaunchProgress(8); sendLog("info", `Выбран режим: ${data.mode || "vanilla"}`); sendLog("info", `Версия Minecraft: ${data.version}`);
    if (data.mode === "fabric") launchConfig = await installFabric(data.version, gameDir);
    else if (data.mode === "forge") launchConfig = await installForge(data.version, gameDir);
    else if (data.mode === "forgeoptifine") launchConfig = await installForgeOptifine(data.version, gameDir);
    else if (data.mode === "optifine") launchConfig = await installOptiFine(data.version, gameDir);
    else sendLaunchProgress(28);

    const versionName = launchConfig.customVersion || launchConfig.mcVersion;
    const launchVersion = launchConfig.customVersion
      ? { number: launchConfig.mcVersion, type: "release", custom: launchConfig.customVersion }
      : { number: launchConfig.mcVersion, type: "release" };
    sendLog("info", `Запуск версии: ${versionName}`);
    if (launchConfig.customVersion) sendLog("info", `Используется customVersion: ${launchConfig.customVersion}`);
    sendLaunchState("launching", { version: versionName }); sendLaunchProgress(62);

    let minecraftProcessStartedAt = 0;
    let suspectedCrash = false;
    const crashHints = [];
    function rememberCrashHint(text) {
      const clean = String(text || "").trim();
      if (!clean) return;
      crashHints.push(clean.slice(0, 500));
      while (crashHints.length > 12) crashHints.shift();
    }
    launcher.on("debug", (e) => { const text = String(e); sendLog("debug", text); const lower = text.toLowerCase(); if (lower.includes("attempting to download")) sendLaunchProgress(72); if (lower.includes("set native path")) sendLaunchProgress(82); if (lower.includes("downloaded and extracted natives")) sendLaunchProgress(86); if (lower.includes("using java version")) sendLaunchProgress(90); if (lower.includes("exception") || lower.includes("error") || lower.includes("crash")) { suspectedCrash = true; rememberCrashHint(text); } });
    launcher.on("data", (e) => { const text = e.toString(); sendLog("info", text); const lower = text.toLowerCase(); if (lower.includes("remapping jar")) sendLaunchProgress(94); if (lower.includes("done") || lower.includes("complete")) sendLaunchProgress(96); if (lower.includes("exception") || lower.includes("error") || lower.includes("crash") || lower.includes("exited with")) { suspectedCrash = true; rememberCrashHint(text); } });
    launcher.on("progress", (e) => {
      if (typeof e === "number") { const p = Math.max(62, Math.round(e * 100)); sendLog("progress", `Прогресс: ${p}%`); sendLaunchProgress(p); return; }
      if (e && typeof e === "object") { const total = Number(e.total) || 0; const current = Number(e.current) || 0; const task = e.task || "download"; total > 0 ? (sendLog("progress", `${task}: ${Math.max(62, Math.round((current / total) * 100))}%`), sendLaunchProgress(Math.max(62, Math.round((current / total) * 100)))) : sendLog("progress", `${task}: ${current}`); }
    });
    launcher.on("download", (name) => sendLog("info", `Загрузка: ${name}`));
    launcher.on("arguments", () => { minecraftProcessStartedAt = Date.now(); sendLaunchProgress(100); sendLaunchState("started"); sendLog("info", "Команда запуска сформирована, процесс Minecraft стартует..."); });
    launcher.on("close", (code) => { const ranForMs = minecraftProcessStartedAt ? Date.now() - minecraftProcessStartedAt : 0; const isCrash = suspectedCrash || (minecraftProcessStartedAt && ranForMs < 15000 && typeof code === "number" && code !== 0); if (isCrash) { const hint = crashHints.length ? ` Последние строки: ${crashHints.slice(-3).join(" | ")}` : ""; sendLog("error", `Minecraft завершился с ошибкой или крашем.${hint}`); sendLaunchState("crashed", { message: "Minecraft завершился с ошибкой", hint }); } else { sendLog("info", "Игра закрыта"); sendLaunchState("closed"); } sendLaunchProgress(0); });

    const auth = createOfflineAuthorization(data.username || "Player"); sendLog("info", `Offline UUID: ${auth.uuid}`); sendLog("info", "Тип аккаунта: legacy/offline");
    const launchOptions = {
      authorization: auth,
      root: gameDir,
      version: launchVersion,
      javaPath: launchJavaPath,
      memory: { max: `${data.ram || 4096}M`, min: "1024M" },
      overrides: { userType: "legacy" },
      customArgs: ["-Dauthlibinjector.side=client", "-Dminecraft.api.auth.host=http://localhost:25565", "-Dminecraft.api.account.host=http://localhost:25565", "-Dminecraft.api.session.host=http://localhost:25565", "-Dminecraft.api.services.host=http://localhost:25565"]
    };
    if (data.jvmArgs && String(data.jvmArgs).trim()) launchOptions.customArgs.push(...String(data.jvmArgs).trim().split(/\s+/).filter(Boolean));
    if (data.serverIp) { const parsedServer = parseServerAddress(data.serverIp); if (parsedServer) { sendLog("info", `Выбран offline-mode сервер: ${parsedServer.address}`); sendLog("info", "Автодобавление серверов отключено. Добавь сервер вручную в Multiplayer при необходимости."); } }
    sendLog("info", "Offline-режим работает только на серверах с online-mode=false. Официальные сервера требуют лицензию.");
    await launcher.launch(launchOptions);
  } catch (e) {
    console.error("Launch error:", e); sendLaunchState("error", { message: e.message || "Ошибка запуска" }); sendLaunchProgress(0);
    if (e.code === "ECONNRESET") sendLog("error", "Сетевое соединение было сброшено. Проверь интернет, попробуй VPN/другую сеть или очисти .life-launcher/installer-work.");
    else if (e.code === "ECONNABORTED") sendLog("error", "Запрос превысил время ожидания. Попробуй ещё раз.");
    else if (e.code === "ERR_BAD_RESPONSE") sendLog("error", "Сервер оборвал загрузку файла. Попробуй ещё раз.");
    else if (String(e.message || "").toLowerCase().includes("java")) sendLog("error", "Проблема с Java. Удали папку .life-launcher/java и запусти снова — лаунчер скачает Java 8/17/21 автоматически.");
    else sendLog("error", e.message || "Ошибка запуска");
    sendLog("info", "Совет: если loader скачался криво, удали папку .life-launcher/installer-work и попробуй снова.");
  }
});
