const http = require("http");
const https = require("https");
const zlib = require("zlib");
const { createHash } = require("crypto");

const API_PATH = "/api/v1";
const DEFAULTS = {
  endpoint: "",
  mode: "key",
  username: "",
  accountId: null,
  folder: "BookOrbit",
  allowInsecureTls: false,
  autoUploadMarks: false,
  pdfDarkMode: false,
};
const FORMATS = ["epub", "kepub", "pdf"];
const BOOK_LIMIT = 256 * 1024 * 1024;
const COLORS = {
  yellow: "#FACC15",
  green: "#4ADE80",
  blue: "#60A5FA",
  pink: "#F472B6",
  purple: "#A78BFA",
  orange: "#FB923C",
};
const COLOR_LABELS = {
  yellow: "黄",
  green: "绿",
  blue: "蓝",
  pink: "粉",
  purple: "紫",
  orange: "橙",
};
const STYLES = {
  highlight: "高亮",
  underline: "下划线",
  strikethrough: "删除线",
  squiggly: "波浪线",
};
const MIME_TO_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
const EXPORT_START = "<!-- bookorbit-annotations:start -->";
const EXPORT_END = "<!-- bookorbit-annotations:end -->";

function endpointFrom(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new Error("请输入完整的 BookOrbit 地址。");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("地址须使用 HTTP 或 HTTPS，且不能含账号、查询参数或片段。");
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  // Older settings saved the catalog URL. Normalize it before constructing REST routes.
  if (pathname.endsWith(API_PATH + "/opds")) pathname = pathname.slice(0, -5);
  url.pathname = pathname.endsWith(API_PATH) ? pathname : pathname + API_PATH;
  return url.href;
}

