"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const FormData = require("form-data");
const { https } = require("follow-redirects");
const zlib = require("zlib");
const fetch = require("node-fetch");
const { execFileSync, exec } = require("child_process");

const exeDir = process.pkg ? path.dirname(process.execPath) : __dirname;
const outputDir = path.join(exeDir, "output");
const jobs = {};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function openInBrowser(url) {
  if (process.platform === "win32") {
    exec(`cmd /c start "" "${url}"`);
  } else if (process.platform === "darwin") {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
  console.log(`[openInBrowser] Opened in browser: ${url}`);
}

function getDownloadsFolder() {
  if (process.platform === "win32") {
    return path.join(process.env.USERPROFILE, "Downloads");
  } else if (process.platform === "darwin") {
    return path.join(process.env.HOME, "Downloads");
  } else {
    return path.join(process.env.HOME, "Downloads");
  }
}

async function watchForDownload(targetPath, timeoutMs = 60000) {
  const downloadsFolder = getDownloadsFolder();
  const existingFiles = new Set(fs.readdirSync(downloadsFolder));

  console.log(`[watchForDownload] Watching ${downloadsFolder} for new files...`);

  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    await sleep(500);
    const currentFiles = fs.readdirSync(downloadsFolder);

    for (const file of currentFiles) {
      // Skip partial downloads
      if (file.endsWith(".crdownload") || file.endsWith(".part") || file.endsWith(".tmp")) {
        continue;
      }

      if (!existingFiles.has(file)) {
        const downloadedPath = path.join(downloadsFolder, file);
        // Wait a bit for file to finish writing
        await sleep(500);

        try {
          fs.copyFileSync(downloadedPath, targetPath);
          fs.unlinkSync(downloadedPath); // Remove from downloads
          console.log(`[watchForDownload] Found and moved: ${file} -> ${targetPath}`);
          return true;
        } catch (err) {
          console.error(`[watchForDownload] Failed to move file: ${err.message}`);
        }
      }
    }
  }

  console.warn(`[watchForDownload] Timeout waiting for download`);
  return false;
}

