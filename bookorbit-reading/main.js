const { ItemView, Menu, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, TFolder, normalizePath, setIcon } = require("obsidian");
const { randomUUID } = require("crypto");
const fs = require("fs").promises;
const path = require("path");
const {
  DEFAULTS,
  BookOrbitApi,
  endpointFrom,
  folderFrom,
  digest,
  secretKey,
  bookFileName,
  formatBytes,
} = require("./core.js");
const { READER, READER_PANEL, ReaderView, ReadingPanel, ReadingStore, disposeEngines } = require("./reader.js");

const VIEW = "bookorbit-library-shelf";
const PAGE_SIZE = 24;
const COVER_CACHE_MAX = 300;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

class CatalogStore {
  constructor(plugin) {
    this.adapter = plugin.app.vault.adapter;
    this.path = normalizePath(plugin.manifest.dir + "/catalog.json");
    const base = this.adapter.getBasePath?.();
    this.absolutePath = base ? path.resolve(base, this.path) : null;
  }

  async load(fallbackSnapshot = null) {
    try {
      if (await this.adapter.exists(this.path)) {
        const parsed = JSON.parse(await this.adapter.read(this.path));
        if (parsed && Array.isArray(parsed.books)) return parsed;
      }
    } catch {
      // Fall back to legacy data.json snapshot if catalog.json is unreadable.
    }
    return fallbackSnapshot;
  }

  async save(snapshot) {
    if (!snapshot) {
      if (await this.adapter.exists(this.path)) await this.adapter.remove(this.path).catch(() => {});
      return;
    }
    const payload = JSON.stringify(snapshot);
    if (this.absolutePath) {
      const next = this.absolutePath + ".part";
      try {
        await fs.writeFile(next, payload, "utf8");
        await fs.rename(next, this.absolutePath);
      } catch (error) {
        await fs.rm(next, { force: true }).catch(() => {});
        throw error;
      }
    } else {
      await this.adapter.write(this.path, payload);
    }
  }
}

class CoverCache {
  constructor(plugin) {
    const base = plugin.app.vault.adapter.getBasePath?.();
    const rel = normalizePath(plugin.manifest.dir + "/covers");
    this.dir = base ? path.resolve(base, rel) : null;
    this.ready = false;
  }

  fileName(book, ext) {
    const version = digest(String(book.coverVersion || "0")).slice(0, 12);
    return `${book.id}-${version}.${ext}`;
  }

  async read(book) {
    if (!this.dir) return null;
    for (const [ext, mime] of [["jpg", "image/jpeg"], ["png", "image/png"], ["webp", "image/webp"]]) {
      const filePath = path.join(this.dir, this.fileName(book, ext));
      try {
        const bytes = await fs.readFile(filePath);
        return { bytes, mime };
      } catch {
        continue;
      }
    }
    return null;
  }

  async write(book, bytes, ext) {
    if (!this.dir) return;
    try {
      if (!this.ready) {
        await fs.mkdir(this.dir, { recursive: true });
        this.ready = true;
      }
      const target = path.join(this.dir, this.fileName(book, ext));
      const tmp = target + "." + randomUUID().slice(0, 8) + ".part";
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, target);
      void this.prune();
    } catch {
      // Disk cover caching is best-effort.
    }
  }

  async prune() {
    if (!this.dir || this.pruning) return;
    this.pruning = true;
    try {
      const names = await fs.readdir(this.dir);
      if (names.length <= COVER_CACHE_MAX) return;
      const stats = await Promise.all(names.map(async name => {
        const full = path.join(this.dir, name);
        const stat = await fs.stat(full).catch(() => null);
        return stat ? { full, mtime: stat.mtimeMs } : null;
      }));
      const valid = stats.filter(Boolean).sort((a, b) => a.mtime - b.mtime);
      const excess = valid.length - COVER_CACHE_MAX;
      for (let i = 0; i < excess; i++) await fs.rm(valid[i].full, { force: true }).catch(() => {});
    } catch {
      // Ignore cleanup failures.
    } finally {
      this.pruning = false;
    }
  }
}

class LocalBooks {
  constructor(vault, folder, endpoint) {
    this.vault = vault;
    this.directory = normalizePath(folder + "/书籍/" + digest(endpoint));
    // Read the earlier version's local folder as well so its books and links keep working.
    this.previousDirectory = normalizePath(folder + "/书籍/" + digest(endpoint + "/opds"));
  }

  ownsPath(filePath) {
    const normalized = normalizePath(filePath);
    return normalized.startsWith(this.directory + "/") || normalized.startsWith(this.previousDirectory + "/");
  }

  async files() {
    const files = new Map();
    for (const directory of [this.directory, this.previousDirectory]) {
      if (!await this.vault.adapter.exists(directory)) continue;
      const contents = await this.vault.adapter.list(directory);
      for (const filePath of contents.files.sort()) {
        const match = /^([1-9]\d*) - (.+)\.(epub|pdf)$/.exec(filePath.split("/").pop());
        if (!match) continue;
        const id = Number(match[1]);
        const item = { path: filePath, title: match[2], format: match[3] };
        const existing = files.get(id);
        if (!existing) {
          files.set(id, { ...item, variants: [item] });
        } else if (!existing.variants.some(v => v.format === item.format)) {
          existing.variants.push(item);
        }
      }
    }
    return files;
  }