function normalizePathSafe(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

function folderFrom(value, normalizer = normalizePathSafe) {
  const parts = String(value ?? "").trim().replace(/\\/g, "/").split("/");
  if (parts.some(part => !part || part.startsWith(".") || /[<>:"|?*#^%\[\]\u0000-\u001f]/.test(part)
      || /[. ]$/.test(part) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))) {
    throw new Error("请输入仓库内的文件夹路径，例如 BookOrbit 或 阅读/BookOrbit。");
  }
  return normalizer(parts.join("/"));
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function secretKey(settings) {
  return "bookorbit-shelf-" + digest(JSON.stringify([settings.endpoint, settings.mode, settings.accountId]));
}

function safeTitleSegment(title, maxLen = 80) {
  const raw = String(title ?? "").normalize("NFC")
    .replace(/[<>:"/\\|?*#^%\[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
  const wellFormed = typeof raw.toWellFormed === "function" ? raw.toWellFormed() : raw;
  return wellFormed.replace(/[. ]+$/, "");
}

function bookFileName(book, edition = book.file) {
  const title = safeTitleSegment(book.title, 80);
  return `${book.id} - ${title || "书籍"}.${edition.extension}`;
}

function exportNoteName(book, compatible = false) {
  const title = safeTitleSegment(book.title, 72) || `书籍 ${book.id}`;
  return `${title} (${book.id})${compatible ? " - Annotator" : ""}.md`;
}

function legacyExportNoteName(book, settings, compatible = false) {
  const account = createHash("sha256")
    .update(JSON.stringify([settings.endpoint, settings.accountId]))
    .digest("hex")
    .slice(0, 10);
  return `${book.id} - ${account}${compatible ? " - Annotator" : ""}.md`;
}

function retryAfterDelay(value, date) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (/^\d+$/.test(raw)) {
    const milliseconds = Number(raw) * 1000;
    if (Number.isSafeInteger(milliseconds)) return Math.max(1000, milliseconds);
  }
  const deadline = Date.parse(raw);
  const serverTime = Date.parse(date);
  return Number.isFinite(deadline)
    ? Math.max(1000, deadline - (Number.isFinite(serverTime) ? serverTime : Date.now()))
    : 60_000;
}

function rateLimitError(retryAt) {
  const seconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
  return Object.assign(new Error(`BookOrbit 请求过于频繁，请在约 ${seconds} 秒后重试。`), { status: 429, retryAt });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function apiRequest(url, {
  token,
  body,
  method = body === undefined ? "GET" : "POST",
  accept = "application/json",
  limit = 12 * 1024 * 1024,
  signal,
  allowInsecureTls = false,
  onProgress,
} = {}) {
  const isHttps = url.startsWith("https:");
  const transport = isHttps ? https : http;
  const headers = { Accept: accept, "Accept-Encoding": "gzip, deflate, br" };
  if (token) headers.Authorization = "Bearer " + token;
  const payload = body === undefined ? null : JSON.stringify(body);
  if (payload !== null) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(payload);
  }
  const requestOptions = {
    method,
    headers,
    signal,
    ...(isHttps && allowInsecureTls ? { rejectUnauthorized: false } : {}),
  };
  // Redirects are handled as errors so credentials stay with the configured server.
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const request = transport.request(url, requestOptions, response => {
      const status = response.statusCode;
      if (status < 200 || status >= 300) {
        if (status === 429) {
          response.destroy();
          finish(reject, rateLimitError(Date.now() + retryAfterDelay(response.headers["retry-after"], response.headers.date)));
          return;
        }
        const explanations = {
          401: "BookOrbit 认证失败。请检查 API Key，或在设置中重新登录。",
          403: "BookOrbit 拒绝访问。请检查账号权限，以及 API Key 的书库与下载权限。",
          404: "BookOrbit 找不到此接口或书籍。请核对服务器地址与版本，再同步书库。",
        };
        if (explanations[status] || (status >= 300 && status < 400)) {
          response.destroy();
          const message = explanations[status] || "服务器返回了重定向。请使用 BookOrbit 的最终访问地址，并检查反向代理。";
          finish(reject, Object.assign(new Error(message), { status }));
          return;
        }
        const errChunks = [];
        let errBytes = 0;
        const doneError = () => {
          let detail = "";
          try {
            const parsed = JSON.parse(Buffer.concat(errChunks, errBytes).toString("utf8"));
            if (typeof parsed?.message === "string" && parsed.message.trim()) detail = parsed.message.trim();
            else if (Array.isArray(parsed?.message) && parsed.message.length) detail = parsed.message.join("; ");
          } catch {}
          const message = detail
            ? `BookOrbit 请求失败（HTTP ${status}：${detail.slice(0, 200)}）。`
            : `BookOrbit 请求失败（HTTP ${status}）。`;
          finish(reject, Object.assign(new Error(message), { status }));
        };
        response.on("data", chunk => {
          if (errBytes < 4096) {
            const slice = chunk.subarray(0, 4096 - errBytes);
            errChunks.push(slice);
            errBytes += slice.length;
          }
        });
        response.on("end", doneError);
        response.on("error", doneError);
        return;
      }
      const tooLarge = () => new Error(`服务器返回的数据超过 ${limit / 1024 / 1024} MiB。`);
      const contentLength = Number(response.headers["content-length"]);
      const encoding = String(response.headers["content-encoding"] || "").trim().toLowerCase();
      if (Number.isFinite(contentLength) && contentLength > limit && (!encoding || encoding === "identity")) {
        response.destroy();
        finish(reject, tooLarge());
        return;
      }
      let stream = response;
      let wireReceived = 0;
      const totalWire = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
      if (onProgress) {
        response.on("data", chunk => {
          wireReceived += chunk.length;
          onProgress(wireReceived, totalWire);
        });
      }
      if (encoding === "gzip" || encoding === "x-gzip") {
        stream = response.pipe(zlib.createGunzip());
      } else if (encoding === "deflate") {
        stream = response.pipe(zlib.createInflate());
      } else if (encoding === "br") {
        stream = response.pipe(zlib.createBrotliDecompress());
      } else if (encoding && encoding !== "identity") {
        response.destroy();
        finish(reject, new Error(`不支持的响应压缩格式（${encoding}）。`));
        return;
      }
      const chunks = [];
      let received = 0;
      let responseEnded = false;
      let streamEnded = false;
      const failStream = error => {
        response.destroy();
        if (stream !== response) stream.destroy();
        finish(reject, error);
      };
      const maybeFinish = () => {
        if (!streamEnded || !responseEnded) return;
        if (!response.complete) {
          finish(reject, new Error("服务器传输中断，请重试。"));
          return;
        }
        finish(resolve, {
          status,
          bytes: Buffer.concat(chunks, received),
          date: response.headers.date,
          mime: String(response.headers["content-type"] || "").split(";")[0].trim().toLowerCase(),
        });
      };
      response.on("error", failStream);
      response.on("end", () => {
        responseEnded = true;
        maybeFinish();
      });
      if (stream !== response) stream.on("error", failStream);
      stream.on("data", chunk => {
        received += chunk.length;
        if (received > limit) {
          failStream(tooLarge());
        } else {
          chunks.push(chunk);
        }
      });
      stream.on("end", () => {
        streamEnded = true;
        if (stream === response) responseEnded = true;
        maybeFinish();
      });
    });
    request.setTimeout(35_000, () => request.destroy(new Error("连接超时，请检查这台电脑是否能访问 BookOrbit。")));
    request.on("error", error => finish(reject, error));
    request.end(payload ?? undefined);
  });
}

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("BookOrbit 未返回 JSON。请检查服务器地址和反向代理的登录设置。");
  }
}