// Reads Studio's saved sign-in from Windows' Credential Manager: Studio keeps the account it signed in to last as
// RobloxStudioAuthuserid, and its cookie as RobloxStudioAuth.ROBLOSECURITY<user id>. Prints only the cookie, to this
// process. Works in the user's own logon at normal rights (an elevated process sees none of the user's saved logins).
const READ_STUDIO_COOKIE_PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class ArCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Credential { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int BlobSize; public IntPtr Blob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr credential);
  public static string Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, 1, 0, out pointer)) return null;
    try {
      var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
      var bytes = new byte[credential.BlobSize];
      Marshal.Copy(credential.Blob, bytes, 0, credential.BlobSize);
      return System.Text.Encoding.UTF8.GetString(bytes);
    } finally { CredFree(pointer); }
  }
}
'@
function ReadCredential($name) {
  foreach ($target in @("https://www.roblox.com:$name", $name)) { $value = [ArCred]::Read($target); if ($value) { return $value } }
  return $null
}
$ids = @(& cmdkey /list | Select-String -Pattern 'RobloxStudioAuth\.ROBLOSECURITY(\d+)' | ForEach-Object { $_.Matches[0].Groups[1].Value } | Sort-Object -Unique)
if (-not $ids.Count) { exit 3 }
$current = ReadCredential 'RobloxStudioAuthuserid'
if ($current) { $current = ($current -replace '[^0-9]', '') }
$userId = if ($current -and ($ids -contains $current)) { $current } else { $ids[0] }
$cookie = ReadCredential ('RobloxStudioAuth.ROBLOSECURITY' + $userId)
if (-not $cookie) { exit 4 }
[Console]::Out.Write($cookie)
`;

function getCookieFromCredentialManager() {
  if (process.platform !== "win32") return null;
  try {
    const encoded = Buffer.from(READ_STUDIO_COOKIE_PS, "utf16le").toString("base64");
    const token = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { encoding: "utf8", windowsHide: true, timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    if (!token) return null;
    console.log("[cookie] Found Studio's .ROBLOSECURITY in Credential Manager.");
    return `.ROBLOSECURITY=${token};`;
  } catch (err) {
    console.warn("[cookie] Studio's sign-in isn't in Credential Manager (or can't be read from here).");
    return null;
  }
}

// Studio's cookie: read from Credential Manager, or else with rbx_cookie.exe when it sits beside this program.
function getStudioCookie() {
  const fromCredentials = getCookieFromCredentialManager();
  if (fromCredentials) return fromCredentials;

  const baseDir = process.pkg ? path.dirname(process.execPath) : __dirname;
  const cookieExePath = path.join(baseDir, "rbx_cookie.exe");
  if (!fs.existsSync(cookieExePath)) {
    console.error(`[rbx_cookie.exe] Not found beside this program (${cookieExePath}).`);
    return null;
  }

  try {
    const token = execFileSync(cookieExePath, ["--format", "value"], {
      encoding: "utf8",
    }).trim();

    console.log("[rbx_cookie.exe] Found .ROBLOSECURITY token via Rust CLI.");
    return `.ROBLOSECURITY=${token};`;
  } catch (err) {
    console.error("[rbx_cookie.exe] Failed to find a cookie:", err.message);
    return null;
  }
}

/* ---------------------------------------------------------------------------
 * Open Cloud API key, made with Studio's own sign-in (POST /api-key)
 *
 * The plugin's "Make key" button (and Search with no key saved) asks for one, so nobody makes a key on the Creator
 * Dashboard and pastes it. The key is made through the Dashboard's own API (apis.roblox.com/cloud-authentication),
 * with the cookie rbx_cookie.exe reads from Studio: the account's own key, or a group's when `groupId` is given (the
 * account needs the right to manage that group's keys). Scopes: Assets read and write, Asset Permissions write; any IP.
 * It is named for this computer, and the key made here before for the same owner is deleted first, so pressing the
 * button again replaces the key rather than piling them up. The key goes to the plugin only: never to a log.
 * ------------------------------------------------------------------------- */
const os = require("os");
const CLOUD_AUTH_URL = "https://apis.roblox.com/cloud-authentication/v1";

// Windows' id for this install: computer names repeat (every VM's first lane is "lane1"), and several computers share
// a Roblox account, so the name says which computer made the key.
function machineTag() {
  if (process.platform === "win32") {
    try {
      const out = execFileSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      });
      const guid = (out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/) || [])[1];
      if (guid) return guid.replace(/-/g, "").slice(0, 8).toLowerCase();
    } catch {}
  }
  return require("crypto").createHash("sha256").update(os.hostname()).digest("hex").slice(0, 8);
}

function apiKeyName() {
  // Key names take letters, digits, spaces, dashes and underscores.
  const host = (os.hostname() || "pc").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "pc";
  return `AssetReuploader ${host} ${machineTag()}`;
}

// A call with the cookie, answering the x-csrf-token Roblox asks for on writes.
function robloxSession(cookie) {
  let csrf = null;
  return async function call(method, url, body) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = { Cookie: cookie, "Content-Type": "application/json" };
      if (csrf) headers["x-csrf-token"] = csrf;
      const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const token = res.headers.get("x-csrf-token");
      if (res.status === 403 && token && token !== csrf) {
        csrf = token;
        continue;
      }
      const text = await res.text().catch(() => "");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {}
      return { status: res.status, json, text };
    }
    return { status: 403, json: null, text: "Roblox refused the request." };
  };
}

// What Roblox said, short, with any key secret hidden.
function said(response) {
  const text = String(response.text || "").replace(/"apikeySecret"\s*:\s*"[^"]*"/g, '"apikeySecret":"(hidden)"');
  return `${response.status} ${text.slice(0, 200)}`.trim();
}

async function makeApiKey({ userId, groupId, groupName }) {
  const cookie = getStudioCookie();
  if (!cookie) {
    return { status: 409, error: "Couldn't read Studio's sign-in on this computer: sign in to Roblox Studio, then try again." };
  }
  const call = robloxSession(cookie);

  const me = await call("GET", "https://users.roblox.com/v1/users/authenticated");
  if (me.status === 401) {
    return { status: 409, error: "Studio's saved sign-in has run out: sign in to Roblox Studio again, then try again." };
  }
  if (me.status !== 200 || !me.json) return { status: 502, error: `Roblox didn't say who is signed in: ${said(me)}` };
  const username = String(me.json.name);
  // rbx_cookie.exe reads the account Studio signed in to last; a plugin in another Studio may be on another one.
  if (userId && String(userId) !== String(me.json.id)) {
    return {
      status: 409,
      error: `Studio's saved sign-in is ${username}'s, not this Studio's account: sign this Studio out and in again, then try again.`,
    };
  }

  const group = groupId ? Number(groupId) : null;
  const owner = group ? (groupName ? `the group ${groupName}` : `group ${group}`) : username;
  if (group) {
    const can = await call("POST", `${CLOUD_AUTH_URL}/canUseApiKeys`, { groupId: group });
    if (can.status === 200 && can.json && can.json.canUseApiKeys === false) {
      return { status: 403, error: `${username} may not make API keys for ${owner}: a group owner has to give their role that right.` };
    }
  }

  // The key made here before for the same owner is deleted, so each computer keeps one.
  const name = apiKeyName();
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const listBody = { cursor, limit: 50, reverse: false };
    if (group) listBody.groupId = group;
    const list = await call("POST", `${CLOUD_AUTH_URL}/apiKeys`, listBody);
    if (list.status === 401) {
      // Seen on a VM whose Studio sign-in reads the user fine but isn't let into the Creator Dashboard's key API.
      return {
        status: 409,
        error: `Roblox won't let Studio's saved sign-in (${username}) manage API keys. Sign Studio out and in again, then try again; or make a key on the Creator Dashboard and paste it.`,
      };
    }
    if (list.status === 403 && group) {
      return { status: 403, error: `${username} may not manage ${owner}'s API keys: a group owner has to give their role that right.` };
    }
    if (list.status !== 200 || !list.json) return { status: 502, error: `Roblox didn't list ${owner}'s API keys: ${said(list)}` };
    for (const key of list.json.cloudAuthInfo || []) {
      const props = key.cloudAuthUserConfiguredProperties || {};
      // A group's list holds only its keys, a user's only theirs; ownerType (OWNER_TYPE_USER, OWNER_TYPE_GROUP) says so.
      if (props.name !== name) continue;
      if (key.ownerType && !String(key.ownerType).toUpperCase().endsWith(group ? "GROUP" : "USER")) continue;
      const gone = await call("DELETE", `${CLOUD_AUTH_URL}/apiKey/${key.id}`);
      if (gone.status < 200 || gone.status >= 300) {
        return { status: 502, error: `Roblox didn't delete the key made here before: ${said(gone)}` };
      }
    }
    cursor = list.json.nextPageCursor || list.json.nextCursor || "";
    if (!cursor) break;
  }

  const scopes = [
    { scopeType: "asset", targetParts: ["*"], operations: ["read", "write"] },
    { scopeType: "asset-permissions", targetParts: ["*"], operations: ["write"] },
  ];
  const request = {
    cloudAuthUserConfiguredProperties: {
      name,
      description: `Made by the Asset Reuploader on ${os.hostname()} with Studio's sign-in (${username}). Pressing Make key again replaces it; deleting it is safe.`,
      isEnabled: true,
      allowedCidrs: ["0.0.0.0/0"],
      scopes,
    },
  };
  if (group) request.groupId = group;
  const made = await call("POST", `${CLOUD_AUTH_URL}/apiKey`, request);
  const apiKey = made.status === 200 && made.json ? made.json.apikeySecret : null;
  if (!apiKey) return { status: 502, error: `Roblox didn't make the key: ${said(made)}` };
  console.log(`[api-key] Made key "${name}" for ${owner} (by ${username}).`);
  return { status: 200, body: { apiKey, keyName: name, userId: String(me.json.id), username, groupId: group } };
}