  async save(api, book, { edition = book.file, signal, onProgress } = {}) {
    const bytes = await api.download(book, { edition, signal, onProgress });
    api.signal.throwIfAborted();
    signal?.throwIfAborted();
    let current = "";
    for (const part of this.directory.split("/")) {
      current = current ? current + "/" + part : part;
      const existing = this.vault.getAbstractFileByPath(current);
      if (!existing) await this.vault.createFolder(current);
      else if (!(existing instanceof TFolder)) throw new Error(`文件占用了文件夹路径 ${current}。`);
    }
    const target = normalizePath(this.directory + "/" + bookFileName(book, edition));
    const stagedPath = normalizePath(this.directory + "/" + randomUUID() + ".part");
    try {
      const file = await this.vault.createBinary(stagedPath, bytes);
      if (await this.vault.adapter.exists(target)) throw new Error("已有同名文件，请检查书籍文件夹。");
      await this.vault.rename(file, target);
      return { path: target, title: book.title, format: edition.extension };
    } finally {
      const staged = this.vault.getAbstractFileByPath(stagedPath);
      if (staged instanceof TFile) await this.vault.delete(staged);
    }
  }

  async remove(file) {
    const existing = this.vault.getAbstractFileByPath(file.path);
    if (existing instanceof TFile) {
      await this.vault.trash(existing, true);
    } else if (await this.vault.adapter.exists(file.path)) {
      await this.vault.adapter.remove(file.path);
    }
  }
}

function action(parent, label, icon, handler, primary = false) {
  const button = parent.createEl("button", { cls: primary ? "bor-button bor-primary" : "bor-button", attr: { type: "button" } });
  setIcon(button.createSpan({ cls: "bor-icon", attr: { "aria-hidden": "true" } }), icon);
  button.createSpan({ text: label });
  button.addEventListener("click", handler);
  return button;
}

