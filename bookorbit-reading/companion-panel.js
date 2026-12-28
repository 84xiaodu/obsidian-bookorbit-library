const { MarkdownRenderer, Notice, TFile, TFolder, normalizePath, setIcon, setTooltip } = require("obsidian");
const fs = require("fs").promises;
const fsSync = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { spawn } = require("child_process");
const { getReadingContext, viewPage } = require("./book-content.js");

function sanitizeFileSegment(text, fallback = "书籍") {
  const clean = String(text || "")
    .normalize("NFC")
    .replace(/[<>:"/\\|?*#^%\[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, "");
  return clean || fallback;
}

function formatTime(iso) {
  try {
    const d = iso ? new Date(iso) : new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  } catch {
    return "";
  }
}

function extractInlineCitations(text, format) {
  const found = [];
  const seen = new Set();
  const str = String(text || "");
  if (format === "pdf") {
    for (const m of str.matchAll(/(?:\[|\(|（)?(?:第\s*(\d+)\s*页|[pP]\.\s*(\d+))(?:\]|\)|）)?/g)) {
      const page = Number(m[1] || m[2]);
      if (!Number.isSafeInteger(page) || page < 1) continue;
      const key = "page:" + page;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ label: `第 ${page} 页`, page });
      if (found.length >= 8) break;
    }
  } else {
    for (const m of str.matchAll(/\[(?:sec|节)[:：]?\s*(\d+)\]/gi)) {
      const section = Number(m[1]);
      if (!Number.isSafeInteger(section) || section < 0) continue;
      const key = "sec:" + section;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ label: `第 ${section + 1} 节`, section });
      if (found.length >= 8) break;
    }
  }
  return found;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 1500);
      if (typeof timer.unref === "function") timer.unref();
    }
  } catch {}
}

class CompanionChatStore {
  constructor(plugin) {
    this.plugin = plugin;
    this.adapter = plugin.app.vault.adapter;
    this.relDir = normalizePath(plugin.manifest.dir + "/companion-chats");
    const base = this.adapter.getBasePath?.();
    this.absDir = base ? path.resolve(base, this.relDir) : null;
    this.cache = new Map();
    this.queues = new Map();
  }