async function handleApiKey(req, res, body) {
  const answer = (status, payload) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  };
  // Only the plugin: a web page can't send this header here (no CORS answer), and Studio sends no Origin.
  if (req.headers["x-asset-reuploader"] !== "plugin" || req.headers.origin) {
    return answer(403, { error: "Only the Asset Reuploader plugin may ask for a key." });
  }
  let payload = {};
  try {
    payload = body ? JSON.parse(body) : {};
  } catch {
    return answer(400, { error: "Invalid JSON payload" });
  }
  const userId = payload.userId != null ? String(payload.userId) : "";
  const groupId = payload.groupId != null ? String(payload.groupId) : "";
  const groupName = typeof payload.groupName === "string" ? payload.groupName.slice(0, 100) : "";
  if ((userId && !/^\d+$/.test(userId)) || (groupId && !/^\d+$/.test(groupId))) {
    return answer(400, { error: "userId and groupId must be numbers." });
  }
  try {
    const result = await makeApiKey({ userId, groupId, groupName });
    if (result.status === 200) return answer(200, result.body);
    console.warn(`[api-key] ${result.error}`);
    return answer(result.status, { error: result.error });
  } catch (err) {
    console.error("[api-key] Failed:", err.message);
    return answer(500, { error: `Making the key failed: ${err.message}` });
  }
}

const ANIMATION_UPLOAD_URL =
  "https://www.roblox.com/ide/publish/uploadnewanimation";

async function getCsrfToken(cookie) {
  const res = await fetch(ANIMATION_UPLOAD_URL, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/xml",
      Requester: "Client",
    },
    body: "",
  });
  const csrfToken = res.headers.get("x-csrf-token");
  if (!csrfToken) {
    throw new Error("Failed to retrieve x-csrf-token from uploadnewanimation");
  }
  return csrfToken;
}

async function uploadAnimationWithRetries(
  rawXmlBuffer,
  displayName,
  description,
  cookie,
  csrfToken,
  creatorID,
  isGroup,
  maxRetries = 10,
  retryDelayMs = 5000
) {
  let attempt = 0;
  while (attempt < maxRetries) {
    try {
      return await actuallyUploadAnimation(
        rawXmlBuffer,
        displayName,
        description,
        cookie,
        csrfToken,
        creatorID,
        isGroup
      );
    } catch (err) {
      attempt++;
      if (attempt >= maxRetries) {
        throw err;
      }
      console.warn(
        `[uploadAnimationWithRetries] Attempt ${attempt} failed: ${err.message}. Retrying in 5s...`
      );
      await sleep(retryDelayMs);
    }
  }
}

async function actuallyUploadAnimation(
  rawXmlBuffer,
  displayName,
  description,
  cookie,
  csrfToken,
  creatorID,
  isGroup
) {
  const url = new URL(ANIMATION_UPLOAD_URL);
  url.searchParams.set("name", displayName);
  url.searchParams.set("description", description);
  url.searchParams.set("isGamesAsset", "false");
  if (isGroup) url.searchParams.set("groupId", creatorID);
  else url.searchParams.set("userId", creatorID);
  url.searchParams.set("ispublic", "false");
  url.searchParams.set("assetTypeName", "animation");
  url.searchParams.set("AllID", "1");
  url.searchParams.set("allowComments", "false");

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "x-csrf-token": csrfToken,
      "Content-Type": "application/xml",
      "User-Agent":
        "RobloxStudio/WinInet RobloxApp/0.483.1.425021 (GlobalDist; RobloxDirectDownload)",
      Requester: "Client",
    },
    body: rawXmlBuffer,
  });

  if (!resp.ok) {
    throw new Error(
      `Animation upload failed (status ${resp.status}): ${await resp.text()}`
    );
  }
  const text = (await resp.text()).trim();
  const assetId = parseInt(text, 10);
  if (isNaN(assetId)) {
    throw new Error(`Animation upload returned invalid assetId: ${text}`);
  }
  return assetId;
}

async function downloadAssetLegacy(assetId, outputPath) {
  return new Promise((resolve, reject) => {
    console.log(`[downloadAssetLegacy] assetId=${assetId} -> ${outputPath}`);
    const url = `https://assetdelivery.roblox.com/v1/asset?id=${assetId}`;
    const cookie = getStudioCookie();
    const fileStream = fs.createWriteStream(outputPath);

    https
      .get(url, { headers: { Cookie: cookie } }, (res) => {
        console.log(
          `[downloadAssetLegacy] Response for assetId ${assetId}: ${res.statusCode}`
        );
        if (res.statusCode !== 200) {
          fileStream.close();
          if (fs.existsSync(outputPath)) {
            fs.unlinkSync(outputPath);
          }
          return reject(
            new Error(
              `Download failed (status ${res.statusCode}) for assetId ${assetId}`
            )
          );
        }

        let stream = res;
        const encoding = res.headers["content-encoding"];
        if (encoding === "gzip") {
          console.log(
            "[downloadAssetLegacy] Content-Encoding: gzip -> zlib Gunzip"
          );
          stream = res.pipe(zlib.createGunzip());
        } else if (encoding === "deflate") {
          console.log(
            "[downloadAssetLegacy] Content-Encoding: deflate -> zlib Inflate"
          );
          stream = res.pipe(zlib.createInflate());
        }

        stream.pipe(fileStream);
        fileStream.on("finish", () => {
          fileStream.close(() => {
            console.log(
              `[downloadAssetLegacy] Finished writing file: ${outputPath}`
            );
            resolve();
          });
        });
      })
      .on("error", (err) => {
        fileStream.close();
        if (fs.existsSync(outputPath)) {
          fs.unlinkSync(outputPath);
        }
        reject(err);
      });
  });
}