class ShelfView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.query = "";
    this.onlyLocal = Boolean(plugin.shelfPrefs?.onlyLocal);
    this.library = plugin.shelfPrefs?.library || "";
    this.format = plugin.shelfPrefs?.format || "";
    this.sort = plugin.shelfPrefs?.sort || "recent";
    this.page = 0;
    this.covers = new Map();
    this.coverEpoch = -1;
    this.composing = false;
    this.searchTimer = null;
  }

  getViewType() { return VIEW; }
  getDisplayText() { return "BookOrbit 书架"; }
  getIcon() { return "library"; }

  clearCoverMemory() {
    for (const url of this.covers.values()) URL.revokeObjectURL(url);
    this.covers.clear();
  }

  persistPrefs() {
    this.plugin.shelfPrefs = {
      onlyLocal: this.onlyLocal,
      library: this.library,
      format: this.format,
      sort: this.sort,
    };
  }

  async onOpen() {
    this.contentEl.empty();
    this.root = this.contentEl.createDiv({ cls: "bor-shelf" });
    this.root.tabIndex = -1;
    const inner = this.root.createDiv({ cls: "bor-inner" });
    const hero = inner.createEl("header", { cls: "bor-hero" });
    const heroText = hero.createDiv({ cls: "bor-hero-text" });
    const brand = heroText.createDiv({ cls: "bor-brand" });
    setIcon(brand.createSpan({ cls: "bor-icon", attr: { "aria-hidden": "true" } }), "orbit");
    brand.createSpan({ text: "BookOrbit" });
    heroText.createEl("h1", { text: "我的书架" });
    this.meta = heroText.createEl("p", { cls: "bor-meta" });
    this.syncButton = action(hero, "同步书库", "refresh-cw", () => this.plugin.sync(), true);

    const controls = inner.createDiv({ cls: "bor-controls" });
    const top = controls.createDiv({ cls: "bor-toolbar" });
    const group = top.createDiv({ cls: "bor-segments", attr: { role: "group", "aria-label": "书籍范围" } });
    this.allButton = this.segment(group, "全部书籍", false);
    this.localButton = this.segment(group, "已下载", true);
    this.bulkButton = action(top, "批量下载", "download", () => this.plugin.confirmBulk());

    const filters = controls.createDiv({ cls: "bor-filters" });
    const search = filters.createDiv({ cls: "bor-search" });
    setIcon(search.createSpan({ cls: "bor-icon", attr: { "aria-hidden": "true" } }), "search");
    this.search = search.createEl("input", {
      attr: { type: "search", placeholder: "搜索书名、作者或系列", "aria-label": "搜索书名、作者或系列" },
    });
    const scheduleSearch = () => {
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.searchTimer = null;
        this.query = this.search.value;
        this.resetPage();
      }, 180);
    };
    this.search.addEventListener("compositionstart", () => { this.composing = true; });
    this.search.addEventListener("compositionend", () => {
      this.composing = false;
      scheduleSearch();
    });
    this.search.addEventListener("input", () => {
      if (this.composing) return;
      scheduleSearch();
    });
    this.librarySelect = filters.createEl("select", { attr: { "aria-label": "书库筛选" } });
    this.librarySelect.addEventListener("change", () => {
      this.library = this.librarySelect.value;
      this.persistPrefs();
      this.resetPage();
    });
    this.formatSelect = filters.createEl("select", { attr: { "aria-label": "格式筛选" } });
    this.formatSelect.createEl("option", { text: "全部格式", attr: { value: "" } });
    this.formatSelect.createEl("option", { text: "EPUB / KEPUB", attr: { value: "epub" } });
    this.formatSelect.createEl("option", { text: "PDF", attr: { value: "pdf" } });
    this.formatSelect.value = this.format;
    this.formatSelect.addEventListener("change", () => {
      this.format = this.formatSelect.value;
      this.persistPrefs();
      this.resetPage();
    });
    this.sortSelect = filters.createEl("select", { attr: { "aria-label": "排序方式" } });
    this.sortSelect.createEl("option", { text: "最近入库", attr: { value: "recent" } });
    this.sortSelect.createEl("option", { text: "最近阅读", attr: { value: "lastRead" } });
    this.sortSelect.createEl("option", { text: "按书名", attr: { value: "title" } });
    this.sortSelect.createEl("option", { text: "按作者", attr: { value: "author" } });
    this.sortSelect.value = this.sort;
    this.sortSelect.addEventListener("change", () => {
      this.sort = this.sortSelect.value;
      this.persistPrefs();
      this.resetPage();
    });

    const statusBar = inner.createDiv({ cls: "bor-status-bar" });
    this.status = statusBar.createEl("p", { cls: "bor-status", attr: { role: "status" } });
    this.cancelButton = action(statusBar, "取消", "x", () => this.plugin.cancelTask());
    this.cancelButton.classList.add("bor-cancel-button");
    this.cancelButton.hidden = true;

    this.count = inner.createEl("p", { cls: "bor-count", attr: { tabindex: "-1" } });
    this.grid = inner.createDiv({ cls: "bor-grid" });
    this.pager = inner.createDiv({ cls: "bor-pager" });
    this.render();
  }

  async onClose() {
    clearTimeout(this.searchTimer);
    this.coverRequest?.abort();
    this.clearCoverMemory();
    this.root = null;
  }

  segment(parent, text, local) {
    const button = parent.createEl("button", { text, attr: { type: "button", "aria-pressed": "false" } });
    button.addEventListener("click", () => {
      this.onlyLocal = local;
      this.persistPrefs();
      this.resetPage();
    });
    return button;
  }

  resetPage() { this.page = 0; this.render(); }
  focusSearch() { this.search?.focus(); }

  updateStatusText(text, error = false) {
    if (!this.status) return;
    this.status.textContent = text;
    this.status.hidden = !text;
    this.status.classList.toggle("bor-error", error);
  }

  render() {
    if (!this.root) return;
    this.coverRequest?.abort();
    this.coverRequest = new AbortController();
    const plugin = this.plugin;
    if (this.coverEpoch !== plugin.coverEpoch) {
      this.clearCoverMemory();
      this.coverEpoch = plugin.coverEpoch;
    }
    const snapshot = plugin.snapshot;
    const local = plugin.local;
    const entries = snapshot?.books || [];
    const libraries = snapshot?.libraries || [];
    const books = new Map(entries.map(book => [book.id, book]));
    for (const [id, file] of local) {
      if (!books.has(id)) books.set(id, { id, title: file.title, authors: [], format: file.format, addedAt: "", series: "", retained: true });
    }
    const tokens = this.query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    this.meta.textContent = snapshot
      ? `${entries.length} 本书 · ${local.size} 本已下载`
      : local.size ? `${local.size} 本已下载` : "浏览书库、下载书籍并离线阅读";
    const statusText = plugin.status || (snapshot ? "上次同步 " + new Date(snapshot.syncedAt).toLocaleString() : "");
    this.updateStatusText(statusText, plugin.statusError);
    this.cancelButton.hidden = !(plugin.busy && plugin.taskController);
    this.syncButton.disabled = plugin.busy || !plugin.api;
    this.bulkButton.disabled = plugin.busy || !entries.some(book => book.file && !local.has(book.id));
    this.allButton.setAttribute("aria-pressed", String(!this.onlyLocal));
    this.localButton.setAttribute("aria-pressed", String(this.onlyLocal));
    const libraryKey = JSON.stringify(libraries);
    if (this.libraryKey !== libraryKey) {
      this.libraryKey = libraryKey;
      this.librarySelect.empty();
      this.librarySelect.createEl("option", { text: "所有书库", attr: { value: "" } });
      for (const library of libraries) this.librarySelect.createEl("option", { text: library.name, attr: { value: String(library.id) } });
      if (!libraries.some(library => String(library.id) === this.library)) this.library = "";
      this.librarySelect.value = this.library;
    }
    this.librarySelect.hidden = libraries.length < 2;

    const matches = [...books.values()].filter(book => {
      const localEntry = local.get(book.id);
      if (this.onlyLocal && !localEntry) return false;
      if (this.library && String(book.libraryId) !== this.library) return false;
      if (this.format) {
        const hasFormat = (localEntry?.variants || []).some(v => v.format === this.format)
          || (book.editions || []).some(e => e.extension === this.format)
          || (book.file?.extension === this.format)
          || (book.format === this.format)
          || (this.format === "epub" && book.format === "kepub");
        if (!hasFormat) return false;
      }
      const haystack = [book.title, ...book.authors, book.series].join(" ").toLocaleLowerCase();
      return tokens.every(token => haystack.includes(token));
    });
    if (this.sort === "title") {
      matches.sort((a, b) => collator.compare(a.title, b.title));
    } else if (this.sort === "author") {
      matches.sort((a, b) => collator.compare(a.authors[0] || "\uffff", b.authors[0] || "\uffff") || collator.compare(a.title, b.title));
    } else if (this.sort === "lastRead") {
      matches.sort((a, b) => plugin.reading.lastReadAt(plugin.settings, b.id) - plugin.reading.lastReadAt(plugin.settings, a.id));
    }
    this.grid.empty();
    this.pager.empty();
    if (!matches.length) {
      this.count.hidden = true;
      let title = "没有找到书籍";
      let detail = "试试其他关键词，或调整书库/格式筛选。";
      if (!plugin.api && !books.size) {
        title = "连接你的 BookOrbit";
        detail = "在 Obsidian 的 BookOrbit Library 插件设置中保存连接，然后回来同步书库。";
      } else if (!snapshot && !books.size) {
        title = "书架等你来填满";
        detail = "点「同步书库」，从 BookOrbit 读取你的书目。";
      } else if (this.onlyLocal && !local.size) {
        title = "还没有下载的书籍";
        detail = "在「全部书籍」里选择一本书下载。";
      } else if (!books.size) {
        title = "书库里还没有书";
        detail = "确认当前账号或 API Key 有权查看你的书库。";
      }
      const empty = this.grid.createDiv({ cls: "bor-empty" });
      setIcon(empty.createSpan({ cls: "bor-icon", attr: { "aria-hidden": "true" } }), "book-open");
      empty.createEl("h2", { text: title });
      empty.createEl("p", { text: detail });
      return;
    }
    this.count.hidden = false;
    this.count.textContent = `共 ${matches.length} 本`;
    const pageCount = Math.ceil(matches.length / PAGE_SIZE);
    this.page = Math.min(this.page, pageCount - 1);
    const covers = [];
    for (const book of matches.slice(this.page * PAGE_SIZE, (this.page + 1) * PAGE_SIZE)) {
      const cover = this.card(book, local.get(book.id), libraries.find(library => library.id === book.libraryId)?.name);
      if (book.hasCover) covers.push({ book, cover });
    }
    if (pageCount > 1) {
      const previous = action(this.pager, "上一页", "chevron-left", () => this.changePage(-1));
      previous.disabled = this.page === 0;
      this.pager.createSpan({ text: `${this.page + 1} / ${pageCount}` });
      const next = action(this.pager, "下一页", "chevron-right", () => this.changePage(1));
      next.disabled = this.page === pageCount - 1;
    }
    this.fetchCovers(covers, this.coverRequest.signal);
  }

  changePage(direction) {
    this.page += direction;
    this.render();
    this.count.focus({ preventScroll: true });
    this.count.scrollIntoView({ block: "start" });
  }

  openCardMenu(event, book, file) {
    event.preventDefault();
    const menu = new Menu();
    const editions = book.editions || [];
    const distinctFormats = [];
    for (const ed of editions) {
      if (!distinctFormats.some(item => item.extension === ed.extension)) distinctFormats.push(ed);
    }
    if (distinctFormats.length > 1) {
      for (const ed of distinctFormats) {
        menu.addItem(item => item
          .setTitle(`阅读 ${ed.extension.toUpperCase()} 版本`)
          .setIcon("book-open")
          .onClick(() => this.plugin.openReader(book, ed.extension)));
      }
      menu.addSeparator();
      for (const ed of distinctFormats) {
        const downloaded = file?.variants?.some(v => v.format === ed.extension);
        if (!downloaded) {
          menu.addItem(item => item
            .setTitle(`下载 ${ed.extension.toUpperCase()} 到本地`)
            .setIcon("download")
            .setDisabled(this.plugin.busy)
            .onClick(() => this.plugin.activateBook(book, false, ed)));
        }
      }
    } else if (file || book.file) {
      menu.addItem(item => item.setTitle("阅读").setIcon("book-open").onClick(() => this.plugin.openReader(book)));
      if (!file && book.file) {
        menu.addItem(item => item.setTitle("下载到本地").setIcon("download")
          .setDisabled(this.plugin.busy)
          .onClick(() => this.plugin.activateBook(book, false)));
      }
    }
    if (file) {
      const variants = file.variants?.length ? file.variants : [file];
      for (const variant of variants) {
        menu.addItem(item => item
          .setTitle(variants.length > 1 ? `删除本地 ${variant.format.toUpperCase()} 副本` : "删除本地副本")
          .setIcon("trash-2")
          .setDisabled(this.plugin.busy)
          .onClick(() => this.plugin.confirmDeleteLocal(book, variant)));
      }
    }
    if (this.plugin.settings.endpoint && !book.retained) {
      const web = this.plugin.settings.endpoint.replace(/\/api\/v1$/, "");
      menu.addSeparator();
      menu.addItem(item => item.setTitle("在 BookOrbit 网页打开").setIcon("external-link")
        .onClick(() => this.root.ownerDocument.defaultView.open(`${web}/book/${book.id}`, "_blank", "noopener,noreferrer")));
    }
    menu.showAtMouseEvent(event);
  }

  card(book, file, library) {
    const card = this.grid.createEl("article", { cls: "bor-card" });
    card.addEventListener("contextmenu", event => this.openCardMenu(event, book, file));
    const poster = card.createDiv({ cls: "bor-poster tone-" + (book.id % 5) });
    const mock = poster.createDiv({ cls: "bor-faux-cover", attr: { "aria-hidden": "true" } });
    setIcon(mock.createSpan({ cls: "bor-icon" }), "book-open");
    mock.createSpan({ cls: "bor-cover-title", text: book.title });
    if (book.authors.length) mock.createSpan({ cls: "bor-cover-author", text: book.authors[0] });
    if (file) {
      const badge = poster.createSpan({ cls: "bor-saved", text: "已下载" });
      badge.setAttribute("aria-label", "已下载到本地");
    }
    const description = card.createDiv({ cls: "bor-card-info" });
    description.createEl("h2", { text: book.title, attr: { title: book.title } });
    const subtitle = book.authors.join("、") || (book.retained ? "本地保留" : library || book.series);
    if (subtitle) description.createEl("p", { text: subtitle, attr: { title: subtitle } });
    const footer = card.createDiv({ cls: "bor-card-footer" });
    const formats = file?.variants?.length > 1
      ? file.variants.map(v => v.format.toUpperCase()).join("/")
      : (file?.format || book.format || "").toUpperCase();
    if (formats) footer.createSpan({ text: formats, cls: "bor-format" });
    if (file || book.file) {
      if (!file && book.file) {
        const downloading = this.plugin.workingBook === book.id;
        const download = action(footer, downloading ? "下载中" : "下载", "download", () => this.plugin.activateBook(book, false));
        download.classList.add("bor-card-download");
        const label = "下载《" + book.title + "》";
        download.setAttribute("aria-label", label);
        download.title = label;
        download.disabled = this.plugin.busy;
      } else if (file) {
        const remove = action(footer, "删除", "trash-2", () => this.plugin.confirmDeleteLocal(book, file));
        remove.classList.add("bor-card-download", "bor-card-delete");
        const label = "删除《" + book.title + "》的本地副本";
        remove.setAttribute("aria-label", label);
        remove.title = label;
        remove.disabled = this.plugin.busy;
      }
      const read = action(footer, "阅读", "book-open", () => this.plugin.openReader(book));
      read.setAttribute("aria-label", "阅读《" + book.title + "》");
    }
    return poster;
  }

  fetchCovers(covers, signal) {
    if (!covers.length) return;
    const api = this.plugin.api;
    const diskCache = this.plugin.coverCache;
    let cursor = 0;
    const paint = (cover, src) => {
      const image = cover.createEl("img", { cls: "bor-cover-image", attr: { alt: "", decoding: "async" } });
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = src;
    };
    const rememberUrl = (key, bytes, mime) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      this.covers.set(key, url);
      if (this.covers.size > 120) {
        const oldestKey = this.covers.keys().next().value;
        URL.revokeObjectURL(this.covers.get(oldestKey));
        this.covers.delete(oldestKey);
      }
      return url;
    };
    const worker = async () => {
      while (!signal.aborted && cursor < covers.length) {
        const { book, cover } = covers[cursor++];
        const key = `${book.id}:${book.coverVersion}`;
        let url = this.covers.get(key);
        if (!url && diskCache) {
          const cached = await diskCache.read(book);
          if (signal.aborted) return;
          if (cached) url = rememberUrl(key, cached.bytes, cached.mime);
        }
        if (!url && api && !(api.rateLimitUntil > Date.now())) {
          try {
            const { bytes, mime, ext } = await api.thumbnailRaw(book, signal);
            if (signal.aborted) return;
            url = rememberUrl(key, bytes, mime);
            void diskCache?.write(book, bytes, ext);
          } catch {
            continue;
          }
        }
        if (url && !signal.aborted) paint(cover, url);
      }
    };
    for (let i = 0; i < Math.min(4, covers.length); i++) void worker();
  }
}

