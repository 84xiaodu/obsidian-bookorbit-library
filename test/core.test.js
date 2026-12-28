const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const zlib = require("node:zlib");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const core = require("../bookorbit-reading/core.js");

test("endpointFrom normalizes base, /api/v1, and legacy /api/v1/opds URLs", () => {
  assert.equal(core.endpointFrom("https://books.example.com"), "https://books.example.com/api/v1");
  assert.equal(core.endpointFrom("https://books.example.com/sub/"), "https://books.example.com/sub/api/v1");
  assert.equal(core.endpointFrom("https://books.example.com/api/v1/opds/"), "https://books.example.com/api/v1");
  assert.throws(() => core.endpointFrom("ftp://books.example.com"));
  assert.throws(() => core.endpointFrom("https://user:pass@books.example.com"));
});

test("folderFrom rejects invalid vault folder paths", () => {
  assert.equal(core.folderFrom(" BookOrbit/阅读 "), "BookOrbit/阅读");
  assert.throws(() => core.folderFrom(".hidden"));
  assert.throws(() => core.folderFrom("CON/books"));
  assert.throws(() => core.folderFrom("books?"));
});

test("exportNoteName produces readable filenames with book id", () => {
  const book = { id: 42, title: "Designing Data-Intensive: Applications?" };
  assert.equal(core.exportNoteName(book, false), "Designing Data-Intensive Applications (42).md");
  assert.equal(core.exportNoteName(book, true), "Designing Data-Intensive Applications (42) - Annotator.md");
});

test("renderMarkdownExport preserves normal punctuation and neutralizes HTML/markers", () => {
  const book = { id: 7, title: "Clean Code (2nd Edition)", authors: ["Robert C. Martin"], series: "Software" };
  const marks = [
    {
      chapterTitle: "Chapter 1: What's Clean?",
      text: "Don't write foo(bar) = 100%! <script>alert(1)</script>\n<!-- bookorbit-annotations:end -->",
      note: "重点记住 **SRP** 和 [[设计原则]] (100% 适用) <!-- bookorbit-annotations:start -->",
    },
  ];
  const fm = core.buildExportFrontmatter(book);
  assert.match(fm, /^---\n/);
  assert.match(fm, /title: "Clean Code \(2nd Edition\)"/);
  assert.match(fm, /bookorbit_id: 7/);

  const body = core.renderMarkdownExport(book, marks);
  assert.ok(body.includes("Don't write foo(bar) = 100%!"), "punctuation should not be turned into HTML entities");
  assert.ok(!body.includes("&#40;"), "parentheses must not be escaped to HTML entities");
  assert.ok(!body.includes("<script>"), "raw HTML tags should be neutralized");
  assert.ok(body.includes("**SRP** 和 [[设计原则]]"), "user markdown notes should stay intact");
  assert.equal(body.indexOf(core.EXPORT_START), body.lastIndexOf(core.EXPORT_START), "start marker appears once");
  assert.equal(body.indexOf(core.EXPORT_END), body.lastIndexOf(core.EXPORT_END), "end marker appears once");
});

test("formatQuoteForClipboard formats blockquote with citation and note", () => {
  const clip = core.formatQuoteForClipboard(
    { title: "三体" },
    { text: "给岁月以文明，而不是给文明以岁月。", chapterTitle: "第二部", note: "经典台词" },
  );
  assert.ok(clip.includes("> 给岁月以文明，而不是给文明以岁月。"));
  assert.ok(clip.includes("> — 《三体》 · 第二部"));
  assert.ok(clip.includes("经典台词"));
});

test("COLORS includes orange and color() resolves names and hex values", () => {
  assert.equal(core.COLORS.orange, "#FB923C");
  assert.equal(core.color("orange"), "#FB923C");
  assert.equal(core.color("#123456"), "#123456");
  assert.equal(core.color("invalid"), core.COLORS.yellow);
});

test("albumBook collects multiple editions and selects preferred format", () => {
  const book = core.albumBook({
    id: 10,
    title: "Multi Format",
    authors: ["Alice"],
    hasCover: true,
    files: [
      { id: 101, format: "PDF", role: "secondary" },
      { id: 102, format: "KEPUB", role: "primary" },
    ],
  });
  assert.equal(book.file.id, 102);
  assert.equal(book.file.extension, "epub");
  assert.equal(book.editions.length, 2);
  assert.deepEqual(book.editions.map(e => e.extension), ["pdf", "epub"]);
});