async function downloadAssetLegacyWithRetries(assetId, outputPath) {
  const maxRetries = 10;
  let attempt = 0;
  while (attempt < maxRetries) {
    try {
      await downloadAssetLegacy(assetId, outputPath);
      return;
    } catch (err) {
      attempt++;
      if (
        err.message.includes("429") ||
        err.message.toLowerCase().includes("rate limit")
      ) {
        console.warn(
          `[downloadAssetLegacyWithRetries] 429 or rate-limit for asset ${assetId}, attempt ${attempt}`
        );
        if (attempt < maxRetries) {
          await sleep(1000);
        } else {
          throw err;
        }
      } else if (err.message.includes("401")) {
        // Fallback: open in browser and watch for download
        const url = `https://assetdelivery.roblox.com/v1/asset?id=${assetId}`;
        console.warn(`[downloadAssetLegacyWithRetries] 401 for asset ${assetId}, opening in browser...`);
        openInBrowser(url);
        const downloaded = await watchForDownload(outputPath, 60000);
        if (downloaded) {
          console.log(`[downloadAssetLegacyWithRetries] Browser download succeeded for ${assetId}`);
          return;
        }
        throw new Error(`Asset ${assetId} browser download timed out`);
      } else {
        throw err;
      }
    } finally {
      await sleep(200);
    }
  }
}

async function pollOperationUntilDone(operationId, apiKey) {
  const baseUrl = "https://apis.roblox.com/assets/v1/operations/";
  while (true) {
    const resp = await fetch(baseUrl + operationId, {
      method: "GET",
      headers: { "x-api-key": apiKey },
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new Error(`Operation poll failed (status ${resp.status}): ${body}`);
    }
    const data = await resp.json();
    if (data.done === true) {
      const finalAssetId = data.assetId || data.response?.assetId;
      if (!finalAssetId) {
        throw new Error(
          `Operation done but no assetId. Full data: ${JSON.stringify(data)}`
        );
      }
      return finalAssetId;
    }
    await sleep(2000);
  }
}

async function createAsset(
  filePath,
  creatorID,
  isGroup,
  apiKey,
  oldAssetId,
  customName,
  assetType,
  contentType
) {
  const creationContext = isGroup
    ? { creator: { groupId: parseInt(creatorID, 10) }, assetPrivacy: "openUse" }
    : { creator: { userId: parseInt(creatorID, 10) }, assetPrivacy: "openUse" };

  // Use custom name if provided, otherwise use filename
  const displayName = customName || path.basename(filePath);

  const form = new FormData();
  form.append(
    "request",
    JSON.stringify({
      assetType: assetType,
      displayName: displayName,
      description: `Reuploaded from ${oldAssetId}`,
      creationContext,
    })
  );
  form.append("fileContent", fs.createReadStream(filePath), {
    contentType: contentType,
  });

  const response = await fetch("https://apis.roblox.com/assets/v1/assets", {
    method: "POST",
    headers: { "x-api-key": apiKey },
    body: form,
  });

  if (response.status === 201) {
    const data = await response.json();
    if (!data.assetId) {
      throw new Error(
        `Response missing assetId. Full data: ${JSON.stringify(data)}`
      );
    }
    const rawModeration =
      data.moderationResult || data.response?.moderationResult;
    return { newAssetId: data.assetId, rawModeration };
  }
  if (response.status === 200) {
    const opData = await response.json();
    if (!opData.operationId) {
      throw new Error(
        `Got 200 but no operationId. Full data: ${JSON.stringify(opData)}`
      );
    }
    const finalAssetId = await pollOperationUntilDone(
      opData.operationId,
      apiKey
    );
    return { newAssetId: finalAssetId, rawModeration: null };
  }

  const errorText = await response.text().catch(() => "");
  throw new Error(
    `Open Cloud upload failed (status ${response.status}): ${errorText}`
  );
}

async function createImageAsset(filePath, creatorID, isGroup, apiKey, oldAssetId, customName) {
  return createAsset(filePath, creatorID, isGroup, apiKey, oldAssetId, customName, "Image", "image/png");
}

async function createMeshAsset(filePath, creatorID, isGroup, apiKey, oldAssetId, customName) {
  return createAsset(filePath, creatorID, isGroup, apiKey, oldAssetId, customName, "Mesh", "model/x-file-mesh-data");
}

async function getAssetModeration(assetId, apiKey) {
  const url = `https://apis.roblox.com/assets/v1/assets/${assetId}?readMask=moderationResult`;
  const resp = await fetch(url, {
    method: "GET",
    headers: { "x-api-key": apiKey },
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`GET moderation failed (status ${resp.status}): ${body}`);
  }
  const data = await resp.json();
  return data.moderationResult || null;
}

function prepareOutputDir(dir) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      if (fs.existsSync(dir)) {
        console.log(`[prepareOutputDir] Removing existing folder: ${dir}`);
        fs.rmSync(dir, { recursive: true, force: true });
      }
      fs.mkdirSync(dir);
      console.log(`[prepareOutputDir] Created folder: ${dir}`);
      return;
    } catch (err) {
      console.warn(
        `[prepareOutputDir] Attempt ${attempt} failed: ${err.message}`
      );
      if (attempt < 5) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      } else {
        console.error(
          "[prepareOutputDir] Gave up trying to create output folder."
        );
      }
    }
  }
}

