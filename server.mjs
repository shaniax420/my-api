#!/usr/bin/env node
// simple-api.mjs — Tiny JSON-only Xtream API server.
//
// Routes:
//   GET /channels              → every channel as JSON
//   GET /channels?q=sports     → filter by name (case-insensitive substring)
//   GET /channels?group=News   → filter by exact group name
//   GET /channels?limit=50&offset=100
//   GET /channel/:id           → single channel record
//   GET /groups                → group name + channel count
//   GET /health                → server + Xtream reachability
//
// Configuration (any one of these sources, in order):
//   1. `admin-settings.json`             — active Xtream account + active proxy
//   2. $ADMIN_SETTINGS_PATH file         — same format, override path
//   3. $XTREAM_HOST / $XTREAM_USERNAME / $XTREAM_PASSWORD / $XTREAM_HTTP_PROXY
//
// Run:
//   node simple-api.mjs
//   PORT=4000 node simple-api.mjs
//
// No npm dependencies — just Node.js >= 18 (for global fetch, URL, Buffer).

import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { connect as netConnect } from "node:net";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";

// ---------- Config loading ----------
const SETTINGS_PATH = resolve(
  (process.env.ADMIN_SETTINGS_PATH || "admin-settings.json").trim(),
);

function readSettingsFile() {
  if (!existsSync(SETTINGS_PATH)) {
    return {
      activeXtreamId: null,
      xtreamAccounts: [],
      activeProxyId: null,
      proxies: [],
    };
  }
  try {
    return JSON.parse(readFileSync(SETTINGS_PATH, "utf-8"));
  } catch (err) {
    console.error(`[warn] Could not parse ${SETTINGS_PATH}: ${err.message}`);
    return {
      activeXtreamId: null,
      xtreamAccounts: [],
      activeProxyId: null,
      proxies: [],
    };
  }
}

function writeSettingsFile(settings) {
  writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), "utf-8");
}

function loadConfig() {
  const absPath = SETTINGS_PATH;

  let host = (process.env.XTREAM_HOST || "").replace(/\/+$/, "");
  let username = process.env.XTREAM_USERNAME || "";
  let password = process.env.XTREAM_PASSWORD || "";
  let output = (process.env.XTREAM_OUTPUT || "m3u8").toLowerCase();
  let proxyUrl = process.env.XTREAM_HTTP_PROXY?.trim() || null;

  if (existsSync(absPath)) {
    try {
      const raw = readFileSync(absPath, "utf-8");
      const s = JSON.parse(raw);
      const acc = s.xtreamAccounts?.find((a) => a.id === s.activeXtreamId);
      if (acc) {
        host = (acc.host || host).replace(/\/+$/, "");
        username = acc.username || username;
        password = acc.password || password;
        output = (acc.output || output).toLowerCase();
      }
      const prof = s.proxies?.find((p) => p.id === s.activeProxyId);
      if (prof?.url) proxyUrl = prof.url;
    } catch (err) {
      console.error(`[warn] Could not parse ${absPath}: ${err.message}`);
    }
  }

  if (!host || !username || !password) {
    console.warn(
      "[warn] No Xtream credentials loaded. Open /admin to configure, or set " +
        "XTREAM_HOST / XTREAM_USERNAME / XTREAM_PASSWORD env vars.",
    );
  }
  return { host, username, password, output, proxyUrl };
}