class ConfirmDownload extends Modal {
  constructor(app, count, proceed) {
    super(app);
    this.setTitle("批量下载");
    this.setContent(`将把 ${count} 本 EPUB 或 PDF 下载到当前仓库。`);
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText("取消").onClick(() => this.close()))
      .addButton(button => button.setButtonText("开始下载").setCta().onClick(() => {
        this.close();
        return proceed();
      }));
  }
}

class ConfirmDeleteLocal extends Modal {
  constructor(app, book, file, proceed) {
    super(app);
    this.setTitle("删除本地副本");
    this.setContent(`将《${book.title}》（${file.format.toUpperCase()}）移至系统回收站？云端书籍和本地标注记录不受影响。`);
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText("取消").onClick(() => this.close()))
      .addButton(button => button.setButtonText("删除本地副本").setWarning().onClick(() => {
        this.close();
        return proceed();
      }));
  }
}

class LibrarySettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    const plugin = this.plugin;
    const draft = { ...plugin.settings, key: "", password: "" };
    new Setting(this.containerEl).setName("BookOrbit 地址")
      .setDesc("填写平时访问 BookOrbit 的完整地址。")
      .addText(input => input.setPlaceholder("https://books.example.com").setValue(draft.endpoint)
        .onChange(value => { draft.endpoint = value; }));
    new Setting(this.containerEl).setName("连接方式")
      .addDropdown(input => input.addOption("key", "API Key").addOption("password", "账号登录")
        .setValue(draft.mode).onChange(value => { draft.mode = value; updateInputs(); }));
    const keyRow = new Setting(this.containerEl).setName("API Key")
      .setDesc("BookOrbit 3.8 起支持。可使用只读 Key，离线下载需要「Download books」权限。");
    const userRow = new Setting(this.containerEl).setName("BookOrbit 用户名")
      .addText(input => input.setValue(draft.username).onChange(value => { draft.username = value; }));
    const passRow = new Setting(this.containerEl).setName("BookOrbit 密码")
      .setDesc("密码仅用于登录。插件保存会话令牌。");
    let keyInput, passInput;
    keyRow.addText(input => {
      input.inputEl.type = "password";
      keyInput = input;
      input.onChange(value => { draft.key = value; });
    });
    passRow.addText(input => {
      input.inputEl.type = "password";
      passInput = input;
      input.onChange(value => { draft.password = value; });
    });
    const updateInputs = () => {
      keyRow.settingEl.style.display = draft.mode === "key" ? "" : "none";
      userRow.settingEl.style.display = passRow.settingEl.style.display = draft.mode === "password" ? "" : "none";
    };
    updateInputs();
    new Setting(this.containerEl).setName("下载文件夹")
      .addText(input => input.setValue(draft.folder).onChange(value => { draft.folder = value; }));
    new Setting(this.containerEl).setName("允许自签名 HTTPS 证书")
      .setDesc("仅当你的自建 BookOrbit 使用内网/自签名证书时开启。")
      .addToggle(toggle => toggle.setValue(Boolean(draft.allowInsecureTls))
        .onChange(value => { draft.allowInsecureTls = value; }));
    new Setting(this.containerEl).setName("连接")
      .addButton(button => button.setButtonText("保存并测试").setCta().onClick(async () => {
        const saved = await plugin.run(() => plugin.configure({ ...draft }), false);
        if (saved) {
          draft.key = draft.password = "";
          keyInput.setValue("");
          passInput.setValue("");
          new Notice("BookOrbit 连接成功，设置已保存。");
        }
      }));

    new Setting(this.containerEl).setName("阅读与标注").setHeading();
    new Setting(this.containerEl).setName("新建标注后自动上传")
      .setDesc("开启后，在阅读器保存新标注时会自动尝试同步到 BookOrbit（需要可写 API Key 或账号登录）。")
      .addToggle(toggle => toggle.setValue(Boolean(plugin.settings.autoUploadMarks))
        .onChange(async value => {
          plugin.settings.autoUploadMarks = value;
          await plugin.saveSettingsOnly();
        }));
    new Setting(this.containerEl).setName("PDF 暗色模式适配")
      .setDesc("在 Obsidian 暗色主题下反转 PDF 页面颜色，减少强光刺眼。")
      .addToggle(toggle => toggle.setValue(Boolean(plugin.settings.pdfDarkMode))
        .onChange(async value => {
          plugin.settings.pdfDarkMode = value;
          await plugin.saveSettingsOnly();
          plugin.updateReaderThemes();
        }));
  }
}