async function runJobImages(jobId, assetIDs, creatorID, isGroup, apiKey, assetNames) {
  const jobInfo = jobs[jobId];
  if (!jobInfo) {
    throw new Error(`No job info found for jobId ${jobId}`);
  }

  try {
    console.log(
      `[runJobImages] Starting job ${jobId} with ${assetIDs.length} assets.`
    );

    prepareOutputDir(outputDir);

    jobInfo.failures = [];
    jobInfo.moderated = [];
    jobInfo.results = [];
    jobInfo.total = assetIDs.length;
    jobInfo.done = 0;
    jobInfo.message = "Starting downloads...";

    const downloaded = [];
    let downloadedCount = 0;

    for (const rbxAssetIdStr of assetIDs) {
      downloadedCount++;

      // Handle both regular IDs and unique keys (format: "rbxassetid://123#1")
      let actualId = rbxAssetIdStr;
      if (assetNames && assetNames[rbxAssetIdStr]?.originalId) {
        actualId = assetNames[rbxAssetIdStr].originalId;
      }

      const match = actualId.match(/\d+/);
      if (!match) {
        jobInfo.failures.push({
          assetId: rbxAssetIdStr,
          stage: "download",
          error: "Could not parse numeric ID",
        });
        jobInfo.done = downloadedCount;
        jobInfo.message = `Download parse fail: ${rbxAssetIdStr}`;
        continue;
      }

      const numericId = match[0];
      const fileName = `asset_${numericId}_${downloadedCount}.png`;
      const filePath = path.join(outputDir, fileName);

      try {
        await downloadAssetLegacyWithRetries(numericId, filePath);
        downloaded.push({ fileName, oldId: rbxAssetIdStr, originalId: actualId });
        jobInfo.message = `${downloadedCount}/${assetIDs.length} downloaded`;
      } catch (err) {
        console.error(
          `[runJobImages] Download error for ${rbxAssetIdStr}:`,
          err
        );
        jobInfo.failures.push({
          assetId: rbxAssetIdStr,
          stage: "download",
          error: err.message,
        });
        jobInfo.message = `Download failed: ${rbxAssetIdStr}`;
      }

      jobInfo.done = downloadedCount;
    }

    jobInfo.done = 0;
    const totalToUpload = downloaded.length;
    let uploadedCount = 0;
    jobInfo.message = "Starting uploads...";

    for (let i = 0; i < downloaded.length; i += 60) {
      const slice = downloaded.slice(i, i + 60);
      const newlyCreated = [];

      for (const item of slice) {
        uploadedCount++;
        const filePath = path.join(outputDir, item.fileName);

        let newAssetId = null;
        let rawModeration = null;
        try {
          jobInfo.message = `${uploadedCount}/${totalToUpload} uploading...`;
          // Get custom name from assetNames mapping if available
          let customName = null;
          let displayId = item.oldId;
          if (assetNames && assetNames[item.oldId]) {
            if (typeof assetNames[item.oldId] === 'object') {
              customName = assetNames[item.oldId].name;
              displayId = assetNames[item.oldId].originalId;
            } else {
              customName = assetNames[item.oldId];
            }
          }
          const result = await createImageAsset(
            filePath,
            creatorID,
            isGroup,
            apiKey,
            displayId,
            customName
          );
          newAssetId = result.newAssetId;
          rawModeration = result.rawModeration;
        } catch (err) {
          console.error(`[runJobImages] Upload error for ${item.oldId}:`, err);
          if (
            err.message.includes("status 401") &&
            err.message.includes("Invalid API Key")
          ) {
            jobInfo.warnApiKey = true;
          }
          jobInfo.failures.push({
            assetId: item.oldId,
            stage: "upload",
            error: err.message,
          });
          jobInfo.message = `Upload failed: ${item.oldId}`;
          jobInfo.done = uploadedCount;
          continue;
        }

        newlyCreated.push({
          oldId: item.oldId,
          newId: newAssetId,
          rawModeration,
        });

        jobInfo.done = uploadedCount;
        jobInfo.message = `${uploadedCount}/${totalToUpload} uploaded`;
      }

      // updated moderation handling
      for (const entry of newlyCreated) {
        let moderationState = null;

        if (entry.rawModeration && entry.rawModeration.moderationState) {
          moderationState = entry.rawModeration.moderationState;
        } else {
          try {
            const modData = await getAssetModeration(entry.newId, apiKey);
            moderationState = modData?.moderationState ?? null;
          } catch {
            moderationState = "Unknown";
          }
        }

        if (moderationState && moderationState !== "Approved") {
          jobInfo.moderated.push({
            oldId: entry.oldId,
            newId: `rbxassetid://${entry.newId}`,
            state: moderationState,
          });
        } else {
          jobInfo.results.push({
            oldId: entry.oldId,
            newId: `rbxassetid://${entry.newId}`,
          });
        }
      }

      if (i + 60 < downloaded.length) {
        jobInfo.message = "Waiting...";
        console.log(
          "[runJobImages] Upload+moderation batch done. Sleeping 60s..."
        );
        await sleep(60_000);
      }
    }

    let finalMsg = `${jobInfo.results.length} assets have been reuploaded.`;
    if (jobInfo.warnApiKey) {
      finalMsg = `Some or all assets failed. The API Key may be invalid.`;
    }
    jobInfo.message = finalMsg;
    jobInfo.finished = true;

    console.log(`[runJobImages] Job ${jobId} complete.
          Approved: ${jobInfo.results.length},
          Moderated: ${jobInfo.moderated.length},
          Failures: ${jobInfo.failures.length}`);
  } catch (err) {
    console.error(`[runJobImages] Fatal error in job ${jobId}:`, err);
    jobs[jobId].message = `Fatal error: ${err.message}`;
    jobs[jobId].finished = true;
  }
}