// ---------- Proxy-aware fetch (same strategy as the Next.js app) ----------
function openConnectTunnel(proxyHost, proxyPort, targetHost, targetPort, authHeader) {
  return new Promise((resolve, reject) => {
    const sock = netConnect(proxyPort, proxyHost);
    sock.once("error", reject);
    sock.once("connect", () => {
      let req = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
      if (authHeader) req += `Proxy-Authorization: ${authHeader}\r\n`;
      req += "\r\n";
      sock.write(req);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      sock.removeListener("data", onData);
      const statusLine = buf.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
      if (!/^HTTP\/1\.\d\s+200\b/i.test(statusLine)) {
        sock.destroy();
        reject(new Error(`Proxy CONNECT failed: ${statusLine}`));
        return;
      }
      const leftover = buf.subarray(idx + 4);
      if (leftover.length > 0) sock.unshift(leftover);
      resolve(sock);
    };
    sock.on("data", onData);
  });
}

async function proxiedFetch(url, { proxyUrl } = {}) {
  if (!proxyUrl) return fetch(url, { redirect: "follow" });

  const px = new URL(proxyUrl);
  const proxyHost = px.hostname;
  const proxyPort = Number(px.port) || 80;
  const authHeader =
    px.username || px.password
      ? "Basic " +
        Buffer.from(
          `${decodeURIComponent(px.username)}:${decodeURIComponent(px.password)}`,
        ).toString("base64")
      : null;

  const target = new URL(url);
  const isHttps = target.protocol === "https:";

  let socket;
  if (isHttps) {
    const tunnel = await openConnectTunnel(
      proxyHost,
      proxyPort,
      target.hostname,
      Number(target.port) || 443,
      authHeader,
    );
    socket = tlsConnect({ socket: tunnel, servername: target.hostname });
  }

  return new Promise((resolve, reject) => {
    const req = isHttps
      ? httpsRequest(
          {
            hostname: target.hostname,
            port: Number(target.port) || 443,
            path: `${target.pathname}${target.search}`,
            method: "GET",
            headers: { "User-Agent": "simple-api/1.0", Accept: "*/*" },
            createConnection: () => socket,
          },
          handleResponse,
        )
      : httpRequest(
          {
            host: proxyHost,
            port: proxyPort,
            path: target.toString(),
            method: "GET",
            headers: {
              "User-Agent": "simple-api/1.0",
              Accept: "*/*",
              Host: target.host,
              ...(authHeader ? { "Proxy-Authorization": authHeader } : {}),
            },
          },
          handleResponse,
        );

    function handleResponse(res) {
      const outHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x));
        else outHeaders.set(k, v);
      }
      const webStream = Readable.toWeb(res);
      resolve(
        new Response(webStream, {
          status: res.statusCode || 502,
          statusText: res.statusMessage || "",
          headers: outHeaders,
        }),
      );
    }

    req.on("error", reject);
    req.end();
  });
}

// ---------- Channel catalogue (cached in memory) ----------
let cfg = loadConfig();
let cache = null;
let loader = null;

function reloadConfig() {
  cfg = loadConfig();
  cache = null;
  loader = null;
}

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function buildStreamUrl(sid) {
  if (!cfg.host || !cfg.username || !cfg.password) return null;
  const ext = cfg.output === "ts" ? "ts" : "m3u8";
  return `${cfg.host}/live/${cfg.username}/${cfg.password}/${sid}.${ext}`;
}

function readLocalJson(filename) {
  const candidates = [
    process.env[filename.toUpperCase().replace(/[^A-Z0-9]+/g, "_") + "_PATH"],
    resolve(filename),
    resolve("/data", filename),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, "utf-8"));
      } catch (err) {
        console.error(`[warn] Could not parse ${p}: ${err.message}`);
      }
    }
  }
  return null;
}

async function fetchStreamsFromApi() {
  const url =
    `${cfg.host}/player_api.php?username=${encodeURIComponent(cfg.username)}` +
    `&password=${encodeURIComponent(cfg.password)}&action=get_live_streams`;
  const res = await proxiedFetch(url, { proxyUrl: cfg.proxyUrl });
  if (!res.ok) throw new Error(`get_live_streams HTTP ${res.status}`);
  return res.json();
}

async function fetchCategoriesFromApi() {
  try {
    const url =
      `${cfg.host}/player_api.php?username=${encodeURIComponent(cfg.username)}` +
      `&password=${encodeURIComponent(cfg.password)}&action=get_live_categories`;
    const res = await proxiedFetch(url, { proxyUrl: cfg.proxyUrl });
    if (!res.ok) return [];
    return await res.json();
  } catch {
    return [];
  }
}