function normalizeReadingProgress(row, modern) {
  const text = modern ? row?.text : row;
  if (!text || !Number.isFinite(row.percentage)) throw new Error("BookOrbit 返回了无法识别的阅读进度。");
  const page = modern ? text.page : text.pageNumber;
  return {
    cfi: typeof text.cfi === "string" && /^epubcfi\(.+\)$/.test(text.cfi) && text.cfi.length <= 2000 ? text.cfi : null,
    page: Number.isSafeInteger(page) && page > 0 ? page : null,
    percentage: Math.max(0, Math.min(100, row.percentage)),
    updatedAt: Date.parse(row.updatedAt) || 0,
  };
}

function albumBook(row) {
  if (!Number.isSafeInteger(row?.id) || row.id < 1) throw new Error("BookOrbit 返回了无效的书籍编号。");
  const files = (Array.isArray(row.files) ? row.files : []).filter(file =>
    Number.isSafeInteger(file?.id) && file.id > 0 && typeof file.format === "string");
  const preferred = FORMATS.map(format => files.find(file => file.format.toLowerCase() === format && file.role === "primary")
    || files.find(file => file.format.toLowerCase() === format)).find(Boolean);
  const format = preferred?.format.toLowerCase();
  return {
    id: row.id,
    title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : `书籍 ${row.id}`,
    authors: Array.isArray(row.authors) ? row.authors.filter(author => typeof author === "string") : [],
    series: typeof row.seriesName === "string" ? row.seriesName : "",
    libraryId: Number.isSafeInteger(row.libraryId) ? row.libraryId : null,
    addedAt: typeof row.addedAt === "string" ? row.addedAt : "",
    hasCover: row.hasCover === true,
    coverVersion: String(row.coverVersion ?? row.updatedAt ?? ""),
    format: format || files[0]?.format.toLowerCase() || "",
    file: preferred ? { id: preferred.id, extension: format === "kepub" ? "epub" : format } : null,
    editions: files.filter(file => FORMATS.includes(file.format.toLowerCase()))
      .map(file => ({
        id: file.id,
        format: file.format.toLowerCase(),
        extension: file.format.toLowerCase() === "pdf" ? "pdf" : "epub",
        role: file.role || "",
      })),
  };
}

class BookOrbitApi {
  constructor(endpoint, mode, secret, signal, options = {}) {
    Object.assign(this, { endpoint, mode, secret, signal });
    this.allowInsecureTls = Boolean(options.allowInsecureTls);
    this.transport = options.transport || apiRequest;
    this.accessToken = "";
  }

  async login(username, password) {
    const { bytes } = await this.transport(this.endpoint + "/auth/login", {
      body: { username, password, clientKind: "native", deviceLabel: "Obsidian" },
      signal: this.signal,
      allowInsecureTls: this.allowInsecureTls,
    });
    this.setSession(parseJson(bytes));
  }

  setSession(session) {
    if (typeof session?.accessToken !== "string" || !session.accessToken
        || typeof session.refreshToken !== "string" || !session.refreshToken) {
      throw new Error("BookOrbit 未返回原生登录会话。若服务器支持 API Key，可以改用 API Key。");
    }
    this.accessToken = session.accessToken;
    this.secret = session.refreshToken;
    this.onRotate?.(this.secret);
  }