async function runJobAnimations(
  jobId,
  assetIDs,
  creatorID,
  isGroup,
  apiKey,
  cookie,
  assetNames
) {
  const jobInfo = jobs[jobId];
  if (!jobInfo) {
    throw new Error(`No job info found for jobId ${jobId}`);
  }

  try {
    console.log(
      `[runJobAnimations] Starting job ${jobId} with ${assetIDs.length} animations.`
    );
    prepareOutputDir(outputDir);

    jobInfo.failures = [];
    jobInfo.moderated = [];
    jobInfo.results = [];
    jobInfo.total = assetIDs.length;
    jobInfo.done = 0;
    jobInfo.message = "Starting downloads...";

    if (!cookie) {
      console.log(
        "[runJobAnimations] No cookie in JSON => calling rbx_cookie.exe..."
      );
      const autoCookie = getStudioCookie();
      if (!autoCookie) {
        throw new Error("rbx_cookie.exe did not find a .ROBLOSECURITY cookie!");
      }
      cookie = autoCookie;
      console.log("[runJobAnimations] Retrieved Studio's cookie from the Rust CLI.");
    }

    let downloadedCount = 0;
    const downloaded = [];

    for (let i = 0; i < assetIDs.length; i += 60) {
      const slice = assetIDs.slice(i, i + 60);

      for (const rbxAssetIdStr of slice) {
        downloadedCount++;
        
        // Handle both regular IDs and unique keys (format: "rbxassetid://123#1")
        let actualId = rbxAssetIdStr;
        if (assetNames && assetNames[rbxAssetIdStr]?.originalId) {
          actualId = assetNames[rbxAssetIdStr].originalId;
        }
        
        const match = actualId.match(/\d+/);
        if (!match) {
          jobInfo.failures.push({
            assetId: rbxAssetIdStr,
            stage: "download",
            error: "Not a numeric ID",
          });
          jobInfo.done = downloadedCount;
          jobInfo.message = `Invalid ID: ${rbxAssetIdStr}`;
          continue;
        }

        const numericId = match[0];
        const ext = ".xml";
        const fileName = `asset_${numericId}_${downloadedCount}${ext}`;
        const filePath = path.join(outputDir, fileName);

        try {
          await downloadAssetLegacyWithRetries(numericId, filePath);
          downloaded.push({ fileName, oldId: rbxAssetIdStr, originalId: actualId });
          jobInfo.message = `${downloadedCount}/${assetIDs.length} downloaded`;
        } catch (err) {
          console.error(
            `[runJobAnimations] Download error for ${rbxAssetIdStr}:`,
            err
          );
          jobInfo.failures.push({
            assetId: rbxAssetIdStr,
            stage: "download",
            error: err.message,
          });
          jobInfo.message = `Download failed: ${rbxAssetIdStr}`;
        }
        jobInfo.done = downloadedCount;
      }
    }

    jobInfo.done = 0;
    jobInfo.message = "Starting animation uploads...";
    let uploadedCount = 0;
    const csrfToken = await getCsrfToken(cookie);

    for (let i = 0; i < downloaded.length; i += 60) {
      const slice = downloaded.slice(i, i + 60);

      for (const item of slice) {
        uploadedCount++;
        const filePath = path.join(outputDir, item.fileName);

        let newAssetId = null;
        try {
          const buffer = fs.readFileSync(filePath);
          jobInfo.message = `${uploadedCount}/${downloaded.length} uploading (animation)...`;
          
          // Get custom name from assetNames mapping if available
          let customName = null;
          let displayId = item.oldId;
          if (assetNames && assetNames[item.oldId]) {
            if (typeof assetNames[item.oldId] === 'object') {
              customName = assetNames[item.oldId].name;
              displayId = assetNames[item.oldId].originalId;
            } else {
              customName = assetNames[item.oldId];
            }
          }
          const displayName = customName || path.basename(filePath);
          const desc = `Reuploaded from ${displayId}`;

          newAssetId = await uploadAnimationWithRetries(
            buffer,
            displayName,
            desc,
            cookie,
            csrfToken,
            creatorID,
            isGroup,
            5,
            5000
          );
        } catch (err) {
          console.error(
            `[runJobAnimations] Upload error for ${item.oldId}:`,
            err
          );
          jobInfo.failures.push({
            assetId: item.oldId,
            stage: "upload",
            error: err.message,
          });
          jobInfo.message = `Upload failed: ${item.oldId}`;
          jobInfo.done = uploadedCount;
          continue;
        }

        jobInfo.results.push({
          oldId: item.oldId,
          newId: `rbxassetid://${newAssetId}`,
        });

        jobInfo.done = uploadedCount;
        jobInfo.message = `${uploadedCount}/${downloaded.length} uploaded (animation)`;
      }
    }

    let msg = `${jobInfo.results.length} assets have been reuploaded.`;
    jobInfo.message = msg;
    jobInfo.finished = true;

    console.log(`[runJobAnimations] Job ${jobId} complete.
Animations reuploaded: ${jobInfo.results.length},
Failures: ${jobInfo.failures.length}`);
  } catch (err) {
    console.error(`[runJobAnimations] Fatal error in job ${jobId}:`, err);
    jobInfo.message = `Fatal: ${err.message}`;
    jobInfo.finished = true;
  }
}

async function getMeshCsrfToken(url, cookie) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/octet-stream",
      Requester: "Client",
    },
    body: "",
  });
  const token = res.headers.get("x-csrf-token");
  if (!token) {
    throw new Error("Failed to retrieve x-csrf-token for mesh upload");
  }
  return token;
}

async function uploadMesh(filePath, cookie, creatorID, isGroup, customName) {
  const baseUrl = "https://data.roblox.com/ide/publish/UploadNewMesh";
  const url = new URL(baseUrl);
  const meshName = customName || "RenderMesh";
  url.searchParams.set("name", meshName);
  url.searchParams.set("description", meshName);
  url.searchParams.set("isPublic", "False");
  url.searchParams.set("genreTypeId", "1");
  url.searchParams.set("allowComments", "False");
  if (isGroup) {
    url.searchParams.set("groupId", creatorID);
  }

  const meshCsrfToken = await getMeshCsrfToken(url.toString(), cookie);

  const fileStream = fs.createReadStream(filePath);
  const resp = await fetch(url.toString(), {
    method: "POST",
    headers: {
      Cookie: cookie,
      "User-Agent": "RobloxStudio/WinInet",
      "x-csrf-token": meshCsrfToken,
    },
    body: fileStream,
  });
  if (!resp.ok) {
    const errorText = await resp.text();
    throw new Error(`Mesh upload failed (status ${resp.status}): ${errorText}`);
  }
  const text = (await resp.text()).trim();
  const assetId = parseInt(text, 10);
  if (isNaN(assetId)) {
    throw new Error(`Mesh upload returned invalid assetId: ${text}`);
  }
  return assetId;
}