module.exports = class BookOrbitLibrary extends Plugin {
  async onload() {
    this.controller = new AbortController();
    const data = await this.loadData() || {};
    const previous = data.settings || { endpoint: data.endpoint, folder: data.folder };
    this.settings = { ...DEFAULTS, ...Object.fromEntries(Object.entries(previous).filter(([, value]) => value !== undefined)) };
    if (this.settings.endpoint) {
      try { this.settings.endpoint = endpointFrom(this.settings.endpoint); }
      catch { this.settings.endpoint = ""; }
    }
    this.catalogStore = new CatalogStore(this);
    this.coverCache = new CoverCache(this);
    this.snapshot = await this.catalogStore.load(data.snapshot || null);
    if (data.snapshot && this.snapshot === data.snapshot) {
      // Seamlessly migrate legacy snapshot out of data.json into catalog.json.
      void this.catalogStore.save(this.snapshot)
        .then(() => this.saveData({ settings: this.settings }))
        .catch(() => {});
    }
    this.local = new Map();
    this.coverEpoch = 0;
    this.shelfPrefs = { onlyLocal: false, library: "", format: "", sort: "recent" };
    this.api = this.savedApi();
    this.reading = new ReadingStore(this);
    try { await this.reading.load(); }
    catch (error) { this.readingError = "阅读记录无法读取。 " + error.message; }

    this.localReady = this.refreshLocal().catch(error => {
      this.setStatus(error.message, true);
    });
    await this.localReady;

    this.registerView(VIEW, leaf => new ShelfView(leaf, this));
    this.registerView(READER, leaf => new ReaderView(leaf, this));
    this.registerView(READER_PANEL, leaf => new ReadingPanel(leaf, this));

    const workspace = this.app.workspace;
    this.registerEvent(workspace.on("active-leaf-change", leaf => {
      if (leaf?.view instanceof ReaderView) this.setPanelReader(leaf.view);
    }));
    this.registerEvent(workspace.on("css-change", () => this.updateReaderThemes()));

    const maybeRefreshLocal = filePath => {
      if (!this.settings.endpoint) return;
      try {
        if (!this.storage().ownsPath(filePath)) return;
      } catch {
        return;
      }
      clearTimeout(this.localRefreshTimer);
      this.localRefreshTimer = setTimeout(() => {
        this.localRefreshTimer = null;
        void this.refreshLocal().catch(() => {});
      }, 250);
    };
    this.registerEvent(this.app.vault.on("delete", file => maybeRefreshLocal(file.path)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      maybeRefreshLocal(file.path);
      maybeRefreshLocal(oldPath);
    }));

    this.addSettingTab(new LibrarySettings(this.app, this));
    this.addRibbonIcon("library", "打开 BookOrbit 书架", () => this.runOpen());
    this.addCommand({ id: "open-shelf", name: "打开书架", callback: () => this.runOpen() });
    this.addCommand({ id: "sync-shelf", name: "同步书架", callback: () => this.runOpen(() => this.sync()) });
    this.addCommand({ id: "pick-book", name: "搜索书籍", callback: () => this.runOpen(view => view.focusSearch()) });
    this.addCommand({ id: "download-all", name: "批量下载 EPUB 和 PDF", callback: () => this.runOpen(() => this.confirmBulk()) });
    this.addCommand({ id: "reading-panel", name: "阅读器：显示目录与标注", checkCallback: checking => {
      const reader = workspace.getActiveViewOfType(ReaderView) ?? this.panelReader;
      if (!reader || reader.closed) return false;
      if (!checking) void this.openReadingPanel(reader);
      return true;
    } });
    this.addCommand({ id: "reading-search", name: "阅读器：书内搜索", checkCallback: checking => {
      const reader = workspace.getActiveViewOfType(ReaderView) ?? this.panelReader;
      if (!reader || reader.closed || !reader.engine) return false;
      if (!checking) void this.openReadingPanel(reader, "search");
      return true;
    } });
    this.addCommand({ id: "reading-highlight", name: "阅读器：为选中文字添加标注", checkCallback: checking => {
      const reader = workspace.getActiveViewOfType(ReaderView);
      if (!reader?.selected || reader.closed) return false;
      if (!checking) reader.editSelection();
      return true;
    } });
  }

  onunload() {
    clearTimeout(this.localRefreshTimer);
    this.taskController?.abort();
    this.controller.abort();
    this.app.workspace.detachLeavesOfType(READER_PANEL);
    this.app.workspace.detachLeavesOfType(READER);
    this.app.workspace.detachLeavesOfType(VIEW);
    disposeEngines();
  }

  updateReaderThemes() {
    for (const leaf of this.app.workspace.getLeavesOfType(READER)) {
      if (leaf.view instanceof ReaderView) leaf.view.updateTheme();
    }
  }

  saveSettingsOnly() {
    return this.saveData({ settings: this.settings });
  }

  storage(settings = this.settings) {
    return new LocalBooks(this.app.vault, folderFrom(settings.folder, normalizePath), settings.endpoint);
  }

  savedApi() {
    if (!this.settings.endpoint || !this.settings.accountId) return null;
    const key = secretKey(this.settings);
    const secret = this.app.secretStorage.getSecret(key);
    if (!secret) return null;
    const client = new BookOrbitApi(
      this.settings.endpoint,
      this.settings.mode,
      secret,
      this.controller.signal,
      { allowInsecureTls: this.settings.allowInsecureTls },
    );
    client.onRotate = value => {
      if (this.api === client) this.app.secretStorage.setSecret(key, value);
    };
    return client;
  }

  async configure(draft) {
    const endpoint = endpointFrom(draft.endpoint);
    const folder = folderFrom(draft.folder, normalizePath);
    const mode = draft.mode;
    const username = draft.username.trim();
    const allowInsecureTls = Boolean(draft.allowInsecureTls);
    const existing = this.settings.endpoint === endpoint && this.settings.mode === mode
      && Boolean(this.settings.allowInsecureTls) === allowInsecureTls
      && (mode !== "password" || this.settings.username === username) ? this.api : null;
    const supplied = mode === "key" ? draft.key.trim() : draft.password;
    let client = existing;
    if (supplied) {
      client = new BookOrbitApi(endpoint, mode, mode === "key" ? supplied : "", this.controller.signal, { allowInsecureTls });
      if (mode === "password") {
        if (!username) throw new Error("请输入 BookOrbit 用户名。");
        await client.login(username, supplied);
      }
    }
    if (!client) throw new Error(mode === "key" ? "请输入 API Key。" : "请输入 BookOrbit 用户名和密码。");
    const me = await client.json("/auth/me");
    if (!Number.isSafeInteger(me?.id) || me.id < 1) throw new Error("BookOrbit 未返回有效的账号信息。");
    await client.page(0, 1);
    this.controller.signal.throwIfAborted();
    const settings = {
      ...this.settings,
      endpoint,
      mode,
      username: typeof me.username === "string" ? me.username : username,
      accountId: me.id,
      folder,
      allowInsecureTls,
    };
    const key = secretKey(settings);
    const snapshot = existing === client && me.id === this.settings.accountId ? this.snapshot : null;
    const local = await this.storage(settings).files();
    await this.saveData({ settings });
    await this.catalogStore.save(snapshot);
    this.api = client;
    this.app.secretStorage.setSecret(key, client.secret);
    client.onRotate = value => {
      if (this.api === client) this.app.secretStorage.setSecret(key, value);
    };
    this.settings = settings;
    this.snapshot = snapshot;
    this.local = local;
    this.coverEpoch++;
    this.setStatus("");
    return true;
  }

  views() {
    return this.app.workspace.getLeavesOfType(VIEW).map(leaf => leaf.view).filter(view => view instanceof ShelfView);
  }

  render() { for (const view of this.views()) view.render(); }

  setStatus(text, error = false) {
    this.status = text;
    this.statusError = error;
    this.render();
  }

  setProgressText(text) {
    this.status = text;
    this.statusError = false;
    for (const view of this.views()) view.updateStatusText(text, false);
  }

  async refreshLocal() {
    this.local = this.settings.endpoint ? await this.storage().files() : new Map();
    this.render();
  }

  async runOpen(callback) {
    try {
      const workspace = this.app.workspace;
      let leaf = workspace.getLeavesOfType(VIEW)[0];
      if (!leaf) {
        leaf = workspace.getLeaf("tab");
        await leaf.setViewState({ type: VIEW, active: true });
      }
      await workspace.revealLeaf(leaf);
      await this.refreshLocal();
      if (leaf.view instanceof ShelfView) await callback?.(leaf.view);
    } catch (error) {
      if (!this.controller.signal.aborted) new Notice(error.message, 8500);
    }
  }

  cancelTask() {
    if (!this.taskController || this.taskController.signal.aborted) return;
    this.setProgressText("正在取消…");
    this.taskController.abort(new Error("操作已取消。"));
  }

  async run(task, showOnShelf = true) {
    if (this.controller.signal.aborted) return;
    if (this.busy) { new Notice("BookOrbit 正在处理另一个操作。"); return; }
    this.busy = true;
    this.taskController = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, this.taskController.signal]);
    this.render();
    try {
      return await task(signal);
    } catch (error) {
      if (!this.controller.signal.aborted) {
        const cancelled = this.taskController?.signal.aborted;
        if (cancelled) {
          if (showOnShelf) this.setStatus("操作已取消。");
          new Notice("操作已取消。");
        } else {
          if (showOnShelf) this.setStatus(error.message, true);
          new Notice(error.message, 8500);
        }
      }
    } finally {
      this.busy = false;
      this.workingBook = null;
      this.taskController = null;
      this.render();
    }
  }

  connected() {
    if (!this.api) throw new Error("请在插件设置中保存 BookOrbit 连接。");
    return this.api;
  }

  sync() {
    return this.run(async signal => {
      const api = this.connected();
      this.setStatus("正在同步书库…");
      const snapshot = await api.list((count, total) => {
        this.setProgressText(`正在同步书目 ${count} / ${total}`);
      }, signal);
      signal.throwIfAborted();
      await this.catalogStore.save(snapshot);
      await this.saveSettingsOnly();
      this.snapshot = snapshot;
      await this.refreshLocal();
      this.setStatus("");
      new Notice(`已同步 ${snapshot.books.length} 本书。`);
    });
  }

  async openReader(book, preferredFormat = null) {
    if (this.controller.signal.aborted) return;
    try {
      const workspace = this.app.workspace;
      await this.refreshLocal();
      const existing = workspace.getLeavesOfType(READER).find(leaf =>
        leaf.view instanceof ReaderView
        && leaf.view.getState().id === book.id
        && (!preferredFormat || leaf.view.format === preferredFormat)
        && leaf.view.settings === this.settings);
      const leaf = existing || workspace.getLeaf("tab");
      if (!existing) {
        await leaf.setViewState({
          type: READER,
          active: true,
          state: { id: book.id, ...(preferredFormat ? { format: preferredFormat } : {}) },
        });
      }
      await workspace.revealLeaf(leaf);
      if (leaf.view instanceof ReaderView) this.setPanelReader(leaf.view);
    } catch (error) {
      if (!this.controller.signal.aborted) new Notice(error.message, 8500);
    }
  }

  setPanelReader(reader) {
    this.panelReader = reader;
    this.renderReadingPanel();
  }

  renderReadingPanel(reader) {
    if (reader && !this.panelReader && !reader.closed) this.panelReader = reader;
    if (reader && reader !== this.panelReader) return;
    for (const leaf of this.app.workspace.getLeavesOfType(READER_PANEL)) {
      if (leaf.view instanceof ReadingPanel) leaf.view.render(this.panelReader);
    }
  }

  refreshReaderMarks(reader) {
    const workspace = this.app.workspace;
    for (const leaf of workspace.getLeavesOfType(READER)) {
      const view = leaf.view;
      if (view instanceof ReaderView && !view.closed && view.state === reader.state) view.engine?.refreshMarks();
    }
    this.renderReadingPanel();
  }

  async openReadingPanel(reader, side) {
    if (reader.closed || this.controller.signal.aborted) return;
    try {
      if (side) reader.side = side;
      this.setPanelReader(reader);
      const leaf = await this.app.workspace.ensureSideLeaf(READER_PANEL, "right", { active: false, reveal: true });
      if (leaf.view instanceof ReadingPanel) {
        leaf.view.render(this.panelReader, true);
        if (side === "search") leaf.view.focusSearch();
      }
    } catch (error) {
      if (!this.controller.signal.aborted) new Notice(error.message, 8500);
    }
  }

  readerClosed(reader) {
    if (this.panelReader !== reader) return;
    const available = this.app.workspace.getLeavesOfType(READER)
      .map(leaf => leaf.view).find(view => view instanceof ReaderView && !view.closed);
    this.setPanelReader(available ?? null);
  }

  async activateBook(book, open = true, edition = book.file) {
    const existingLocal = this.local.get(book.id);
    const matchingVariant = edition
      ? existingLocal?.variants?.find(v => v.format === edition.extension)
      : existingLocal;
    if (matchingVariant) {
      if (open) await this.openReader(book, matchingVariant.format);
      return;
    }
    return this.run(async signal => {
      const api = this.connected();
      if (!edition) throw new Error("这本书没有可下载的 EPUB 或 PDF。");
      this.workingBook = book.id;
      this.setStatus("正在下载《" + book.title + "》…");
      let lastReport = 0;
      const saved = await this.storage().save(api, book, {
        edition,
        signal,
        onProgress: (received, total) => {
          const now = Date.now();
          if (now - lastReport < 120) return;
          lastReport = now;
          const pct = total ? ` ${Math.min(100, Math.round(received / total * 100))}%` : "";
          const detail = total ? ` (${formatBytes(received)} / ${formatBytes(total)})` : ` (${formatBytes(received)})`;
          this.setProgressText(`正在下载《${book.title}》${pct}${detail}`);
        },
      });
      await this.refreshLocal();
      this.setStatus("已下载《" + book.title + "》");
      if (open) await this.openReader(book, saved.format);
    });
  }

  confirmDeleteLocal(book, file) {
    if (this.busy) { new Notice("BookOrbit 正在处理另一个操作。"); return; }
    new ConfirmDeleteLocal(this.app, book, file, () => this.run(async () => {
      await this.storage().remove(file);
      await this.refreshLocal();
      this.setStatus(`已删除《${book.title}》的本地副本。`);
      new Notice(`已将《${book.title}》的本地副本移至回收站。`);
    })).open();
  }

  confirmBulk() {
    if (this.busy) { new Notice("BookOrbit 正在处理另一个操作。"); return; }
    const snapshot = this.snapshot;
    const pending = snapshot?.books.filter(book => book.file && !this.local.has(book.id)) || [];
    if (!pending.length) { new Notice("当前书架没有待下载的 EPUB 或 PDF。"); return; }
    const settings = this.settings;
    new ConfirmDownload(this.app, pending.length, () => this.run(async signal => {
      if (settings !== this.settings || snapshot !== this.snapshot) throw new Error("书架已更新，请重新选择批量下载。");
      const api = this.connected();
      const storage = this.storage();
      const failures = [];
      let count = 0;
      let cancelled = false;
      for (const [index, book] of pending.entries()) {
        if (signal.aborted) { cancelled = true; break; }
        if (this.local.has(book.id)) continue;
        this.workingBook = book.id;
        this.setProgressText(`正在下载 ${index + 1} / ${pending.length} · ${book.title}`);
        try {
          const saved = await storage.save(api, book, { signal });
          this.local.set(book.id, { ...saved, variants: [saved] });
          count++;
        } catch (error) {
          if (signal.aborted) { cancelled = true; break; }
          failures.push(`《${book.title}》 ${error.message}`);
          if (error.status === 401 || error.status === 403 || error.status === 429) break;
        }
      }
      await this.refreshLocal();
      const message = cancelled
        ? `已取消批量下载，已完成 ${count} 本。`
        : `已下载 ${count} 本` + (failures.length ? `。失败 ${failures.length} 本。 ${failures[0]}` : "。");
      this.setStatus(message, !cancelled && failures.length > 0);
      new Notice(message, failures.length ? 10000 : 4500);
    })).open();
  }
};