  refresh(previous = "") {
    if (this.accessToken && this.accessToken !== previous) return this.accessToken;
    if (!this.refreshing) {
      this.refreshing = this.transport(this.endpoint + "/auth/refresh", {
        body: { refreshToken: this.secret },
        signal: this.signal,
        allowInsecureTls: this.allowInsecureTls,
      }).then(({ bytes }) => {
        this.setSession(parseJson(bytes));
        return this.accessToken;
      }).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async request(route, options = {}) {
    const checkRateLimit = () => {
      if (this.rateLimitUntil > Date.now()) throw rateLimitError(this.rateLimitUntil);
    };
    const send = async token => {
      checkRateLimit();
      return this.transport(this.endpoint + route, {
        ...options,
        token,
        allowInsecureTls: this.allowInsecureTls,
        signal: options.signal ? AbortSignal.any([options.signal, this.signal]) : this.signal,
      });
    };
    checkRateLimit();
    try {
      if (this.mode === "key") return await send(this.secret);
      const token = this.accessToken || await this.refresh();
      try {
        return await send(token);
      } catch (error) {
        if (error.status !== 401) throw error;
        return await send(await this.refresh(token));
      }
    } catch (error) {
      if (error.status === 429) this.rateLimitUntil = Math.max(this.rateLimitUntil || 0, error.retryAt);
      throw error;
    }
  }

  async json(route, body, options = {}) {
    return parseJson((await this.request(route, { ...options, body })).bytes);
  }

  async readProgress(fileId, signal) {
    const started = Date.now();
    if (this.progressProtocol !== "legacy") {
      try {
        const { bytes, date } = await this.request(`/reading-progress?fileId=${fileId}`, { signal });
        const body = parseJson(bytes);
        const row = Array.isArray(body?.items) && body.items.find(item => item?.fileId === fileId);
        const progress = normalizeReadingProgress(row, true);
        this.progressProtocol = "modern";
        return { ...progress, clockOffset: this.progressClockOffset(date, started) };
      } catch (error) {
        if (this.progressProtocol === "modern" || ![404, 405].includes(error.status)) throw error;
      }
    }
    const fallbackStarted = Date.now();
    const { bytes, date } = await this.request(`/books/files/${fileId}/progress`, { signal });
    const progress = normalizeReadingProgress(parseJson(bytes), false);
    this.progressProtocol = "legacy";
    return { ...progress, clockOffset: this.progressClockOffset(date, fallbackStarted) };
  }

  progressClockOffset(date, started) {
    const serverTime = Date.parse(date);
    if (Number.isFinite(serverTime)) this.progressClockSkew = Math.round(serverTime + 500 - (started + Date.now()) / 2);
    return this.progressClockSkew ?? 0;
  }

  async writeProgress(fileId, format, pending, clockOffset, signal) {
    const { position, percentage, editedAt } = pending;
    const text = format === "pdf" ? { page: position.page } : { cfi: position };
    if (this.progressProtocol === "legacy") {
      const body = format === "pdf" ? { pageNumber: text.page, percentage } : { cfi: text.cfi, percentage };
      await this.request(`/books/files/${fileId}/progress`, { body, signal });
      return { status: "saved" };
    }
    const body = { writes: [{ fileId, kind: "text", percentage, text, editedAt: new Date(editedAt + clockOffset).toISOString() }] };
    const started = Date.now();
    const { bytes, date } = await this.request("/reading-progress", { method: "PUT", body, signal });
    this.progressClockOffset(date, started);
    const response = parseJson(bytes);
    const result = Array.isArray(response?.results) && response.results.find(item => item?.fileId === fileId);
    if (!["saved", "superseded"].includes(result?.status)) throw new Error("BookOrbit 未确认阅读进度已保存。");
    return { status: result.status, progress: normalizeReadingProgress(result.progress, true) };
  }

  async page(page, size, signal) {
    const payload = await this.json("/books/query", {
      sort: [{ field: "addedAt", dir: "desc" }],
      pagination: { page, size },
    }, { signal });
    if (!Array.isArray(payload?.items) || !Number.isSafeInteger(payload.total) || payload.total < 0
        || payload.page !== page || payload.size !== size || payload.items.length > size) {
      throw new Error("BookOrbit 返回了无法识别的书库分页。");
    }
    return { items: payload.items.map(albumBook), total: payload.total };
  }

  async list(onProgress, signal) {
    const rows = await this.json("/libraries", undefined, { signal });
    if (!Array.isArray(rows)) throw new Error("BookOrbit 返回了无法识别的书库列表。");
    const libraries = rows.filter(row => Number.isSafeInteger(row?.id) && typeof row.name === "string")
      .map(({ id, name }) => ({ id, name }));
    const fetchCatalog = async () => {
      const books = new Map();
      const size = 100;
      for (let page = 0; ; page++) {
        const { items, total } = await this.page(page, size, signal);
        const previous = books.size;
        for (const book of items) books.set(book.id, book);
        onProgress?.(books.size, total);
        if ((page + 1) * size >= total) {
          if (books.size !== total) throw Object.assign(new Error("同步时服务器书目发生变化，请重试。"), { retryable: true });
          break;
        }
        if (books.size !== previous + size) throw Object.assign(new Error("同步时服务器书目发生变化，请重试。"), { retryable: true });
      }
      return [...books.values()];
    };
    let books;
    try {
      books = await fetchCatalog();
    } catch (error) {
      if (!error.retryable || signal?.aborted || this.signal?.aborted) throw error;
      books = await fetchCatalog();
    }
    return { libraries, books, syncedAt: new Date().toISOString() };
  }

  async thumbnailRaw(book, signal) {
    const { bytes, mime } = await this.request(`/books/${book.id}/thumbnail`, {
      accept: "image/jpeg,image/png,image/webp", limit: 2 * 1024 * 1024, signal,
    });
    const ext = MIME_TO_EXT[mime];
    if (!ext) throw new Error("封面格式无法显示。");
    return { bytes, mime, ext };
  }

  async thumbnail(book, signal) {
    const { bytes, mime } = await this.thumbnailRaw(book, signal);
    return `data:${mime};base64,${bytes.toString("base64")}`;
  }

  async download(book, options = {}) {
    return this.bookBytes(book, "download", options);
  }

  async readBook(book, options = {}) {
    return this.bookBytes(book, "serve", options);
  }

  async bookBytes(book, action, { edition = book.file, signal, onProgress } = {}) {
    if (!edition) throw new Error("这本书没有可读取的 EPUB 或 PDF。");
    const { bytes } = await this.request(`/books/files/${edition.id}/${action}`, {
      accept: "application/octet-stream", limit: BOOK_LIMIT, signal, onProgress,
    });
    const valid = edition.extension === "pdf" ? bytes.subarray(0, 1024).includes("%PDF-")
      : bytes.length > 30 && bytes.readUInt32LE(0) === 0x04034b50;
    if (!valid) throw new Error("服务器返回的内容不是有效的电子书文件。");
    if (!bytes.byteOffset && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
}

function samePosition(left, right) {
  left = left?.cfi || left;
  right = right?.cfi || right;
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if ("page" in left || "page" in right) return left.page === right.page && left.offset === right.offset;
  return left.fraction === right.fraction;
}

function cloudPosition(progress, format, local) {
  if (format === "pdf") {
    if (progress.page == null) return null;
    return local?.page === progress.page ? local : { page: progress.page, offset: 0 };
  }
  if (progress.cfi) return { cfi: progress.cfi, fraction: progress.percentage / 100 };
  return progress.percentage > 0 ? { fraction: progress.percentage / 100 } : null;
}

function color(value) {
  if (Object.hasOwn(COLORS, value)) return COLORS[value];
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value) ? value : COLORS.yellow;
}

function pdfPosition(value) {
  const valid = rect => rect && ["x", "y", "width", "height"].every(key => Number.isFinite(rect[key]))
    && rect.width > 0 && rect.height > 0;
  if (!value || !Number.isSafeInteger(value.page) || value.page < 0 || !valid(value.rect) || !Array.isArray(value.rects)) return null;
  const rects = value.rects.filter(valid);
  return { page: value.page, rect: value.rect, rects: rects.length ? rects : [value.rect] };
}

function remoteMark(item) {
  if (!Number.isSafeInteger(item?.id) || typeof item.text !== "string") throw new Error("BookOrbit 返回了无效的标注。");
  return {
    id: item.id,
    text: item.text,
    note: typeof item.note === "string" ? item.note : "",
    color: color(item.color),
    style: typeof item.style === "string" ? item.style : "highlight",
    chapterTitle: typeof item.chapterTitle === "string" ? item.chapterTitle : "",
    cfi: typeof item.cfi === "string" && item.cfi.startsWith("epubcfi(") ? item.cfi : null,
    pdf: pdfPosition(item.pdf),
    fileId: item.jumpFileId ?? null,
    origin: typeof item.origin === "string" ? item.origin : "BookOrbit",
    date: item.highlightedAt || item.createdAt || "",
  };
}

function markKey(mark) {
  const geometry = mark.pdf?.rects.map(rect => [rect.x, rect.y, rect.width, rect.height].map(value => Number(value.toFixed(2))));
  return JSON.stringify([
    mark.fileId, mark.cfi ?? [mark.pdf?.page, geometry], mark.text.trim(), mark.note.trim(), color(mark.color), mark.style,
  ]);
}

function neutralizeExportMarkers(value) {
  return String(value ?? "").replace(/<!--\s*bookorbit-annotations:(?:start|end)\s*-->/gi, match =>
    match.replace("<!--", "&lt;!--"));
}

function safeHeadingText(value) {
  return neutralizeExportMarkers(value)
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/<(?=[a-zA-Z/!])/g, "&lt;")
    .trim();
}

function safeQuoteLines(value) {
  const cleaned = neutralizeExportMarkers(value).replace(/<(?=[a-zA-Z/!])/g, "&lt;");
  return cleaned.split(/\r?\n/).map(line => (line.trim() ? "> " + line : ">"));
}

function buildExportFrontmatter(book) {
  const lines = [
    "---",
    `title: ${JSON.stringify(book.title || `书籍 ${book.id}`)}`,
  ];
  if (Array.isArray(book.authors) && book.authors.length) {
    lines.push("authors:");
    for (const author of book.authors) lines.push(`  - ${JSON.stringify(author)}`);
  }
  if (book.series) lines.push(`series: ${JSON.stringify(book.series)}`);
  lines.push(`bookorbit_id: ${book.id}`);
  lines.push(`updated: ${JSON.stringify(new Date().toISOString())}`);
  lines.push("tags:");
  lines.push("  - bookorbit/annotations");
  lines.push("---");
  return lines.join("\n");
}

function renderMarkdownExport(book, marks) {
  const chunks = [EXPORT_START, "", "# " + safeHeadingText(book.title || `书籍 ${book.id}`), ""];
  let lastWhere = "";
  for (const mark of marks) {
    const where = mark.chapterTitle || (mark.pdf ? "第 " + (mark.pdf.page + 1) + " 页" : "");
    if (where && where !== lastWhere) {
      chunks.push("### " + safeHeadingText(where), "");
      lastWhere = where;
    }
    chunks.push(...safeQuoteLines(mark.text), "");
    if (mark.note) chunks.push(neutralizeExportMarkers(mark.note), "");
  }
  chunks.push(EXPORT_END);
  return chunks.join("\n");
}

function formatQuoteForClipboard(book, mark) {
  const where = mark.chapterTitle || (mark.pdf ? `第 ${mark.pdf.page + 1} 页` : "");
  const citation = [book?.title ? `《${book.title}》` : "", where].filter(Boolean).join(" · ");
  const lines = [...safeQuoteLines(mark.text)];
  if (citation) lines.push(`> — ${citation}`);
  if (mark.note) lines.push("", mark.note);
  return lines.join("\n");
}

module.exports = {
  API_PATH,
  DEFAULTS,
  FORMATS,
  BOOK_LIMIT,
  COLORS,
  COLOR_LABELS,
  STYLES,
  MIME_TO_EXT,
  EXPORT_START,
  EXPORT_END,
  endpointFrom,
  folderFrom,
  digest,
  secretKey,
  safeTitleSegment,
  bookFileName,
  exportNoteName,
  legacyExportNoteName,
  retryAfterDelay,
  rateLimitError,
  formatBytes,
  apiRequest,
  parseJson,
  normalizeReadingProgress,
  albumBook,
  BookOrbitApi,
  samePosition,
  cloudPosition,
  color,
  pdfPosition,
  remoteMark,
  markKey,
  neutralizeExportMarkers,
  safeHeadingText,
  safeQuoteLines,
  buildExportFrontmatter,
  renderMarkdownExport,
  formatQuoteForClipboard,
};
