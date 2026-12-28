const http = require("http");
const fs = require("fs").promises;
const fsSync = require("fs");
const path = require("path");
const { randomBytes, randomUUID, timingSafeEqual } = require("crypto");
const {
  getReadingContext,
  listChapters,
  readSection,
  grepBook,
  viewPage,
  getImage,
} = require("./book-content.js");

const DEFAULT_PORT = 18848;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = "2025-03-26";
const VALID_BACKENDS = new Set(["agy", "claude"]);

const MCP_TOOLS = [
  {
    name: "get_reading_context",
    description: "获取当前 Obsidian 阅读器中打开书籍的元信息、格式、当前阅读位置、最远已读边界（防剧透依据）、当前选区文字与标注数量。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_chapters",
    description: "列出当前书籍的目录（EPUB TOC 或 PDF 大纲/页码摘要），并标注每一项是否处于已读范围内。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "read_section",
    description: "读取当前书籍指定节（EPUB，0 起始节号或 href/标题）或页（PDF，1 起始页码）的纯文本与内嵌图片数量。防剧透开启时强制截断到最远已读位置，除非显式传入 include_unread: true。",
    inputSchema: {
      type: "object",
      properties: {
        section: {
          description: "EPUB 节号（0 起始整数）、节 href/章节标题，或 PDF 页码（1 起始）。省略时读取当前位置。",
          oneOf: [{ type: "integer" }, { type: "string" }],
        },
        page: {
          type: "integer",
          description: "PDF 页码（1 起始，section 的别名）。",
        },
        start_char: {
          type: "integer",
          minimum: 0,
          description: "起始字符偏移，默认 0。",
        },
        end_char: {
          type: "integer",
          minimum: 1,
          description: "结束字符偏移（不含），单次最多 40000 字符。",
        },
        include_unread: {
          type: "boolean",
          description: "仅在用户明确允许剧透时传 true 以读取未读范围，默认 false。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "grep_book",
    description: "在当前书籍的已读范围内搜索关键词或正则表达式，返回命中的节/页与上下文摘录。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索关键词或正则表达式。",
        },
        regex: {
          type: "boolean",
          description: "是否按正则表达式匹配，默认 false。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "最多返回条数，默认 20。",
        },
        include_unread: {
          type: "boolean",
          description: "仅在用户明确允许剧透时传 true 以搜索未读内容，默认 false。",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "view_page",
    description: "（仅 PDF）将指定页渲染为 PNG 并保存到临时目录，支持通过 region（0~1 比例坐标）局部裁剪放大以查看图表、公式与版式，返回文件路径与尺寸供 read_file 查看。",
    inputSchema: {
      type: "object",
      properties: {
        page: {
          type: "integer",
          minimum: 1,
          description: "1 起始页码，省略时截取当前页。",
        },
        region: {
          type: "object",
          description: "可选局部裁剪区域，坐标为 0~1 比例。",
          properties: {
            x: { type: "number", minimum: 0, maximum: 1 },
            y: { type: "number", minimum: 0, maximum: 1 },
            w: { type: "number", minimum: 0.01, maximum: 1 },
            h: { type: "number", minimum: 0.01, maximum: 1 },
          },
          additionalProperties: false,
        },
        scale: {
          type: "number",
          minimum: 0.5,
          maximum: 4,
          description: "渲染倍率，默认 1.5（局部裁剪默认 2.2）。",
        },
        include_unread: {
          type: "boolean",
          description: "仅在用户明确允许剧透时传 true，默认 false。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_image",
    description: "（仅 EPUB）从 EPUB 归档中提取指定节的内嵌插图或指定 href 图片并落盘到临时目录，返回文件路径与 MIME 类型供 read_file 查看。",
    inputSchema: {
      type: "object",
      properties: {
        section: {
          description: "0 起始节号或 href，省略时使用当前节。",
          oneOf: [{ type: "integer" }, { type: "string" }],
        },
        image_index: {
          type: "integer",
          minimum: 0,
          description: "该节中的第几张图片（0 起始），默认 0。",
        },
        href: {
          type: "string",
          description: "可选，直接指定 EPUB 内图片路径 href。",
        },
        include_unread: {
          type: "boolean",
          description: "仅在用户明确允许剧透时传 true，默认 false。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_annotations",
    description: "读取当前书籍的标注与高亮笔记（含本地待上传与云端已同步），支持按章节名或关键词过滤。",
    inputSchema: {
      type: "object",
      properties: {
        chapter: {
          type: "string",
          description: "按章节名称模糊过滤。",
        },
        query: {
          type: "string",
          description: "按高亮原文或笔记内容模糊过滤。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "最多返回条数，默认 50。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "say",
    description: "把伴读回复推送到 Obsidian「伴读」面板展示给用户。支持 Markdown，并可通过 citations 提供可点击跳转回原文的位置标注。",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "回复给用户的 Markdown 正文。",
        },
        book_id: {
          type: "integer",
          description: "目标书籍 ID；省略时发送到当前活动阅读器书籍。",
        },
        title: {
          type: "string",
          description: "可选小标题。",
        },
        citations: {
          type: "array",
          description: "可选原文定位引用，用户点击后可跳回书内对应位置。",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "按钮显示文本，如「第 12 页」或「第 3 章」。" },
              cfi: { type: "string", description: "EPUB CFI 定位。" },
              page: { type: "integer", minimum: 1, description: "PDF 1 起始页码。" },
              section: { type: "integer", minimum: 0, description: "EPUB 0 起始节号。" },
            },
            required: ["label"],
            additionalProperties: false,
          },
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "append_note",
    description: "把伴读总结、问答或书摘追加写入 Obsidian Vault 的伴读笔记（默认 <folder>/伴读/<bookId> - <书名>.md）。",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "要追加的 Markdown 内容。",
        },
        heading: {
          type: "string",
          description: "可选小节标题，若提供会自动以二级标题写入并附时间戳。",
        },
        book_id: {
          type: "integer",
          description: "目标书籍 ID；省略时使用当前活动阅读器书籍。",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
];

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  const raw = hostHeader.trim().toLowerCase();
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0) return false;
    const host = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return false;
    return host === "::1";
  }
  const parts = raw.split(":");
  if (parts.length > 2) return false;
  if (parts.length === 2 && !/^\d{1,5}$/.test(parts[1])) return false;
  return parts[0] === "127.0.0.1" || parts[0] === "localhost";
}

function safeTokenEqual(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRequestBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", chunk => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => resolve(Buffer.concat(chunks, total).toString("utf8")));
  });
}

function writeJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function listAnnotations(view, args = {}) {
  if (!view || view.closed || !view.book) {
    throw new Error("当前没有打开的书籍。");
  }
  const allMarks = typeof view.marks === "function" ? view.marks() : [];
  const chapterFilter = typeof args.chapter === "string" ? args.chapter.trim().toLowerCase() : "";
  const queryFilter = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const limit = Math.min(200, Math.max(1, Number.isSafeInteger(args.limit) ? args.limit : 50));

  const filtered = allMarks.filter(mark => {
    if (chapterFilter) {
      const label = String(mark.chapterTitle || (mark.pdf ? `第 ${mark.pdf.page + 1} 页` : "")).toLowerCase();
      if (!label.includes(chapterFilter)) return false;
    }
    if (queryFilter) {
      const hay = `${mark.text || ""} ${mark.note || ""}`.toLowerCase();
      if (!hay.includes(queryFilter)) return false;
    }
    return true;
  });

  const items = filtered.slice(0, limit).map(mark => ({
    id: mark.id,
    text: mark.text || "",
    note: mark.note || "",
    color: mark.color || "",
    style: mark.style || "highlight",
    chapterTitle: mark.chapterTitle || (mark.pdf ? `第 ${mark.pdf.page + 1} 页` : ""),
    cfi: mark.cfi || null,
    page: mark.pdf ? mark.pdf.page + 1 : null,
    origin: mark.origin || "BookOrbit",
    date: mark.date || "",
  }));

  return {
    bookId: view.book.id,
    title: view.book.title || "",
    total: allMarks.length,
    matched: filtered.length,
    returned: items.length,
    annotations: items,
  };
}

class CompanionBridge {
  constructor(options = {}) {
    this.port = Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535
      ? options.port
      : DEFAULT_PORT;
    this.token = typeof options.token === "string" && options.token
      ? options.token
      : randomBytes(24).toString("hex");
    this.pluginDir = options.pluginDir || null;
    this.vaultPath = options.vaultPath || null;
    this.getActiveReader = options.getActiveReader || (() => null);
    this.onSay = options.onSay || (async payload => ({ ok: true, id: randomUUID(), bookId: payload.book_id ?? null }));
    this.onAppendNote = options.onAppendNote || (async () => { throw new Error("未配置笔记写入处理器。"); });
    this.onStatusChange = options.onStatusChange || (() => {});

    this.server = null;
    this.sockets = new Set();
    this.sseClients = new Set();
    this.heartbeatTimer = null;
    this.runtimeFile = null;
    this.actualPort = null;
    this.pendingInbox = [];
    this.backends = {
      agy: { online: false, clients: 0, state: "offline", model: "", detail: "", connectedAt: null, updatedAt: null, conversationId: null },
      claude: { online: false, clients: 0, state: "offline", model: "", detail: "", connectedAt: null, updatedAt: null, conversationId: null },
    };
  }

  get baseUrl() {
    return this.actualPort != null ? `http://127.0.0.1:${this.actualPort}` : null;
  }

  get runtimePath() {
    return this.pluginDir ? path.join(this.pluginDir, ".companion-runtime.json") : null;
  }

  async start() {
    if (this.server) return this.getRuntimeInfo();
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(error => {
        if (!res.headersSent) {
          writeJson(res, error.statusCode || 500, { error: error.message || "Internal server error" });
        } else {
          try { res.end(); } catch {}
        }
      });
    });

    server.on("connection", socket => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });

    await new Promise((resolve, reject) => {
      const onError = err => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.port, "127.0.0.1");
    });

    this.server = server;
    const addr = server.address();
    this.actualPort = typeof addr === "object" && addr ? addr.port : this.port;

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.res.write(": ping\n\n");
        } catch {
          this.removeSseClient(client);
        }
      }
    }, 20_000);
    if (typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();

    await this.writeRuntimeFile();
    this.emitStatus();
    return this.getRuntimeInfo();
  }

  getRuntimeInfo() {
    return {
      port: this.actualPort,
      token: this.token,
      pid: process.pid,
      pluginDir: this.pluginDir,
      vaultPath: this.vaultPath,
      startedAt: new Date().toISOString(),
    };
  }

  async writeRuntimeFile() {
    if (!this.pluginDir) return;
    const target = this.runtimePath;
    await fs.mkdir(this.pluginDir, { recursive: true });
    const payload = JSON.stringify(this.getRuntimeInfo(), null, 2) + "\n";
    await fs.writeFile(target, payload, { encoding: "utf8", mode: 0o600 });
    try { await fs.chmod(target, 0o600); } catch {}
    this.runtimeFile = target;
  }

  removeRuntimeFileSync() {
    if (!this.runtimeFile) return;
    const target = this.runtimeFile;
    this.runtimeFile = null;
    try {
      const raw = fsSync.readFileSync(target, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed.token === this.token && parsed.pid === process.pid) {
        fsSync.rmSync(target, { force: true });
      }
    } catch {}
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of [...this.sseClients]) {
      this.removeSseClient(client, false);
      try { client.res.end(); } catch {}
    }
    this.sseClients.clear();

    for (const key of Object.keys(this.backends)) {
      this.backends[key] = {
        online: false,
        clients: 0,
        state: "offline",
        model: "",
        detail: "",
        connectedAt: null,
        updatedAt: Date.now(),
        conversationId: null,
      };
    }

    const server = this.server;
    this.server = null;
    this.actualPort = null;

    for (const socket of [...this.sockets]) {
      try { socket.destroy(); } catch {}
    }
    this.sockets.clear();
    this.removeRuntimeFileSync();

    if (server) {
      await new Promise(resolve => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    this.onStatusChange(this.getStatusSnapshot());
  }

  authenticate(req, parsedUrl) {
    const authHeader = String(req.headers.authorization || "");
    if (authHeader.startsWith("Bearer ")) {
      const candidate = authHeader.slice(7).trim();
      if (safeTokenEqual(this.token, candidate)) return true;
    }
    const queryToken = parsedUrl.searchParams.get("token");
    if (queryToken && safeTokenEqual(this.token, queryToken)) return true;
    return false;
  }

  getStatusSnapshot() {
    const reader = this.getActiveReader();
    const activeBackend = this.backends.agy.online ? "agy" : this.backends.claude.online ? "claude" : null;
    return {
      ok: true,
      running: Boolean(this.server),
      port: this.actualPort,
      backends: {
        agy: { ...this.backends.agy },
        claude: { ...this.backends.claude },
      },
      activeBackend,
      pendingInboxCount: this.pendingInbox.length,
      currentBook: reader && !reader.closed && reader.book ? {
        id: reader.book.id,
        title: reader.book.title || "",
        format: reader.format || "",
      } : null,
    };
  }

  broadcastSse(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...this.sseClients]) {
      try {
        client.res.write(payload);
      } catch {
        this.removeSseClient(client);
      }
    }
  }

  emitStatus() {
    const snapshot = this.getStatusSnapshot();
    this.broadcastSse("status", snapshot);
    this.onStatusChange(snapshot);
  }

  enqueueInbox(entry) {
    const item = {
      id: entry.id || randomUUID(),
      kind: entry.kind || "question",
      book_id: entry.book_id ?? null,
      book_title: entry.book_title || "",
      text: String(entry.text || ""),
      selection: entry.selection || null,
      location: entry.location || null,
      screenshot_path: entry.screenshot_path || null,
      created_at: entry.created_at || new Date().toISOString(),
    };
    this.pendingInbox.push(item);
    if (this.pendingInbox.length > 200) {
      this.pendingInbox.splice(0, this.pendingInbox.length - 200);
    }
    this.broadcastSse("inbox", item);
    return item;
  }

  notifyMessage(message) {
    this.broadcastSse("message", message);
  }

  removeSseClient(client, shouldEmit = true) {
    if (!this.sseClients.has(client)) return;
    this.sseClients.delete(client);
    if (client.clientType === "channel" && VALID_BACKENDS.has(client.backend)) {
      const info = this.backends[client.backend];
      info.clients = Math.max(0, info.clients - 1);
      if (info.clients === 0) {
        info.online = false;
        info.state = "offline";
        info.updatedAt = Date.now();
      }
      if (shouldEmit) this.emitStatus();
    }
  }

  async handleRequest(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      return writeJson(res, 403, { error: "Forbidden host header" });
    }
    const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${this.actualPort || this.port || 80}`);
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin) && !origin.startsWith("app://")) {
      return writeJson(res, 403, { error: "Forbidden origin" });
    }
    if (!this.authenticate(req, parsedUrl)) {
      return writeJson(res, 401, { error: "Unauthorized" });
    }

    const pathname = parsedUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (pathname === "/mcp") {
      if (method === "POST") return this.handleMcpPost(req, res);
      if (method === "DELETE") {
        res.writeHead(200);
        res.end();
        return;
      }
      return writeJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST, DELETE" });
    }

    if (pathname === "/api/events" && method === "GET") {
      return this.handleSse(req, res, parsedUrl);
    }

    if (pathname === "/api/inbox/pending" && method === "GET") {
      return writeJson(res, 200, { items: [...this.pendingInbox] });
    }

    if (pathname === "/api/inbox/ack" && method === "POST") {
      const raw = await readRequestBody(req);
      let body = {};
      if (raw.trim()) {
        try { body = JSON.parse(raw); }
        catch { return writeJson(res, 400, { error: "Invalid JSON body" }); }
      }
      const ids = new Set();
      if (typeof body.id === "string" && body.id) ids.add(body.id);
      if (Array.isArray(body.ids)) {
        for (const id of body.ids) if (typeof id === "string" && id) ids.add(id);
      }
      const acked = [];
      if (ids.size > 0) {
        this.pendingInbox = this.pendingInbox.filter(item => {
          if (ids.has(item.id)) {
            acked.push(item.id);
            return false;
          }
          return true;
        });
      }
      return writeJson(res, 200, { ok: true, acked, remaining: this.pendingInbox.length });
    }

    if (pathname === "/api/context" && method === "GET") {
      const reader = this.getActiveReader();
      return writeJson(res, 200, {
        context: getReadingContext(reader),
        status: this.getStatusSnapshot(),
      });
    }

    if (pathname === "/api/status" && method === "GET") {
      return writeJson(res, 200, this.getStatusSnapshot());
    }

    if (pathname === "/api/companion/status" && method === "POST") {
      const raw = await readRequestBody(req);
      let body = {};
      if (raw.trim()) {
        try { body = JSON.parse(raw); }
        catch { return writeJson(res, 400, { error: "Invalid JSON body" }); }
      }
      const backend = typeof body.backend === "string" ? body.backend.toLowerCase() : "";
      if (!VALID_BACKENDS.has(backend)) {
        return writeJson(res, 400, { error: "Invalid backend; expected 'agy' or 'claude'" });
      }
      const info = this.backends[backend];
      if (typeof body.state === "string" && body.state) info.state = body.state;
      if (typeof body.model === "string") info.model = body.model;
      if (typeof body.detail === "string") info.detail = body.detail;
      if (typeof body.conversationId === "string" || body.conversationId === null) {
        info.conversationId = body.conversationId;
      }
      if (typeof body.online === "boolean") info.online = body.online;
      info.updatedAt = Date.now();
      this.emitStatus();
      return writeJson(res, 200, { ok: true, backend: { ...info } });
    }

    return writeJson(res, 404, { error: "Not Found" });
  }

  handleSse(req, res, parsedUrl) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    const clientType = parsedUrl.searchParams.get("client") || "";
    const backend = (parsedUrl.searchParams.get("backend") || "").toLowerCase();
    const model = parsedUrl.searchParams.get("model") || "";
    const client = { res, clientType, backend };
    this.sseClients.add(client);

    if (clientType === "channel" && VALID_BACKENDS.has(backend)) {
      const info = this.backends[backend];
      info.clients += 1;
      info.online = true;
      if (info.state === "offline" || info.state === "stopped") info.state = "idle";
      if (model) info.model = model;
      info.connectedAt = Date.now();
      info.updatedAt = Date.now();
      this.emitStatus();
    } else {
      try {
        res.write(`event: status\ndata: ${JSON.stringify(this.getStatusSnapshot())}\n\n`);
      } catch {}
    }

    const cleanup = () => this.removeSseClient(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  async handleMcpPost(req, res) {
    const raw = await readRequestBody(req);
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }

    if (Array.isArray(message)) {
      const responses = [];
      for (const item of message) {
        const reply = await this.dispatchJsonRpc(item);
        if (reply !== null) responses.push(reply);
      }
      if (!responses.length) {
        res.writeHead(202);
        res.end();
        return;
      }
      return writeJson(res, 200, responses);
    }

    const reply = await this.dispatchJsonRpc(message);
    if (reply === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    return writeJson(res, 200, reply);
  }

  async dispatchJsonRpc(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id") || msg.id === undefined;
    const { id, method, params } = msg;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      const requestedVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "bookorbit-companion",
            version: "0.1.0",
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (typeof toolName !== "string" || !toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing tool name" },
        };
      }
      try {
        const output = await this.executeTool(toolName, args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            isError: false,
          },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: error.message || String(error) }) }],
            isError: true,
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  async executeTool(name, args) {
    const reader = this.getActiveReader();
    switch (name) {
      case "get_reading_context":
        return getReadingContext(reader);
      case "list_chapters":
        return await listChapters(reader);
      case "read_section":
        return await readSection(reader, args);
      case "grep_book":
        return await grepBook(reader, args);
      case "view_page":
        return await viewPage(reader, args);
      case "get_image":
        return await getImage(reader, args);
      case "list_annotations":
        return listAnnotations(reader, args);
      case "say": {
        if (typeof args.text !== "string" || !args.text.trim()) {
          throw new Error("say 需要非空的 text 参数。");
        }
        const citations = Array.isArray(args.citations)
          ? args.citations
              .filter(c => c && typeof c.label === "string" && c.label.trim())
              .map(c => ({
                label: c.label.trim(),
                cfi: typeof c.cfi === "string" ? c.cfi : null,
                page: Number.isSafeInteger(c.page) && c.page > 0 ? c.page : null,
                section: Number.isSafeInteger(c.section) && c.section >= 0 ? c.section : null,
              }))
          : [];
        const payload = {
          text: args.text,
          title: typeof args.title === "string" ? args.title.trim() : "",
          book_id: Number.isSafeInteger(args.book_id) ? args.book_id : reader?.book?.id ?? null,
          citations,
        };
        const saved = await this.onSay(payload, reader);
        this.notifyMessage({ role: "assistant", ...payload, ...(saved || {}) });
        return { ok: true, ...(saved || {}) };
      }
      case "append_note": {
        if (typeof args.content !== "string" || !args.content.trim()) {
          throw new Error("append_note 需要非空的 content 参数。");
        }
        const payload = {
          content: args.content,
          heading: typeof args.heading === "string" ? args.heading.trim() : "",
          book_id: Number.isSafeInteger(args.book_id) ? args.book_id : reader?.book?.id ?? null,
        };
        return await this.onAppendNote(payload, reader);
      }
      default:
        throw new Error(`未知工具：${name}`);
    }
  }
}

module.exports = {
  DEFAULT_PORT,
  MCP_TOOLS,
  CompanionBridge,
  isLoopbackHostHeader,
  listAnnotations,
};