async function runJobMeshes(jobId, assetIDs, creatorID, isGroup, apiKey, assetNames) {
  const jobInfo = jobs[jobId];
  if (!jobInfo) {
    throw new Error(`No job info found for jobId ${jobId}`);
  }

  try {
    console.log(
      `[runJobMeshes] Starting job ${jobId} with ${assetIDs.length} meshes.`
    );
    prepareOutputDir(outputDir);

    jobInfo.failures = [];
    jobInfo.results = [];
    jobInfo.total = assetIDs.length;
    jobInfo.done = 0;
    jobInfo.message = "Starting downloads...";

    const downloaded = [];
    let downloadedCount = 0;
    for (const rbxAssetIdStr of assetIDs) {
      downloadedCount++;
      
      // Handle both regular IDs and unique keys (format: "rbxassetid://123#1")
      let actualId = rbxAssetIdStr;
      if (assetNames && assetNames[rbxAssetIdStr]?.originalId) {
        actualId = assetNames[rbxAssetIdStr].originalId;
      }
      
      const match = actualId.match(/\d+/);
      if (!match) {
        jobInfo.failures.push({
          assetId: rbxAssetIdStr,
          stage: "download",
          error: "Could not parse numeric ID",
        });
        jobInfo.done = downloadedCount;
        jobInfo.message = `Download parse fail: ${rbxAssetIdStr}`;
        continue;
      }

      const numericId = match[0];
      const fileName = `asset_${numericId}_${downloadedCount}.rbxmesh`;
      const filePath = path.join(outputDir, fileName);

      try {
        await downloadAssetLegacyWithRetries(numericId, filePath);
        downloaded.push({ filePath, oldId: rbxAssetIdStr, originalId: actualId });
        jobInfo.message = `${downloadedCount}/${assetIDs.length} downloaded`;
      } catch (err) {
        console.error(
          `[runJobMeshes] Download error for ${rbxAssetIdStr}:`,
          err
        );
        jobInfo.failures.push({
          assetId: rbxAssetIdStr,
          stage: "download",
          error: err.message,
        });
        jobInfo.message = `Download failed: ${rbxAssetIdStr}`;
      }
      jobInfo.done = downloadedCount;
    }

    jobInfo.done = 0;
    jobInfo.moderated = [];
    const totalToUpload = downloaded.length;
    let uploadedCount = 0;
    jobInfo.message = "Starting mesh uploads...";

    for (let i = 0; i < downloaded.length; i += 60) {
      const slice = downloaded.slice(i, i + 60);

      const newlyCreated = [];
      for (const item of slice) {
        uploadedCount++;
        let newAssetId = null;
        let rawModeration = null;
        try {
          jobInfo.message = `${uploadedCount}/${totalToUpload} uploading mesh...`;
          // Get custom name from assetNames mapping if available
          let customName = null;
          let displayId = item.oldId;
          if (assetNames && assetNames[item.oldId]) {
            if (typeof assetNames[item.oldId] === 'object') {
              customName = assetNames[item.oldId].name;
              displayId = assetNames[item.oldId].originalId;
            } else {
              customName = assetNames[item.oldId];
            }
          }
          const result = await createMeshAsset(
            item.filePath,
            creatorID,
            isGroup,
            apiKey,
            displayId,
            customName
          );
          newAssetId = result.newAssetId;
          rawModeration = result.rawModeration;
        } catch (err) {
          console.error(`[runJobMeshes] Upload error for ${item.oldId}:`, err);
          if (
            err.message.includes("status 401") &&
            err.message.includes("Invalid API Key")
          ) {
            jobInfo.warnApiKey = true;
          }
          jobInfo.failures.push({
            assetId: item.oldId,
            stage: "upload",
            error: err.message,
          });
          jobInfo.message = `Upload failed: ${item.oldId}`;
          jobInfo.done = uploadedCount;
          continue;
        }

        newlyCreated.push({
          oldId: item.oldId,
          newId: newAssetId,
          rawModeration,
        });

        jobInfo.done = uploadedCount;
        jobInfo.message = `${uploadedCount}/${totalToUpload} uploaded (mesh)`;
      }

      // Check moderation for uploaded meshes
      for (const entry of newlyCreated) {
        let moderationState = null;

        if (entry.rawModeration && entry.rawModeration.moderationState) {
          moderationState = entry.rawModeration.moderationState;
        } else {
          try {
            const modData = await getAssetModeration(entry.newId, apiKey);
            moderationState = modData?.moderationState ?? null;
          } catch {
            moderationState = "Unknown";
          }
        }

        if (moderationState && moderationState !== "Approved") {
          jobInfo.moderated.push({
            oldId: entry.oldId,
            newId: `rbxassetid://${entry.newId}`,
            state: moderationState,
          });
        } else {
          jobInfo.results.push({
            oldId: entry.oldId,
            newId: `rbxassetid://${entry.newId}`,
          });
        }
      }

      if (i + 60 < downloaded.length) {
        jobInfo.message = "Waiting...";
        console.log("[runJobMeshes] Upload+moderation batch done. Sleeping 60s...");
        await sleep(60_000);
      }
    }

    let finalMsg = `${jobInfo.results.length} mesh(es) reuploaded.`;
    if (jobInfo.warnApiKey) {
      finalMsg = `Some or all meshes failed. The API Key may be invalid.`;
    }
    jobInfo.message = finalMsg;
    jobInfo.finished = true;

    console.log(`[runJobMeshes] Job ${jobId} complete.
  Approved: ${jobInfo.results.length},
  Moderated: ${jobInfo.moderated.length},
  Failures: ${jobInfo.failures.length}`);
  } catch (err) {
    console.error(`[runJobMeshes] Fatal error in job ${jobId}:`, err);
    jobInfo.message = `Fatal error: ${err.message}`;
    jobInfo.finished = true;
  }
}

