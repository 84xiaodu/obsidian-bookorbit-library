#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const { CompanionBridge } = require(path.join(REPO_ROOT, "bookorbit-reading", "companion-bridge.js"));
const { updateFurthest, getFurthest } = require(path.join(REPO_ROOT, "bookorbit-reading", "book-content.js"));

const RUNNER_PATH = path.join(REPO_ROOT, "companion", "runner.mjs");
const WATCH_PATH = path.join(REPO_ROOT, "companion", "watch.mjs");

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : (typeof body === "string" ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (payload !== null) {
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers: reqHeaders,
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text.trim() ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

async function mcpCall(port, token, method, params = {}, id = 1, useQueryToken = false) {
  const reqPath = useQueryToken ? `/mcp?token=${encodeURIComponent(token)}` : "/mcp";
  const headers = useQueryToken ? {} : { Authorization: `Bearer ${token}` };
  const payload = id === null
    ? { jsonrpc: "2.0", method, params }
    : { jsonrpc: "2.0", id, method, params };
  return rawHttpRequest({ port, method: "POST", reqPath, headers, body: payload });
}

function createMockEpubView() {
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  const sections = [
    {
      id: "ch1.xhtml",
      text: "第一章 启程。林凡在清晨离开山谷，带着一枚古老的星盘踏上旅途。",
      images: [{ href: "images/map.png", alt: "山谷地图" }],
    },
    {
      id: "ch2.xhtml",
      text: "0123456789".repeat(10) + "SECRET_UNREAD_TWIST_AT_END",
      images: [{ href: "images/crest.png", alt: "徽章" }],
    },
    {
      id: "ch3.xhtml",
      text: "第三章 终局揭秘。真正的幕后黑手其实是导师。",
      images: [{ href: "images/finale.png", alt: "结局插图" }],
    },
  ];
  const book = {
    sections,
    toc: [
      { label: "第一章 启程", href: "ch1.xhtml" },
      { label: "第二章 试炼", href: "ch2.xhtml" },
      { label: "第三章 终局", href: "ch3.xhtml" },
    ],
    resolveHref(href) {
      const idx = sections.findIndex(s => s.id === href);
      return idx >= 0 ? { index: idx } : null;
    },
    resources: {
      manifest: [
        { href: "images/map.png", mediaType: "image/png" },
        { href: "images/crest.png", mediaType: "image/png" },
        { href: "images/finale.png", mediaType: "image/png" },
      ],
    },
    async loadBlob(href) {
      if (href.startsWith("images/")) return pngBytes;
      return null;
    },
  };
  const view = {
    closed: false,
    format: "epub",
    slot: "101",
    fileId: 101,
    book: { id: 42, title: "星海漫游指南", authors: ["林夕"], series: "星海三部曲" },
    plugin: { settings: { companionSpoilerGuard: true } },
    state: { positions: {}, furthest: {}, remote: [], pending: [] },
    location: { textContent: "第二章 试炼 · 45%" },
    viewPosition: "epubcfi(/6/4!/4/2)",
    viewPercentage: 45,
    currentSectionIndex: 1,
    currentSectionInTo: 0.4,
    selected: {
      text: "古老的星盘",
      chapterTitle: "第一章 启程",
      cfi: "epubcfi(/6/2!/4/2/1:12)",
    },
    engine: {
      element: {
        book,
        lastLocation: {
          section: { current: 1, total: 3 },
          fraction: 0.45,
          cfi: "epubcfi(/6/4!/4/2)",
          tocItem: { label: "第二章 试炼" },
        },
        resolveNavigation(href) { return book.resolveHref(href); },
      },
      archive: {
        async getEntries() {
          return [{ filename: "images/map.png", directory: false, async getBuffer() { return pngBytes; } }];
        },
      },
    },
    marks() {
      return [
        {
          id: 1,
          text: "带着一枚古老的星盘踏上旅途",
          note: "星盘是核心伏笔",
          color: "#FACC15",
          style: "highlight",
          chapterTitle: "第一章 启程",
          cfi: "epubcfi(/6/2!/4/2)",
          origin: "web",
          date: "2026-01-01T00:00:00Z",
        },
        {
          id: "local:abc",
          text: "试炼场的石碑刻着星图",
          note: "与第一章呼应",
          color: "#60A5FA",
          style: "underline",
          chapterTitle: "第二章 试炼",
          cfi: "epubcfi(/6/4!/4/6)",
          origin: "local",
          date: "2026-01-02T00:00:00Z",
        },
      ];
    },
  };
  updateFurthest(view, { sectionIndex: 1, inTo: 0.4, fraction: 0.45, cfi: "epubcfi(/6/4!/4/2)" });
  return view;
}

function createMockPdfView() {
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64"
  );
  const pages = [
    "Page 1: Introduction to Distributed Consensus and Raft.",
    "Page 2: Leader election uses randomized timeouts.",
    "Page 3: UNREAD_PDF_SECRET_APPENDIX_CONTENT.",
  ];
  const doc = {
    numPages: pages.length,
    async getOutline() {
      return [
        { title: "1. Introduction", dest: [0] },
        { title: "2. Leader Election", dest: [1] },
        { title: "3. Appendix", dest: [2] },
      ];
    },
    async getPage(num) {
      return {
        getViewport({ scale }) {
          return { width: 600 * scale, height: 800 * scale, scale };
        },
        async getTextContent() {
          return { items: [{ str: pages[num - 1], hasEOL: true }] };
        },
        render() {
          return { promise: Promise.resolve() };
        },
      };
    },
  };
  const view = {
    closed: false,
    format: "pdf",
    slot: "202",
    fileId: 202,
    book: { id: 99, title: "Distributed Systems Notes", authors: ["A. Author"], series: "" },
    plugin: { settings: { companionSpoilerGuard: true } },
    state: { positions: {}, furthest: {}, remote: [], pending: [] },
    location: { textContent: "2 / 3" },
    viewPosition: { page: 2, offset: 0 },
    viewPercentage: 66.7,
    selected: null,
    engine: { doc, page: 2 },
    createCanvas(width, height) {
      return {
        width,
        height,
        getContext() {
          return { fillStyle: "", fillRect() {} };
        },
        toBuffer() {
          return pngBytes;
        },
      };
    },
    marks() {
      return [
        {
          id: 10,
          text: "Leader election uses randomized timeouts.",
          note: "Avoids split votes",
          color: "#4ADE80",
          style: "highlight",
          chapterTitle: "第 2 页",
          pdf: { page: 1, rect: { x: 10, y: 20, width: 100, height: 14 }, rects: [] },
          origin: "web",
          date: "2026-01-03T00:00:00Z",
        },
      ];
    },
  };
  updateFurthest(view, { page: 2, totalPages: 3, fraction: 2 / 3 });
  return view;
}

function runProcess(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => { stdout += d.toString("utf8"); });
    child.stderr.on("data", d => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("exit", code => resolve({ code, stdout, stderr }));
  });
}