async function loadCatalogue() {
  if (cache) return cache;
  if (!loader) {
    loader = (async () => {
      let streams = readLocalJson("channels.json");
      let source = "channels.json";
      if (!streams) {
        if (!cfg.host || !cfg.username || !cfg.password) {
          throw new Error(
            "No channels.json file found and Xtream credentials are not configured. " +
              "Place channels.json beside server.mjs (or at /data/channels.json), " +
              "or open /admin to set credentials.",
          );
        }
        streams = await fetchStreamsFromApi();
        source = "xtream-api";
      }

      let cats = readLocalJson("categories.json");
      if (!cats && cfg.host && cfg.username && cfg.password) {
        cats = await fetchCategoriesFromApi();
      }
      cats = cats || [];

      const catName = new Map();
      for (const c of cats) catName.set(String(c.category_id), String(c.category_name || ""));
      const list = [];
      const seen = new Set();
      for (const s of streams || []) {
        if (!s?.stream_id || !s?.name) continue;
        const name = String(s.name).trim();
        let id = `${slugify(name)}-${s.stream_id}` || `ch-${s.stream_id}`;
        if (seen.has(id)) id = `ch-${s.stream_id}`;
        seen.add(id);
        list.push({
          id,
          name,
          group: catName.get(String(s.category_id)) || `Category ${s.category_id || "?"}`,
          logo: s.stream_icon || null,
          url: buildStreamUrl(s.stream_id),
        });
      }
      cache = { list, loadedAt: Date.now(), source };
      setTimeout(() => {
        cache = null;
      }, 6 * 60 * 60 * 1000).unref?.();
      return cache;
    })().finally(() => {
      loader = null;
    });
  }
  return loader;
}