function handleUpload(req, res, body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch (err) {
    console.error("[handleUpload] JSON parse error:", err);
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid JSON payload" }));
  }

  const { assetIDs, creatorID, isGroup, apiKey, uploadType, cookie, assetNames } =
    payload || {};
  console.log("[handleUpload] Received payload:", {
    assetIDs,
    creatorID,
    isGroup,
    apiKeyLength: apiKey?.length,
    uploadType,
    hasAssetNames: !!assetNames,
  });

  if (!Array.isArray(assetIDs) || !creatorID || !uploadType) {
    console.error("[handleUpload] Missing required fields.");
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "Missing required fields (assetIDs, creatorID, uploadType)",
      })
    );
  }
  if ((uploadType === "Images" || uploadType === "Meshes") && !apiKey) {
    console.error("[handleUpload] Missing apiKey for images/meshes.");
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "Missing 'apiKey' (required for Images or Meshes).",
      })
    );
  }

  const jobId = randomUUID();
  jobs[jobId] = {
    total: assetIDs.length,
    done: 0,
    finished: false,
    results: [],
    moderated: [],
    failures: [],
    warnApiKey: false,
    message: "Starting reupload job...",
  };

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jobId }));

  if (uploadType === "Animations") {
    runJobAnimations(
      jobId,
      assetIDs,
      creatorID,
      !!isGroup,
      apiKey || "",
      cookie || "",
      assetNames || null
    ).catch((err) => {
      console.error(`[handleUpload] Fatal animation job error:`, err);
      jobs[jobId].message = `Fatal: ${err.message}`;
      jobs[jobId].finished = true;
    });
  } else if (uploadType === "Images") {
    runJobImages(jobId, assetIDs, creatorID, !!isGroup, apiKey, assetNames || null).catch((err) => {
      console.error(`[handleUpload] Fatal image job error:`, err);
      jobs[jobId].message = `Fatal: ${err.message}`;
      jobs[jobId].finished = true;
    });
  } else if (uploadType === "Meshes") {
    runJobMeshes(jobId, assetIDs, creatorID, !!isGroup, apiKey, assetNames || null).catch((err) => {
      console.error(`[handleUpload] Fatal mesh job error:`, err);
      jobs[jobId].message = `Fatal: ${err.message}`;
      jobs[jobId].finished = true;
    });
  } else {
    console.warn(`[handleUpload] Unsupported uploadType: ${uploadType}`);
    jobs[jobId].message = `Error: Unsupported uploadType ${uploadType}`;
    jobs[jobId].finished = true;
  }
}

function handleProgress(req, res, urlObj) {
  const params = new URLSearchParams(urlObj.search);
  const jobId = params.get("jobId");
  if (!jobId || !jobs[jobId]) {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid or missing jobId" }));
  }

  const jobInfo = jobs[jobId];
  const chunkSize = 50;

  const out = {
    total: jobInfo.total,
    done: jobInfo.done,
    message: jobInfo.message,
    finished: jobInfo.finished,
    resultsCount: null,
    moderatedCount: null,
    failuresCount: null,
    chunkSize,
  };
  if (jobInfo.finished) {
    out.resultsCount = jobInfo.results.length;
    out.moderatedCount = jobInfo.moderated.length;
    out.failuresCount = jobInfo.failures.length;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(out));
}

function handleChunks(req, res, urlObj) {
  const params = new URLSearchParams(urlObj.search);
  const jobId = params.get("jobId");
  if (!jobId || !jobs[jobId]) {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid or missing jobId" }));
  }
  const offset = parseInt(params.get("offset") || "0", 10);
  const count = parseInt(params.get("count") || "50", 10);

  const jobInfo = jobs[jobId];
  if (!jobInfo.finished) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "Job not finished yet. Wait for 'finished' == true.",
      })
    );
  }
  const results = jobInfo.results;
  const slice = results.slice(offset, offset + count);
  const hasMore = offset + count < results.length;

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      data: slice,
      offset,
      count,
      total: results.length,
      hasMore,
    })
  );
}

function handleModerated(req, res, urlObj) {
  const params = new URLSearchParams(urlObj.search);
  const jobId = params.get("jobId");
  if (!jobId || !jobs[jobId]) {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Invalid or missing jobId" }));
  }
  const offset = parseInt(params.get("offset") || "0", 10);
  const count = parseInt(params.get("count") || "50", 10);

  const jobInfo = jobs[jobId];
  if (!jobInfo.finished) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        error: "Job not finished yet. Wait for 'finished' == true.",
      })
    );
  }
  const moderated = jobInfo.moderated;
  const slice = moderated.slice(offset, offset + count);
  const hasMore = offset + count < moderated.length;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      data: slice,
      offset,
      count,
      total: moderated.length,
      hasMore,
    })
  );
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "POST" && urlObj.pathname === "/upload") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      console.log("[server] Received POST /upload");
      handleUpload(req, res, body);
    });
  } else if (req.method === "POST" && urlObj.pathname === "/api-key") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => handleApiKey(req, res, body));
  } else if (req.method === "GET" && urlObj.pathname === "/progress") {
    handleProgress(req, res, urlObj);
  } else if (req.method === "GET" && urlObj.pathname === "/chunks") {
    handleChunks(req, res, urlObj);
  } else if (req.method === "GET" && urlObj.pathname === "/moderated") {
    handleModerated(req, res, urlObj);
  } else {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  }
});

server.listen(3000, () => {
  console.log("[server] Listening on http://localhost:3000");
});