async function waitFor(fn, timeoutMs = 8000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw lastErr || new Error("Timed out waiting for condition");
}

async function runTests() {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "bookorbit-mvp-test-"));
  const pluginDir = path.join(tmpRoot, "plugin");
  const vaultPath = path.join(tmpRoot, "vault");
  await fsp.mkdir(pluginDir, { recursive: true });
  await fsp.mkdir(vaultPath, { recursive: true });

  const epubView = createMockEpubView();
  const pdfView = createMockPdfView();
  let activeView = epubView;
  const receivedSays = [];
  const appendedNotes = [];

  const bridge = new CompanionBridge({
    port: 0,
    pluginDir,
    vaultPath,
    getActiveReader: () => activeView,
    onSay: async payload => {
      receivedSays.push(payload);
      return { messageId: "msg-" + receivedSays.length, bookId: payload.book_id };
    },
    onAppendNote: async (payload, reader) => {
      const notesDir = path.join(vaultPath, "BookOrbit", "伴读");
      await fsp.mkdir(notesDir, { recursive: true });
      const filePath = path.join(notesDir, `${reader.book.id} - ${reader.book.title}.md`);
      const text = (payload.heading ? `## ${payload.heading}\n\n` : "") + payload.content + "\n";
      await fsp.appendFile(filePath, text, "utf8");
      appendedNotes.push({ filePath, payload });
      return { ok: true, path: filePath, bytesAppended: Buffer.byteLength(text, "utf8") };
    },
  });

  const info = await bridge.start();
  const { port, token } = info;
  assert.ok(port > 0, "Bridge should bind an ephemeral port");

  try {
    // 1. Runtime file & permissions
    const runtimePath = path.join(pluginDir, ".companion-runtime.json");
    const runtimeRaw = JSON.parse(await fsp.readFile(runtimePath, "utf8"));
    assert.equal(runtimeRaw.port, port);
    assert.equal(runtimeRaw.token, token);
    assert.equal(runtimeRaw.pid, process.pid);
    assert.equal(runtimeRaw.pluginDir, pluginDir);
    assert.equal(runtimeRaw.vaultPath, vaultPath);
    if (process.platform !== "win32") {
      const stat = await fsp.stat(runtimePath);
      assert.equal(stat.mode & 0o777, 0o600, ".companion-runtime.json must have 0600 permissions");
    }
    console.log("PASS [1/6] Runtime file & permissions");

    // 2. Host check & Token auth
    const badHost = await rawHttpRequest({
      port,
      reqPath: "/api/status",
      headers: { Host: "evil.example.com", Authorization: `Bearer ${token}` },
    });
    assert.equal(badHost.status, 403, "Non-loopback Host must be rejected with 403");

    const noToken = await rawHttpRequest({ port, reqPath: "/api/status" });
    assert.equal(noToken.status, 401, "Missing token must return 401");

    const wrongToken = await rawHttpRequest({
      port,
      reqPath: "/api/status",
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(wrongToken.status, 401, "Wrong Bearer token must return 401");

    const bearerOk = await rawHttpRequest({
      port,
      reqPath: "/api/status",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(bearerOk.status, 200);
    assert.equal(bearerOk.json.ok, true);

    const queryOk = await rawHttpRequest({
      port,
      reqPath: `/api/status?token=${encodeURIComponent(token)}`,
    });
    assert.equal(queryOk.status, 200);
    assert.equal(queryOk.json.ok, true);
    console.log("PASS [2/6] Host header validation & Bearer/query token auth");

    // 3. MCP initialize, ping, tools/list, and all 9 tools/call
    const initRes = await mcpCall(port, token, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    }, 1, true);
    assert.equal(initRes.status, 200);
    assert.equal(initRes.json.result.serverInfo.name, "bookorbit-companion");

    const notifRes = await mcpCall(port, token, "notifications/initialized", {}, null);
    assert.equal(notifRes.status, 202);

    const pingRes = await mcpCall(port, token, "ping", {}, 2);
    assert.equal(pingRes.status, 200);
    assert.deepEqual(pingRes.json.result, {});

    const listRes = await mcpCall(port, token, "tools/list", {}, 3);
    const toolNames = listRes.json.result.tools.map(t => t.name);
    assert.deepEqual(toolNames, [
      "get_reading_context",
      "list_chapters",
      "read_section",
      "grep_book",
      "view_page",
      "get_image",
      "list_annotations",
      "say",
      "append_note",
    ]);

    const callTool = async (name, args = {}) => {
      const r = await mcpCall(port, token, "tools/call", { name, arguments: args }, 10);
      assert.equal(r.status, 200);
      assert.equal(r.json.result.isError, false, `Tool ${name} failed: ${r.text}`);
      return JSON.parse(r.json.result.content[0].text);
    };

    // 3a. EPUB context, chapters, spoiler guard, grep, image, annotations, say, append_note
    const ctx = await callTool("get_reading_context");
    assert.equal(ctx.open, true);
    assert.equal(ctx.book.id, 42);
    assert.equal(ctx.furthest.sectionIndex, 1);
    assert.equal(ctx.annotationCount, 2);

    const chapters = await callTool("list_chapters");
    assert.equal(chapters.chapters.length, 3);
    assert.equal(chapters.chapters[0].read, true);
    assert.equal(chapters.chapters[1].read, true);
    assert.equal(chapters.chapters[2].read, false);

    // Furthest monotonicity check
    assert.equal(updateFurthest(epubView, { sectionIndex: 0, inTo: 0.9 }), false);
    assert.equal(getFurthest(epubView).sectionIndex, 1);

    // EPUB read_section within read range
    const sec0 = await callTool("read_section", { section: 0 });
    assert.equal(sec0.blocked, false);
    assert.ok(sec0.text.includes("星盘"));
    assert.equal(sec0.image_count, 1);

    // EPUB read_section at furthest section (inTo = 0.4) must truncate unread tail
    const sec1 = await callTool("read_section", { section: 1 });
    assert.equal(sec1.blocked, false);
    assert.equal(sec1.truncated_by_spoiler_guard, true);
    assert.ok(!sec1.text.includes("SECRET_UNREAD_TWIST"), "Spoiler guard must truncate unread portion of current section");

    // EPUB read_section beyond furthest section must be blocked
    const sec2Blocked = await callTool("read_section", { section: 2 });
    assert.equal(sec2Blocked.blocked, true);
    assert.equal(sec2Blocked.text, "");

    // EPUB read_section beyond furthest with include_unread: true succeeds
    const sec2Allowed = await callTool("read_section", { section: 2, include_unread: true });
    assert.equal(sec2Allowed.blocked, false);
    assert.ok(sec2Allowed.text.includes("终局揭秘"));

    // grep_book respects spoiler guard
    const grepBlocked = await callTool("grep_book", { query: "终局揭秘" });
    assert.equal(grepBlocked.total_matches, 0);
    const grepAllowed = await callTool("grep_book", { query: "终局揭秘", include_unread: true });
    assert.equal(grepAllowed.total_matches, 1);
    const grepRegex = await callTool("grep_book", { query: "星盘|旅途", regex: true });
    assert.equal(grepRegex.total_matches, 2);

    // get_image extracts EPUB image to tmpdir
    const imgRes = await callTool("get_image", { section: 0, image_index: 0 });
    assert.equal(imgRes.blocked, false);
    assert.equal(imgRes.mime, "image/png");
    assert.ok(fs.existsSync(imgRes.path));
    await fsp.rm(imgRes.path, { force: true });

    // list_annotations filters properly
    const annAll = await callTool("list_annotations");
    assert.equal(annAll.returned, 2);
    const annFiltered = await callTool("list_annotations", { chapter: "第一章", query: "星盘" });
    assert.equal(annFiltered.returned, 1);

    // say & append_note
    const sayRes = await callTool("say", {
      text: "这是第一章的解析。",
      citations: [{ label: "第一章", section: 0 }],
    });
    assert.equal(sayRes.ok, true);
    assert.equal(receivedSays.length, 1);
    assert.equal(receivedSays[0].citations[0].label, "第一章");

    const noteRes = await callTool("append_note", {
      heading: "第一章总结",
      content: "林凡携带星盘启程。",
    });
    assert.equal(noteRes.ok, true);
    assert.ok(fs.existsSync(noteRes.path));
    const noteBody = await fsp.readFile(noteRes.path, "utf8");
    assert.ok(noteBody.includes("林凡携带星盘启程"));

    // 3b. Switch active reader to PDF and verify PDF read_section, grep_book, view_page, spoiler guard
    activeView = pdfView;
    const pdfChapters = await callTool("list_chapters");
    assert.equal(pdfChapters.format, "pdf");
    assert.equal(pdfChapters.chapters[1].read, true);
    assert.equal(pdfChapters.chapters[2].read, false);

    const pdfPage2 = await callTool("read_section", { page: 2 });
    assert.ok(pdfPage2.text.includes("Leader election"));
    const pdfPage3Blocked = await callTool("read_section", { page: 3 });
    assert.equal(pdfPage3Blocked.blocked, true);
    const pdfGrepBlocked = await callTool("grep_book", { query: "UNREAD_PDF_SECRET" });
    assert.equal(pdfGrepBlocked.total_matches, 0);

    const shot = await callTool("view_page", { page: 2, region: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 }, scale: 2 });
    assert.equal(shot.blocked, false);
    assert.equal(shot.mime, "image/png");
    assert.ok(shot.width > 0 && shot.height > 0);
    assert.ok(fs.existsSync(shot.path));
    await fsp.rm(shot.path, { force: true });

    const shotBlocked = await callTool("view_page", { page: 3 });
    assert.equal(shotBlocked.blocked, true);

    activeView = epubView;
    console.log("PASS [3/6] MCP protocol & all 9 tools (EPUB + PDF + spoiler guard)");

    // 4. SSE /api/events + /api/inbox/pending + /api/inbox/ack + watch.mjs
    const sseEvents = [];
    const sseReq = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/api/events?client=channel&backend=claude",
        headers: { Authorization: `Bearer ${token}` },
      }, res => {
        assert.equal(res.statusCode, 200);
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", chunk => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (block.startsWith(":")) continue;
            let event = "message";
            let data = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) event = line.slice(6).trim();
              if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (data) sseEvents.push({ event, data: JSON.parse(data) });
          }
        });
        resolve(req);
      });
      req.on("error", reject);
      req.end();
    });

    await waitFor(async () => {
      const st = await rawHttpRequest({ port, reqPath: "/api/status", headers: { Authorization: `Bearer ${token}` } });
      return st.json?.backends?.claude?.online === true;
    });

    const item1 = bridge.enqueueInbox({
      kind: "question",
      book_id: 42,
      book_title: "星海漫游指南",
      text: "星盘是什么来历？",
    });
    await waitFor(() => sseEvents.some(e => e.event === "inbox" && e.data.id === item1.id));

    const pendingRes = await rawHttpRequest({ port, reqPath: "/api/inbox/pending", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(pendingRes.json.items.length, 1);
    assert.equal(pendingRes.json.items[0].id, item1.id);

    const ackRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/inbox/ack",
      headers: { Authorization: `Bearer ${token}` },
      body: { id: item1.id },
    });
    assert.equal(ackRes.status, 200);
    assert.deepEqual(ackRes.json.acked, [item1.id]);

    sseReq.destroy();
    await waitFor(async () => {
      const st = await rawHttpRequest({ port, reqPath: "/api/status", headers: { Authorization: `Bearer ${token}` } });
      return st.json?.backends?.claude?.online === false;
    });

    // watch.mjs --once end-to-end
    const itemWatch = bridge.enqueueInbox({
      kind: "selection",
      book_id: 42,
      book_title: "星海漫游指南",
      text: "解释选区",
      selection: { text: "古老的星盘" },
    });
    const watchRun = await runProcess(process.execPath, [
      WATCH_PATH,
      "--runtime", runtimePath,
      "--backend", "claude",
      "--once",
    ]);
    assert.equal(watchRun.code, 0, `watch.mjs failed: ${watchRun.stderr}`);
    assert.ok(watchRun.stdout.includes(`[BookOrbit kind=selection book_id=42 id=${itemWatch.id}]`));
    const afterWatch = await rawHttpRequest({ port, reqPath: "/api/inbox/pending", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(afterWatch.json.items.length, 0, "watch.mjs must ack after flushing stdout");
    console.log("PASS [4/6] SSE events, inbox pending/ack & watch.mjs");

    // 5. runner.mjs --dry-run (agy & claude) + end-to-end fake agy Q&A + crash retry
    const agyWorkspace = path.join(tmpRoot, "agy-ws");
    const agyDry = await runProcess(process.execPath, [
      RUNNER_PATH,
      "--runtime", runtimePath,
      "--backend", "agy",
      "--workspace", agyWorkspace,
      "--model", "test-model",
      "--dry-run",
    ]);
    assert.equal(agyDry.code, 0, `agy dry-run failed: ${agyDry.stderr}`);
    const agyDryJson = JSON.parse(agyDry.stdout);
    assert.equal(agyDryJson.toolCount, 9);
    assert.ok(!fs.existsSync(agyDryJson.settingsFile), "Temp settings file must be cleaned up after dry-run");
    const agentMd = await fsp.readFile(agyDryJson.agentFile, "utf8");
    assert.ok(agentMd.includes("excludeDefaultComponents: true"));
    assert.ok(agentMd.includes("tools: [read_file, search_web]"));
    assert.ok(/mcpServers:\n\s+- name: bookorbit\n\s+url: http:\/\/127\.0\.0\.1:\d+\/mcp\?token=/.test(agentMd),
      "mcpServers must be a YAML sequence");
    assert.ok(agentMd.includes("bookorbit/read_section") && agentMd.includes("bookorbit/say"));

    const claudeWorkspace = path.join(tmpRoot, "claude-ws");
    const claudeDry = await runProcess(process.execPath, [
      RUNNER_PATH,
      "--runtime", runtimePath,
      "--backend", "claude",
      "--workspace", claudeWorkspace,
      "--dry-run",
    ]);
    assert.equal(claudeDry.code, 0, `claude dry-run failed: ${claudeDry.stderr}`);
    const claudeDryJson = JSON.parse(claudeDry.stdout);
    const mcpJson = JSON.parse(await fsp.readFile(claudeDryJson.mcpConfigFile, "utf8"));
    assert.equal(mcpJson.mcpServers.bookorbit.type, "http");
    assert.ok(mcpJson.mcpServers.bookorbit.url.includes(`token=${token}`));
    const guideMd = await fsp.readFile(claudeDryJson.guideFile, "utf8");
    assert.ok(guideMd.includes("Monitor") && guideMd.includes("watch.mjs"));

    // Fake agy script: crashes once on its very first turn to verify --conversation retry, then answers via MCP read_section + say
    const crashMarker = path.join(tmpRoot, "fake-agy-crashed-once");
    const fakeAgyPath = path.join(tmpRoot, "fake-agy.mjs");
    await fsp.writeFile(fakeAgyPath, `
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import readline from "node:readline";

const crashMarker = ${JSON.stringify(crashMarker)};
const argv = process.argv.slice(2);
const convIdx = argv.indexOf("--conversation");
const resumedId = convIdx >= 0 ? argv[convIdx + 1] : null;
const agentMd = fs.readFileSync(path.join(process.cwd(), ".agents", "agents", "bookorbit-companion.md"), "utf8");
const urlMatch = /url:\\s*(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp\\?token=[^\\s]+)/.exec(agentMd);
if (!urlMatch) throw new Error("Missing MCP url in agent md");
const mcpUrl = new URL(urlMatch[1]);

function callMcp(method, params, id) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const req = http.request(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

process.stdout.write(JSON.stringify({ type: "system", subtype: "init", conversation_id: resumedId || "conv-e2e-1" }) + "\\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async line => {
  if (!line.trim()) return;
  if (!fs.existsSync(crashMarker)) {
    fs.writeFileSync(crashMarker, "1");
    process.exit(2);
  }
  const secRes = await callMcp("tools/call", { name: "read_section", arguments: { section: 0 } }, 1);
  const secData = JSON.parse(secRes.result.content[0].text);
  await callMcp("tools/call", {
    name: "say",
    arguments: {
      book_id: 42,
      text: "已查原文：" + secData.text.slice(0, 18) + (resumedId ? "（已恢复会话 " + resumedId + "）" : ""),
      citations: [{ label: "第一章", section: 0 }],
    },
  }, 2);
  process.stdout.write(JSON.stringify({ type: "result", conversation_id: resumedId || "conv-e2e-1", result: "ok" }) + "\\n");
});
`, "utf8");

    const runnerChild = spawn(process.execPath, [
      RUNNER_PATH,
      "--runtime", runtimePath,
      "--backend", "agy",
      "--workspace", agyWorkspace,
      "--model", "fake-model",
    ], {
      env: { ...process.env, BOOKORBIT_TEST_AGY: fakeAgyPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let runnerErr = "";
    runnerChild.stderr.on("data", d => { runnerErr += d.toString("utf8"); });

    try {
      await waitFor(async () => {
        const st = await rawHttpRequest({ port, reqPath: "/api/status", headers: { Authorization: `Bearer ${token}` } });
        return st.json?.backends?.agy?.online === true;
      }, 8000);

      const sayBefore = receivedSays.length;
      const e2eItem = bridge.enqueueInbox({
        kind: "question",
        book_id: 42,
        book_title: "星海漫游指南",
        text: "请总结第一章开头",
      });

      await waitFor(() => receivedSays.length > sayBefore, 10_000);
      const reply = receivedSays.at(-1);
      assert.ok(reply.text.includes("第一章 启程"), `Unexpected reply: ${reply.text}`);
      assert.ok(reply.text.includes("conv-e2e-1"), `Expected retry with --conversation conv-e2e-1, got: ${reply.text}`);

      await waitFor(async () => {
        const p = await rawHttpRequest({ port, reqPath: "/api/inbox/pending", headers: { Authorization: `Bearer ${token}` } });
        return !p.json.items.some(i => i.id === e2eItem.id);
      }, 5000);
    } finally {
      runnerChild.kill("SIGTERM");
      await new Promise(resolve => runnerChild.once("exit", resolve));
    }

    await waitFor(async () => {
      const st = await rawHttpRequest({ port, reqPath: "/api/status", headers: { Authorization: `Bearer ${token}` } });
      return st.json?.backends?.agy?.online === false;
    }, 5000);
    console.log("PASS [5/6] runner.mjs dry-run (agy/claude) & fake agy E2E Q&A + crash retry");

    // 6. Clean shutdown & immediate restart on the same port without EADDRINUSE
    const danglingSse = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method: "GET",
        path: "/api/events?client=channel&backend=agy",
        headers: { Authorization: `Bearer ${token}` },
      }, res => {
        res.on("error", () => {});
        resolve(req);
      });
      req.on("error", () => {});
      req.end();
    });

    await bridge.stop();
    danglingSse.destroy();
    assert.ok(!fs.existsSync(runtimePath), ".companion-runtime.json must be removed on clean stop");

    const bridge2 = new CompanionBridge({
      port,
      pluginDir,
      vaultPath,
      getActiveReader: () => activeView,
    });
    const info2 = await bridge2.start();
    assert.equal(info2.port, port, "Restarted bridge must rebind the exact same port cleanly");
    await bridge2.stop();
    console.log("PASS [6/6] Clean shutdown & same-port restart without EADDRINUSE");
  } finally {
    await bridge.stop().catch(() => {});
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

runTests().then(() => {
  console.log("\nAll BookOrbit Companion MVP tests passed!");
}).catch(err => {
  console.error("\nTEST FAILED:", err);
  process.exit(1);
});