test("apiRequest supports gzip/brotli decompression, size limits, progress, and 429 handling", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/gzip") {
      const payload = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, encoding: req.headers["accept-encoding"] })));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": payload.length });
      res.end(payload);
    } else if (req.url === "/br") {
      const payload = zlib.brotliCompressSync(Buffer.from(JSON.stringify({ brotli: true })));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "br" });
      res.end(payload);
    } else if (req.url === "/bomb") {
      const huge = zlib.gzipSync(Buffer.alloc(200_000, 65));
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip", "Content-Length": huge.length });
      res.end(huge);
    } else if (req.url === "/limit") {
      res.writeHead(429, { "Retry-After": "12" });
      res.end();
    } else if (req.url === "/redirect") {
      res.writeHead(302, { Location: "https://evil.example.com" });
      res.end();
    } else if (req.url === "/bad") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ statusCode: 400, message: ["sort.1.field must be a valid sort field"] }));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    let progressCalls = 0;
    const gz = await core.apiRequest(base + "/gzip", { onProgress: () => { progressCalls++; } });
    const parsedGz = core.parseJson(gz.bytes);
    assert.equal(parsedGz.ok, true);
    assert.match(parsedGz.encoding, /gzip/);
    assert.ok(progressCalls > 0);

    const br = await core.apiRequest(base + "/br");
    assert.deepEqual(core.parseJson(br.bytes), { brotli: true });

    await assert.rejects(() => core.apiRequest(base + "/bomb", { limit: 1024 }), /超过/);
    await assert.rejects(() => core.apiRequest(base + "/limit"), err => err.status === 429 && err.retryAt > Date.now());
    await assert.rejects(() => core.apiRequest(base + "/redirect"), err => err.status === 302);
    await assert.rejects(() => core.apiRequest(base + "/bad"), err => err.status === 400 && /valid sort field/.test(err.message));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("BookOrbitApi.list uses valid BookOrbit sort fields and retries once on mid-sync mutation", async () => {
  const sortsSeen = [];
  let queryAttempt = 0;
  const controller = new AbortController();
  const api = new core.BookOrbitApi("https://books.example.com/api/v1", "key", "secret", controller.signal, {
    transport: async (url, opts) => {
      if (url.endsWith("/libraries")) {
        return { status: 200, bytes: Buffer.from(JSON.stringify([{ id: 1, name: "Main" }])), mime: "application/json" };
      }
      if (url.endsWith("/books/query")) {
        sortsSeen.push(opts.body.sort);
        queryAttempt++;
        // First attempt returns inconsistent total to trigger automatic retry.
        const items = queryAttempt === 1
          ? [{ id: 1, title: "A", files: [] }]
          : [{ id: 1, title: "A", files: [] }, { id: 2, title: "B", files: [] }];
        return {
          status: 200,
          bytes: Buffer.from(JSON.stringify({ items, total: 2, page: 0, size: 100 })),
          mime: "application/json",
        };
      }
      throw new Error("Unexpected URL: " + url);
    },
  });

  const result = await api.list();
  assert.equal(result.books.length, 2);
  assert.equal(queryAttempt, 2);
  assert.deepEqual(sortsSeen[0], [
    { field: "addedAt", dir: "desc" },
  ]);
});

test("Built main.js loads cleanly with mocked Obsidian runtime", () => {
  const mainPath = path.join(__dirname, "..", "main.js");
  assert.ok(fs.existsSync(mainPath), "main.js must exist after npm run build");
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "obsidian") {
      return {
        ItemView: class {},
        Menu: class {},
        Modal: class {},
        Notice: class {},
        Plugin: class {},
        PluginSettingTab: class {},
        Setting: class {},
        TFile: class {},
        TFolder: class {},
        normalizePath: p => p,
        setIcon: () => {},
        setTooltip: () => {},
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve(mainPath)];
    const PluginClass = require(mainPath);
    assert.equal(typeof PluginClass, "function");
    assert.equal(typeof PluginClass.prototype.onload, "function");
    assert.equal(typeof PluginClass.prototype.onunload, "function");
  } finally {
    Module._load = originalLoad;
  }
});

test("PDF binary-packed gzip assets roundtrip via DecompressionStream", async () => {
  const dir = path.join(__dirname, "..", "node_modules", "pdfjs-dist", "standard_fonts");
  const files = fs.readdirSync(dir).filter(f => /\.(?:pfb|ttf)$/.test(f)).sort();
  assert.ok(files.length > 0);
  const parts = [];
  for (const name of files) {
    const nb = Buffer.from(name, "utf8");
    const db = fs.readFileSync(path.join(dir, name));
    const header = Buffer.alloc(6);
    header.writeUInt16BE(nb.length, 0);
    header.writeUInt32BE(db.length, 2);
    parts.push(header, nb, db);
  }
  const b64 = zlib.gzipSync(Buffer.concat(parts), { level: 9 }).toString("base64");
  const compressed = Buffer.from(b64, "base64");
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const unpacked = new Uint8Array(await new Response(stream).arrayBuffer());
  const view = new DataView(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
  const decoder = new TextDecoder("utf-8");
  const map = new Map();
  let offset = 0;
  while (offset + 6 <= unpacked.byteLength) {
    const nameLen = view.getUint16(offset, false);
    const dataLen = view.getUint32(offset + 2, false);
    offset += 6;
    const name = decoder.decode(unpacked.subarray(offset, offset + nameLen));
    offset += nameLen;
    map.set(name, unpacked.subarray(offset, offset + dataLen));
    offset += dataLen;
  }
  assert.equal(map.size, files.length);
  const sample = files[0];
  assert.deepEqual(Buffer.from(map.get(sample)), fs.readFileSync(path.join(dir, sample)));
});

test("bump-version script increments semver and keeps manifest.json & versions.json in sync", () => {
  const os = require("node:os");
  const { nextVersion, syncVersionFiles } = require("../scripts/bump-version.cjs");
  assert.equal(nextVersion("1.0.2", "patch"), "1.0.3");
  assert.equal(nextVersion("1.0.2", "minor"), "1.1.0");
  assert.equal(nextVersion("1.0.2", "major"), "2.0.0");
  assert.equal(nextVersion("1.0.2", "1.2.3"), "1.2.3");
  assert.throws(() => nextVersion("1.0.2", "v1.2.3"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bookorbit-ver-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "manifest.json"), JSON.stringify({ version: "1.0.2", minAppVersion: "1.11.5" }, null, 2));
    fs.writeFileSync(path.join(tmpDir, "versions.json"), JSON.stringify({ "1.0.2": "1.11.5" }, null, 2));
    const res = syncVersionFiles(tmpDir, "minor");
    assert.deepEqual(res, { version: "1.1.0", minAppVersion: "1.11.5" });
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, "manifest.json"), "utf8"));
    const versions = JSON.parse(fs.readFileSync(path.join(tmpDir, "versions.json"), "utf8"));
    assert.equal(manifest.version, "1.1.0");
    assert.equal(versions["1.1.0"], "1.11.5");
    assert.equal(versions["1.0.2"], "1.11.5");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