  fileKey(bookId) {
    return String(bookId ?? "general").replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  async load(bookId) {
    const key = this.fileKey(bookId);
    if (this.cache.has(key)) return this.cache.get(key);
    let messages = [];
    try {
      if (this.absDir) {
        const raw = await fs.readFile(path.join(this.absDir, `${key}.json`), "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.messages)) messages = parsed.messages;
        else if (Array.isArray(parsed)) messages = parsed;
      } else {
        const rel = normalizePath(`${this.relDir}/${key}.json`);
        if (await this.adapter.exists(rel)) {
          const parsed = JSON.parse(await this.adapter.read(rel));
          if (Array.isArray(parsed?.messages)) messages = parsed.messages;
          else if (Array.isArray(parsed)) messages = parsed;
        }
      }
    } catch {}
    this.cache.set(key, messages);
    return messages;
  }

  getCached(bookId) {
    return this.cache.get(this.fileKey(bookId)) || null;
  }

  async append(bookId, message) {
    const list = await this.load(bookId);
    list.push(message);
    if (list.length > 300) list.splice(0, list.length - 300);
    await this.save(bookId, list);
    return message;
  }

  async clear(bookId) {
    const key = this.fileKey(bookId);
    this.cache.set(key, []);
    await this.save(bookId, []);
  }

  save(bookId, messages) {
    const key = this.fileKey(bookId);
    const prev = this.queues.get(key) || Promise.resolve();
    const task = prev.catch(() => {}).then(async () => {
      const payload = JSON.stringify({ version: 1, bookId, updatedAt: new Date().toISOString(), messages }, null, 2);
      if (this.absDir) {
        await fs.mkdir(this.absDir, { recursive: true });
        const target = path.join(this.absDir, `${key}.json`);
        const tmp = target + ".part";
        await fs.writeFile(tmp, payload, "utf8");
        await fs.rename(tmp, target);
      } else {
        if (!await this.adapter.exists(this.relDir)) {
          await this.adapter.mkdir(this.relDir);
        }
        await this.adapter.write(normalizePath(`${this.relDir}/${key}.json`), payload);
      }
    });
    this.queues.set(key, task);
    return task;
  }
}

class CompanionController {
  constructor(plugin) {
    this.plugin = plugin;
    this.store = new CompanionChatStore(plugin);
    this.child = null;
    this.childBackend = null;
    this.logs = [];
    this.drafts = new Map();
    this.lastStatus = null;
  }

  getVaultPath() {
    return this.plugin.app.vault.adapter.getBasePath?.() || null;
  }

  getPluginDir() {
    const base = this.getVaultPath();
    if (!base || !this.plugin.manifest?.dir) return null;
    return path.resolve(base, this.plugin.manifest.dir);
  }

  getNotesFolder() {
    const custom = String(this.plugin.settings?.companionNotesFolder || "").trim();
    if (custom) return normalizePath(custom.replace(/\\/g, "/"));
    const base = String(this.plugin.settings?.folder || "BookOrbit").trim() || "BookOrbit";
    return normalizePath(base + "/伴读");
  }

  async ensureVaultFolder(folderPath) {
    const vault = this.plugin.app.vault;
    let current = "";
    for (const part of normalizePath(folderPath).split("/")) {
      if (!part) continue;
      current = current ? current + "/" + part : part;
      const existing = vault.getAbstractFileByPath(current);
      if (!existing) await vault.createFolder(current);
      else if (!(existing instanceof TFolder)) throw new Error(`路径已被同名文件占用：${current}`);
    }
  }

  resolveBookInfo(bookId, reader) {
    if (reader && !reader.closed && reader.book && (bookId == null || reader.book.id === bookId)) {
      return reader.book;
    }
    if (bookId != null) {
      const fromSnapshot = this.plugin.snapshot?.books?.find(b => b.id === bookId);
      if (fromSnapshot) return fromSnapshot;
      const fromLocal = this.plugin.local?.get(bookId);
      if (fromLocal) return { id: bookId, title: fromLocal.title };
      return { id: bookId, title: `书籍 ${bookId}` };
    }
    if (reader?.book) return reader.book;
    return null;
  }

  async appendNote(payload, reader) {
    const book = this.resolveBookInfo(payload.book_id, reader);
    if (!book) throw new Error("无法确定目标书籍，请先打开一本书或提供 book_id。");
    const folder = this.getNotesFolder();
    await this.ensureVaultFolder(folder);
    const fileName = `${book.id} - ${sanitizeFileSegment(book.title)}.md`;
    const filePath = normalizePath(`${folder}/${fileName}`);
    const stamp = new Date().toLocaleString();
    const blockLines = [];
    if (payload.heading) {
      blockLines.push(`## ${payload.heading}（${stamp}）`, "");
    } else {
      blockLines.push(`### 伴读笔记（${stamp}）`, "");
    }
    blockLines.push(payload.content.trim(), "");
    const addition = blockLines.join("\n");

    const vault = this.plugin.app.vault;
    let file = vault.getAbstractFileByPath(filePath);
    if (!file) {
      const initial = `# ${book.title} · 伴读笔记\n\n${addition}`;
      file = await vault.create(filePath, initial);
    } else {
      if (!(file instanceof TFile)) throw new Error(`笔记路径被文件夹占用：${filePath}`);
      await vault.process(file, original => original.trimEnd() + "\n\n" + addition);
    }
    return { ok: true, path: filePath, bytesAppended: Buffer.byteLength(addition, "utf8") };
  }

  async exportChat(reader) {
    if (!reader?.book) throw new Error("请先打开一本书再导出对话。");
    const messages = await this.store.load(reader.book.id);
    if (!messages.length) throw new Error("当前书籍还没有伴读对话记录。");
    const folder = this.getNotesFolder();
    await this.ensureVaultFolder(folder);
    const fileName = `${reader.book.id} - ${sanitizeFileSegment(reader.book.title)} - 对话.md`;
    const filePath = normalizePath(`${folder}/${fileName}`);
    const lines = [
      `# ${reader.book.title} · 伴读对话记录`,
      "",
      `> 导出时间：${new Date().toLocaleString()}`,
      "",
    ];
    for (const msg of messages) {
      const who = msg.role === "user" ? "我" : msg.role === "assistant" ? "伴读" : "系统";
      const time = msg.createdAt ? `（${new Date(msg.createdAt).toLocaleString()}）` : "";
      lines.push(`## ${who}${time}`, "");
      if (msg.quote?.text) {
        lines.push(...String(msg.quote.text).split(/\r?\n/).map(line => `> ${line}`), "");
      }
      if (msg.title) lines.push(`**${msg.title}**`, "");
      lines.push(String(msg.text || "").trim(), "");
      if (Array.isArray(msg.citations) && msg.citations.length) {
        lines.push(`位置参考：${msg.citations.map(c => c.label).join(" · ")}`, "");
      }
    }
    const content = lines.join("\n").trimEnd() + "\n";
    const vault = this.plugin.app.vault;
    let file = vault.getAbstractFileByPath(filePath);
    if (!file) file = await vault.create(filePath, content);
    else {
      if (!(file instanceof TFile)) throw new Error(`目标路径被文件夹占用：${filePath}`);
      await vault.modify(file, content);
    }
    await this.plugin.app.workspace.getLeaf("tab").openFile(file);
    new Notice(`已导出伴读对话到 ${filePath}`);
    return filePath;
  }

  async ask(reader, { text, selection = null, includeScreenshot = false, kind = "question" } = {}) {
    if (!reader || reader.closed || !reader.book) {
      throw new Error("请先打开一本书后再向伴读提问。");
    }
    const trimmed = String(text || "").trim();
    if (!trimmed) return;
    if (!this.plugin.bridge?.server) {
      throw new Error("伴读本地服务未启动，请检查插件设置中的「启用伴读服务」。");
    }

    let screenshotPath = null;
    if (includeScreenshot && reader.format === "pdf" && reader.engine) {
      try {
        const rendered = await viewPage(reader, {});
        if (!rendered.blocked && rendered.path) screenshotPath = rendered.path;
      } catch (error) {
        new Notice("当前页截图失败，将仅发送文字提问：" + error.message, 5000);
      }
    }

    const ctx = getReadingContext(reader);
    const message = {
      id: randomUUID(),
      role: "user",
      text: trimmed,
      quote: selection ? {
        text: selection.text || "",
        chapterTitle: selection.chapterTitle || "",
        cfi: selection.cfi || null,
        page: selection.pdf ? selection.pdf.page + 1 : null,
      } : null,
      location: ctx.open ? ctx.location : null,
      screenshotPath,
      createdAt: new Date().toISOString(),
    };
    await this.store.append(reader.book.id, message);

    this.plugin.bridge.enqueueInbox({
      id: message.id,
      kind,
      book_id: reader.book.id,
      book_title: reader.book.title || "",
      text: trimmed,
      selection: message.quote,
      location: message.location,
      screenshot_path: screenshotPath,
      created_at: message.createdAt,
    });

    this.plugin.renderReadingPanel?.(reader);
    return message;
  }

  async receiveSay(payload, reader) {
    const bookId = payload.book_id ?? reader?.book?.id ?? "general";
    const message = {
      id: randomUUID(),
      role: "assistant",
      title: payload.title || "",
      text: payload.text,
      citations: Array.isArray(payload.citations) ? payload.citations : [],
      createdAt: new Date().toISOString(),
    };
    await this.store.append(bookId, message);
    this.plugin.renderReadingPanel?.();
    return { messageId: message.id, bookId };
  }

  onBridgeStatus(snapshot) {
    this.lastStatus = snapshot;
    this.plugin.renderReadingPanel?.();
  }

  getDraft(bookId) {
    const key = String(bookId ?? "general");
    if (!this.drafts.has(key)) {
      this.drafts.set(key, { text: "", includeScreenshot: false });
    }
    return this.drafts.get(key);
  }

  resolveRunnerPath() {
    const pluginDir = this.getPluginDir();
    const candidates = [];
    if (pluginDir) {
      candidates.push(path.join(pluginDir, "companion", "runner.mjs"));
      candidates.push(path.join(pluginDir, "runner.mjs"));
    }
    for (const candidate of candidates) {
      if (fsSync.existsSync(candidate)) return candidate;
    }
    return null;
  }

  get isRunnerSpawned() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async startRunner() {
    if (this.isRunnerSpawned) return;
    if (!this.plugin.bridge?.server) {
      await this.plugin.ensureCompanionBridge?.();
    }
    const bridge = this.plugin.bridge;
    if (!bridge?.server) {
      throw new Error("伴读本地服务未运行，无法启动伴读后端。");
    }
    const runnerPath = this.resolveRunnerPath();
    if (!runnerPath) {
      throw new Error("未在插件目录下找到 companion/runner.mjs。请确认 companion/ 目录已一同放入插件文件夹，或在终端手动运行 runner.mjs。");
    }

    const settings = this.plugin.settings;
    const backend = settings.companionBackend === "claude" ? "claude" : "agy";
    const args = [runnerPath, "--backend", backend];
    if (bridge.runtimePath) {
      args.push("--runtime", bridge.runtimePath);
    } else {
      args.push("--url", bridge.baseUrl, "--token", bridge.token);
    }
    if (settings.companionModel?.trim()) {
      args.push("--model", settings.companionModel.trim());
    }
    if (settings.companionAgyWorkspace?.trim()) {
      args.push("--workspace", settings.companionAgyWorkspace.trim());
    }
    if (settings.companionAgyPath?.trim()) {
      args.push("--agy-bin", settings.companionAgyPath.trim());
    }
    if (settings.companionClaudePath?.trim()) {
      args.push("--claude-bin", settings.companionClaudePath.trim());
    }

    if (backend === "claude") {
      args.push("--dry-run");
      const cmdHint = `node ${JSON.stringify(runnerPath)} --backend claude` + (bridge.runtimePath ? ` --runtime ${JSON.stringify(bridge.runtimePath)}` : "");
      try {
        await new Promise((resolve, reject) => {
          const prep = spawn("node", args, { cwd: this.getPluginDir() || undefined, stdio: "ignore", windowsHide: true });
          prep.on("error", reject);
          prep.on("exit", code => (code === 0 ? resolve() : reject(new Error(`退出码 ${code}`))));
        });
      } catch {}
      try { await navigator.clipboard?.writeText?.(cmdHint); } catch {}
      new Notice(`Claude Code 需在终端交互运行；已生成 .mcp.json 并将启动命令复制到剪贴板：${cmdHint}`, 10000);
      return;
    }

    const env = { ...process.env };
    if (settings.companionAgyPath?.trim()) env.BOOKORBIT_AGY_BIN = settings.companionAgyPath.trim();
    if (settings.companionClaudePath?.trim()) env.BOOKORBIT_CLAUDE_BIN = settings.companionClaudePath.trim();

    const spawnNode = (command, spawnEnv) => spawn(command, args, {
      cwd: this.getPluginDir() || undefined,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let child;
    try {
      child = spawnNode("node", env);
    } catch {
      child = spawnNode(process.execPath, { ...env, ELECTRON_RUN_AS_NODE: "1" });
    }

    this.child = child;
    this.childBackend = backend;
    this.logs = [];

    const pushLog = chunk => {
      const line = chunk.toString("utf8").trim();
      if (!line) return;
      this.logs.push(line);
      if (this.logs.length > 50) this.logs.shift();
    };
    child.stdout?.on("data", pushLog);
    child.stderr?.on("data", pushLog);
    child.on("error", err => {
      if (err.code === "ENOENT" && child.spawnfile === "node") {
        this.child = null;
        try {
          const fallback = spawnNode(process.execPath, { ...env, ELECTRON_RUN_AS_NODE: "1" });
          this.attachChildListeners(fallback, backend);
          return;
        } catch (fallbackErr) {
          new Notice("启动伴读进程失败：" + fallbackErr.message, 8000);
        }
      } else {
        new Notice("伴读进程异常：" + err.message, 8000);
      }
      this.child = null;
      this.plugin.renderReadingPanel?.();
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        if (code && code !== 0 && !signal) {
          const tail = this.logs.at(-1) || `退出码 ${code}`;
          new Notice(`伴读进程已退出：${tail}`, 7000);
        }
        this.plugin.renderReadingPanel?.();
      }
    });

    this.plugin.renderReadingPanel?.();
    new Notice(`正在启动 ${backend} 伴读后端…`);
  }

  attachChildListeners(child, backend) {
    this.child = child;
    this.childBackend = backend;
    child.stdout?.on("data", chunk => {
      const line = chunk.toString("utf8").trim();
      if (line) { this.logs.push(line); if (this.logs.length > 50) this.logs.shift(); }
    });
    child.stderr?.on("data", chunk => {
      const line = chunk.toString("utf8").trim();
      if (line) { this.logs.push(line); if (this.logs.length > 50) this.logs.shift(); }
    });
    child.on("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.plugin.renderReadingPanel?.();
      }
    });
    this.plugin.renderReadingPanel?.();
  }

  stopRunner() {
    if (this.child) {
      const target = this.child;
      this.child = null;
      killProcessTree(target);
      this.plugin.renderReadingPanel?.();
    }
  }

  stop() {
    this.stopRunner();
  }
}

function smallIconButton(parent, label, icon, handler) {
  const control = parent.createEl("button", {
    cls: "clickable-icon bor-reader-icon",
    attr: { type: "button", "aria-label": label },
  });
  setIcon(control, icon);
  setTooltip(control, label);
  control.addEventListener("click", handler);
  return control;
}

function renderCompanionTab(panel, container, reader) {
  const plugin = panel.plugin;
  const controller = plugin.companion;
  const ownerDoc = container.ownerDocument;
  const activeEl = ownerDoc?.activeElement;
  const hadInputFocus = Boolean(activeEl && container.contains(activeEl) && activeEl.classList?.contains("bor-companion-input"));
  const selectionStart = hadInputFocus ? activeEl.selectionStart : null;
  const selectionEnd = hadInputFocus ? activeEl.selectionEnd : null;
  container.empty();
  if (!controller || !reader?.book) {
    container.createEl("p", { cls: "bor-panel-muted", text: "打开一本书后即可使用伴读。" });
    return;
  }

  const wrap = container.createDiv({ cls: "bor-companion" });
  const settings = plugin.settings || {};
  const preferredBackend = settings.companionBackend === "claude" ? "claude" : "agy";
  const statusSnapshot = plugin.bridge?.getStatusSnapshot?.() || controller.lastStatus;
  const agyInfo = statusSnapshot?.backends?.agy;
  const claudeInfo = statusSnapshot?.backends?.claude;
  const activeBackend = agyInfo?.online ? "agy" : claudeInfo?.online ? "claude" : preferredBackend;
  const activeInfo = activeBackend === "claude" ? claudeInfo : agyInfo;
  const isOnline = Boolean(activeInfo?.online);
  const state = activeInfo?.state || (isOnline ? "idle" : "offline");
  const modelName = activeInfo?.model || settings.companionModel || "";

  // 1. Top Status Bar
  const statusBar = wrap.createDiv({ cls: "bor-companion-bar" });
  const statusLeft = statusBar.createDiv({ cls: "bor-companion-status" });
  const dot = statusLeft.createSpan({
    cls: "bor-companion-dot " + (state === "thinking" ? "is-busy" : isOnline ? "is-online" : "is-offline"),
  });
  dot.setAttribute("aria-hidden", "true");
  const stateLabel = state === "thinking" ? "思考中" : state === "error" ? "异常" : isOnline ? "在线" : "离线";
  statusLeft.createSpan({ cls: "bor-companion-backend", text: `${activeBackend} · ${stateLabel}` });
  if (modelName) {
    statusLeft.createSpan({ cls: "bor-companion-pill", text: modelName });
  }
  if (settings.companionSpoilerGuard !== false) {
    statusLeft.createSpan({ cls: "bor-companion-pill is-guard", text: "防剧透" });
  }

  const statusActions = statusBar.createDiv({ cls: "bor-companion-bar-actions" });
  const running = controller.isRunnerSpawned;
  const toggleBtn = statusActions.createEl("button", {
    cls: "bor-companion-toggle",
    text: running ? "停止伴读" : "启动伴读",
    attr: { type: "button" },
  });
  toggleBtn.addEventListener("click", () => {
    if (controller.isRunnerSpawned) {
      controller.stopRunner();
      new Notice("已停止伴读进程。");
    } else {
      void controller.startRunner().catch(error => new Notice(error.message, 8500));
    }
  });
  smallIconButton(statusActions, "导出对话到 Vault", "file-output", () => {
    void controller.exportChat(reader).catch(error => new Notice(error.message, 7500));
  });
  smallIconButton(statusActions, "清空当前书对话", "trash-2", () => {
    void controller.store.clear(reader.book.id).then(() => plugin.renderReadingPanel?.(reader));
  });

  // 2. Message Stream
  const feed = wrap.createDiv({ cls: "bor-companion-feed" });
  const cached = controller.store.getCached(reader.book.id);
  const renderMessages = messages => {
    feed.empty();
    if (!messages.length) {
      const empty = feed.createDiv({ cls: "bor-companion-empty" });
      empty.createEl("p", { text: "选中正文点击「问伴读」，或在下方输入问题开始与 AI 伴读。" });
      if (!isOnline) {
        const port = plugin.bridge?.actualPort ?? settings.companionPort ?? 18848;
        empty.createEl("p", {
          cls: "bor-companion-hint",
          text: `伴读后端当前离线（本地服务端口 ${port}）。可点上方「启动伴读」，或在终端运行 companion/runner.mjs。`,
        });
      }
      return;
    }

    for (const msg of messages) {
      const item = feed.createEl("article", {
        cls: `bor-companion-msg is-${msg.role || "assistant"}`,
      });
      const header = item.createDiv({ cls: "bor-companion-msg-head" });
      header.createSpan({ text: msg.role === "user" ? "我" : msg.role === "assistant" ? "伴读" : "系统" });
      if (msg.createdAt) header.createSpan({ cls: "bor-companion-time", text: formatTime(msg.createdAt) });

      if (msg.quote?.text) {
        const quote = item.createEl("blockquote", { cls: "bor-companion-quote" });
        const preview = msg.quote.text.length > 200 ? msg.quote.text.slice(0, 200) + "…" : msg.quote.text;
        quote.createSpan({ text: preview });
        if (msg.quote.cfi || msg.quote.page) {
          const jump = quote.createEl("button", {
            cls: "bor-companion-cite",
            text: msg.quote.chapterTitle || (msg.quote.page ? `第 ${msg.quote.page} 页` : "跳回原文"),
            attr: { type: "button" },
          });
          jump.addEventListener("click", () => reader.jumpToLocation?.({ cfi: msg.quote.cfi, page: msg.quote.page }));
        }
      }

      if (msg.title) {
        item.createEl("div", { cls: "bor-companion-msg-title", text: msg.title });
      }

      const body = item.createDiv({ cls: "bor-companion-msg-body markdown-rendered" });
      if (MarkdownRenderer?.render && msg.role === "assistant") {
        void MarkdownRenderer.render(plugin.app, String(msg.text || ""), body, "", panel).catch(() => {
          body.setText(String(msg.text || ""));
        });
      } else {
        body.setText(String(msg.text || ""));
      }

      if (msg.screenshotPath) {
        item.createDiv({ cls: "bor-companion-attachment", text: "已附带当前页截图" });
      }

      const explicitCites = Array.isArray(msg.citations) ? msg.citations : [];
      const mergedCites = explicitCites.length
        ? explicitCites
        : (msg.role === "assistant" ? extractInlineCitations(msg.text, reader.format) : []);
      if (mergedCites.length) {
        const cites = item.createDiv({ cls: "bor-companion-cites" });
        for (const cite of mergedCites) {
          const btn = cites.createEl("button", {
            cls: "bor-companion-cite",
            text: cite.label,
            attr: { type: "button" },
          });
          btn.addEventListener("click", () => reader.jumpToLocation?.(cite));
        }
      }
    }
    feed.scrollTop = feed.scrollHeight;
  };

  if (cached) {
    renderMessages(cached);
  } else {
    feed.createEl("p", { cls: "bor-panel-muted", text: "正在加载对话记录…" });
    void controller.store.load(reader.book.id).then(msgs => {
      if (panel.reader === reader && reader.side === "companion") renderMessages(msgs);
    });
  }

  // 3. Input / Composer Area
  const composer = wrap.createDiv({ cls: "bor-companion-composer" });
  const quickRow = composer.createDiv({ cls: "bor-companion-quick" });
  const draft = controller.getDraft(reader.book.id);

  const sendQuestion = async (questionText, kind = "question") => {
    const clean = String(questionText || "").trim();
    if (!clean) return;
    try {
      draft.text = "";
      if (input) input.value = "";
      await controller.ask(reader, {
        text: clean,
        includeScreenshot: reader.format === "pdf" && Boolean(draft.includeScreenshot),
        kind,
      });
    } catch (error) {
      new Notice(error.message, 8000);
    }
  };

  const sumLabel = reader.format === "pdf" ? "总结当前页" : "总结当前节";
  const sumBtn = quickRow.createEl("button", { cls: "bor-companion-chip", text: sumLabel, attr: { type: "button" } });
  sumBtn.addEventListener("click", () => void sendQuestion(`请结合原文${sumLabel}的核心要点，不要剧透后面的内容。`, "summary"));

  const outlineBtn = quickRow.createEl("button", { cls: "bor-companion-chip", text: "梳理脉络", attr: { type: "button" } });
  outlineBtn.addEventListener("click", () => void sendQuestion("请基于我目前已读到的位置，梳理前面章节的关键人物、概念与脉络（严守防剧透）。", "recap"));

  if (reader.format === "pdf") {
    const shotLabel = composer.createEl("label", { cls: "bor-companion-shot" });
    const shotCheck = shotLabel.createEl("input", { attr: { type: "checkbox" } });
    shotCheck.checked = Boolean(draft.includeScreenshot);
    shotCheck.addEventListener("change", () => { draft.includeScreenshot = shotCheck.checked; });
    shotLabel.createSpan({ text: "附带当前页截图" });
  }

  const inputRow = composer.createDiv({ cls: "bor-companion-input-row" });
  const input = inputRow.createEl("textarea", {
    cls: "bor-companion-input",
    attr: {
      rows: "2",
      placeholder: "输入问题，Enter 发送，Shift+Enter 换行…",
      "aria-label": "向伴读提问",
    },
  });
  input.value = draft.text || "";
  input.addEventListener("input", () => { draft.text = input.value; });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void sendQuestion(input.value);
    }
  });

  const sendBtn = inputRow.createEl("button", {
    cls: "bor-companion-send mod-cta",
    text: "发送",
    attr: { type: "button" },
  });
  sendBtn.addEventListener("click", () => void sendQuestion(input.value));

  if (hadInputFocus) {
    input.focus({ preventScroll: true });
    if (selectionStart != null && selectionEnd != null) {
      try { input.setSelectionRange(selectionStart, selectionEnd); } catch {}
    }
  }
}

module.exports = {
  CompanionChatStore,
  CompanionController,
  renderCompanionTab,
  sanitizeFileSegment,
  extractInlineCitations,
};