// ---------- HTTP server ----------
function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function html(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function validateSettings(s) {
  if (!s || typeof s !== "object") throw new Error("Settings must be an object");
  const out = {
    activeXtreamId: s.activeXtreamId ?? null,
    xtreamAccounts: [],
    activeProxyId: s.activeProxyId ?? null,
    proxies: [],
  };
  if (!Array.isArray(s.xtreamAccounts)) throw new Error("xtreamAccounts must be an array");
  if (!Array.isArray(s.proxies)) throw new Error("proxies must be an array");
  for (const a of s.xtreamAccounts) {
    if (!a?.id || typeof a.id !== "string") throw new Error("Each xtream account needs an id");
    out.xtreamAccounts.push({
      id: String(a.id),
      label: String(a.label || a.id),
      host: String(a.host || "").replace(/\/+$/, ""),
      username: String(a.username || ""),
      password: String(a.password || ""),
      output: (String(a.output || "m3u8").toLowerCase() === "ts" ? "ts" : "m3u8"),
    });
  }
  for (const p of s.proxies) {
    if (!p?.id || typeof p.id !== "string") throw new Error("Each proxy needs an id");
    out.proxies.push({
      id: String(p.id),
      label: String(p.label || p.id),
      url: String(p.url || ""),
    });
  }
  return out;
}

const ADMIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Admin Settings</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; max-width: 860px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { margin-top: 0; }
  h2 { margin-top: 2rem; border-bottom: 1px solid #8884; padding-bottom: .25rem; }
  fieldset { border: 1px solid #8886; border-radius: 8px; padding: 1rem; margin: .75rem 0; }
  legend { padding: 0 .5rem; font-weight: 600; }
  label { display: block; margin: .5rem 0 .25rem; font-size: .9rem; }
  input[type=text], input[type=password], select { width: 100%; padding: .5rem; border: 1px solid #8886; border-radius: 6px; font: inherit; background: transparent; color: inherit; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; }
  .actions { display: flex; gap: .5rem; flex-wrap: wrap; margin-top: 1rem; }
  button { padding: .5rem 1rem; border: 1px solid #8886; border-radius: 6px; background: #4a90e2; color: #fff; font: inherit; cursor: pointer; }
  button.secondary { background: transparent; color: inherit; }
  button.danger { background: #c0392b; color: #fff; }
  .msg { padding: .75rem 1rem; border-radius: 6px; margin: 1rem 0; display: none; }
  .msg.ok { background: #27ae6033; display: block; }
  .msg.err { background: #c0392b33; display: block; }
  .muted { opacity: .7; font-size: .85rem; }
</style>
</head>
<body>
  <h1>Admin Settings</h1>
  <p class="muted">Edits here are saved to <code>admin-settings.json</code>. The channel cache reloads automatically on save.</p>
  <div id="msg" class="msg"></div>

  <h2>Xtream Accounts</h2>
  <label for="activeXtream">Active account</label>
  <select id="activeXtream"></select>
  <div id="xtreamList"></div>
  <button type="button" class="secondary" onclick="addAccount()">+ Add account</button>

  <h2>Proxies</h2>
  <label for="activeProxy">Active proxy</label>
  <select id="activeProxy"></select>
  <div id="proxyList"></div>
  <button type="button" class="secondary" onclick="addProxy()">+ Add proxy</button>

  <div class="actions">
    <button type="button" onclick="save()">Save</button>
    <button type="button" class="secondary" onclick="load()">Reload</button>
  </div>

<script>
let state = { activeXtreamId: null, xtreamAccounts: [], activeProxyId: null, proxies: [] };

function esc(v) { return String(v ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }

function render() {
  const xBox = document.getElementById("xtreamList");
  xBox.innerHTML = "";
  state.xtreamAccounts.forEach((a, i) => {
    const fs = document.createElement("fieldset");
    fs.innerHTML = \`
      <legend>Account \${i + 1}</legend>
      <div class="row">
        <div><label>ID</label><input type="text" data-k="id" value="\${esc(a.id)}"></div>
        <div><label>Label</label><input type="text" data-k="label" value="\${esc(a.label)}"></div>
      </div>
      <label>Host (e.g. http://line.example.com:80)</label>
      <input type="text" data-k="host" value="\${esc(a.host)}">
      <div class="row">
        <div><label>Username</label><input type="text" data-k="username" value="\${esc(a.username)}"></div>
        <div><label>Password</label><input type="password" data-k="password" value="\${esc(a.password)}"></div>
      </div>
      <div class="row">
        <div><label>Output</label>
          <select data-k="output">
            <option value="m3u8" \${a.output === "m3u8" ? "selected" : ""}>m3u8</option>
            <option value="ts" \${a.output === "ts" ? "selected" : ""}>ts</option>
          </select>
        </div>
        <div style="display:flex;align-items:flex-end"><button type="button" class="danger" onclick="removeAccount(\${i})">Remove</button></div>
      </div>
    \`;
    fs.querySelectorAll("input, select").forEach((el) => {
      el.addEventListener("input", () => {
        state.xtreamAccounts[i][el.dataset.k] = el.value;
        if (el.dataset.k === "id") renderSelects();
      });
    });
    xBox.appendChild(fs);
  });

  const pBox = document.getElementById("proxyList");
  pBox.innerHTML = "";
  state.proxies.forEach((p, i) => {
    const fs = document.createElement("fieldset");
    fs.innerHTML = \`
      <legend>Proxy \${i + 1}</legend>
      <div class="row">
        <div><label>ID</label><input type="text" data-k="id" value="\${esc(p.id)}"></div>
        <div><label>Label</label><input type="text" data-k="label" value="\${esc(p.label)}"></div>
      </div>
      <label>URL (http://user:pass@host:port)</label>
      <input type="text" data-k="url" value="\${esc(p.url)}">
      <div style="margin-top:.5rem"><button type="button" class="danger" onclick="removeProxy(\${i})">Remove</button></div>
    \`;
    fs.querySelectorAll("input").forEach((el) => {
      el.addEventListener("input", () => {
        state.proxies[i][el.dataset.k] = el.value;
        if (el.dataset.k === "id") renderSelects();
      });
    });
    pBox.appendChild(fs);
  });

  renderSelects();
}

function renderSelects() {
  const xSel = document.getElementById("activeXtream");
  xSel.innerHTML = '<option value="">— none —</option>' +
    state.xtreamAccounts.map((a) => \`<option value="\${esc(a.id)}" \${a.id === state.activeXtreamId ? "selected" : ""}>\${esc(a.label || a.id)}</option>\`).join("");
  xSel.onchange = () => { state.activeXtreamId = xSel.value || null; };

  const pSel = document.getElementById("activeProxy");
  pSel.innerHTML = '<option value="">— none —</option>' +
    state.proxies.map((p) => \`<option value="\${esc(p.id)}" \${p.id === state.activeProxyId ? "selected" : ""}>\${esc(p.label || p.id)}</option>\`).join("");
  pSel.onchange = () => { state.activeProxyId = pSel.value || null; };
}

function addAccount() {
  state.xtreamAccounts.push({ id: "account-" + (state.xtreamAccounts.length + 1), label: "", host: "", username: "", password: "", output: "m3u8" });
  render();
}
function removeAccount(i) { state.xtreamAccounts.splice(i, 1); render(); }
function addProxy() {
  state.proxies.push({ id: "proxy-" + (state.proxies.length + 1), label: "", url: "" });
  render();
}
function removeProxy(i) { state.proxies.splice(i, 1); render(); }

function showMsg(text, kind) {
  const m = document.getElementById("msg");
  m.textContent = text;
  m.className = "msg " + kind;
  setTimeout(() => { m.className = "msg"; }, 4000);
}

async function load() {
  const r = await fetch("/admin/settings");
  state = await r.json();
  render();
}

async function save() {
  try {
    const r = await fetch("/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(state),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Save failed");
    showMsg("Saved. Catalogue cache cleared.", "ok");
  } catch (e) {
    showMsg(e.message, "err");
  }
}

load();
</script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/" || path === "/health" || path === "/healthz") {
      return json(res, 200, {
        ok: true,
        xtreamHost: cfg.host || null,
        viaProxy: Boolean(cfg.proxyUrl),
        cached: Boolean(cache),
        source: cache?.source || null,
        configured: Boolean(cfg.host && cfg.username && cfg.password),
      });
    }

    if (path === "/admin" && req.method === "GET") {
      return html(res, 200, ADMIN_HTML);
    }

    if (path === "/admin/settings" && req.method === "GET") {
      return json(res, 200, readSettingsFile());
    }

    if (path === "/admin/settings" && req.method === "POST") {
      const raw = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return json(res, 400, { error: "Invalid JSON" });
      }
      let validated;
      try {
        validated = validateSettings(parsed);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      writeSettingsFile(validated);
      reloadConfig();
      return json(res, 200, { ok: true, saved: validated });
    }

    const isCatalogueRoute =
      path === "/groups" ||
      path === "/channels" ||
      /^\/channel\/(.+)$/.test(path);

    if (!isCatalogueRoute) {
      return json(res, 404, { error: `Unknown route: ${path}` });
    }

    const { list } = await loadCatalogue();

    if (path === "/groups") {
      const counts = new Map();
      for (const c of list) counts.set(c.group, (counts.get(c.group) ?? 0) + 1);
      const groups = [...counts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
      return json(res, 200, { total: list.length, groups });
    }

    if (path === "/channels") {
      const q = (url.searchParams.get("q") || "").toLowerCase().trim();
      const group = url.searchParams.get("group") || "";
      const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
      const limit = Math.min(10_000, Math.max(1, Number(url.searchParams.get("limit") || 1000)));
      let filtered = list;
      if (group) filtered = filtered.filter((c) => c.group === group);
      if (q) filtered = filtered.filter((c) => c.name.toLowerCase().includes(q));
      const items = filtered.slice(offset, offset + limit);
      return json(res, 200, { total: filtered.length, offset, limit, items });
    }

    const channelMatch = path.match(/^\/channel\/(.+)$/);
    if (channelMatch) {
      const id = decodeURIComponent(channelMatch[1]);
      const c = list.find((x) => x.id === id);
      if (!c) return json(res, 404, { error: "Channel not found." });
      return json(res, 200, c);
    }

    return json(res, 404, { error: `Unknown route: ${path}` });
  } catch (err) {
    return json(res, 500, { error: err?.message || String(err) });
  }
});

const PORT = Number(process.env.PORT || 3001);
server.listen(PORT, () => {
  console.log(`simple-api listening on http://localhost:${PORT}`);
  if (cfg.host && cfg.username) {
    console.log(`xtream: ${cfg.host} as ${cfg.username}` + (cfg.proxyUrl ? " (via proxy)" : ""));
  } else {
    console.log("xtream: not configured — open /admin to set credentials");
  }
  console.log("routes:  GET /channels | /channels?q=...&group=...&limit=&offset= | /channel/:id | /groups | /health | /admin");
});
