import "../vendor/foliate/view.js";
import { EPUB } from "../vendor/foliate/epub.js";
export { Overlayer } from "../vendor/foliate/overlayer.js";
import { BlobReader, BlobWriter, TextWriter, ZipReader } from "@zip.js/zip.js";
import { getDocument, PDFWorker } from "pdfjs-dist/build/pdf.mjs";
import { cMapsGzip, standardFontsGzip, pdfWorkerGzip } from "bookorbit:pdf-assets";
export { TextLayer } from "pdfjs-dist/build/pdf.mjs";

const textDecoder = new TextDecoder("utf-8");

function decodeBase64(value) {
  if (typeof Buffer === "function") {
    const buf = Buffer.from(value, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function gunzipBase64(value) {
  const compressed = decodeBase64(value);
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

async function unpackAssetMap(gzipBase64) {
  const bytes = await gunzipBase64(gzipBase64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const assets = new Map();
  let offset = 0;
  while (offset + 6 <= bytes.byteLength) {
    const nameLen = view.getUint16(offset, false);
    const dataLen = view.getUint32(offset + 2, false);
    offset += 6;
    const name = textDecoder.decode(bytes.subarray(offset, offset + nameLen));
    offset += nameLen;
    assets.set(name, bytes.subarray(offset, offset + dataLen));
    offset += dataLen;
  }
  return assets;
}

let cMapsPromise = null;
let standardFontsPromise = null;
let workerUrlPromise = null;
let cachedWorkerUrl = null;

function loadCMaps() {
  return (cMapsPromise ??= unpackAssetMap(cMapsGzip).catch(error => {
    cMapsPromise = null;
    throw error;
  }));
}

function loadStandardFonts() {
  return (standardFontsPromise ??= unpackAssetMap(standardFontsGzip).catch(error => {
    standardFontsPromise = null;
    throw error;
  }));
}

function loadWorkerUrl() {
  return (workerUrlPromise ??= gunzipBase64(pdfWorkerGzip).then(bytes => {
    const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
    cachedWorkerUrl = url;
    return url;
  }).catch(error => {
    workerUrlPromise = null;
    throw error;
  }));
}

export function disposeEngines() {
  if (cachedWorkerUrl) {
    URL.revokeObjectURL(cachedWorkerUrl);
    cachedWorkerUrl = null;
  }
  workerUrlPromise = null;
}

class CMapReaderFactory {
  async fetch({ name }) {
    const map = await loadCMaps();
    const data = map.get(name + ".bcmap");
    if (!data) throw new Error("缺少 PDF 内置资源：" + name + ".bcmap");
    // Return a copy because PDF.js may transfer the underlying ArrayBuffer to its Web Worker.
    return {
      cMapData: data.slice(),
      compressionType: 1,
      isCompressed: true,
    };
  }
}

class StandardFontDataFactory {
  async fetch({ filename }) {
    const map = await loadStandardFonts();
    const data = map.get(filename);
    if (!data) throw new Error("缺少 PDF 内置资源：" + filename);
    return data.slice();
  }
}

export async function openPdf(bytes) {
  let rawWorker = null;
  let pdfWorker = null;
  if (typeof Worker === "function" && typeof Blob === "function") {
    try {
      const workerUrl = await loadWorkerUrl();
      rawWorker = new Worker(workerUrl, { type: "module" });
      pdfWorker = new PDFWorker({ port: rawWorker });
    } catch {
      rawWorker?.terminate();
      rawWorker = null;
      pdfWorker = null;
    }
  }
  const task = getDocument({
    data: new Uint8Array(bytes),
    ...(pdfWorker ? { worker: pdfWorker } : {}),
    useWorkerFetch: false,
    useWasm: false,
    isEvalSupported: false,
    enableXfa: false,
    CMapReaderFactory,
    StandardFontDataFactory,
  });
  return {
    task,
    dispose() {
      rawWorker?.terminate();
      rawWorker = null;
      pdfWorker = null;
    },
  };
}

export async function openEpub(bytes) {
  const archive = new ZipReader(new BlobReader(new Blob([bytes])), { useWebWorkers: false });
  try {
    const entries = new Map((await archive.getEntries()).filter(entry => !entry.directory).map(entry => [entry.filename, entry]));
    function load(name, writer) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (entry.uncompressedSize > 64 * 1024 * 1024) throw new Error("这本 EPUB 包含无法加载的超大资源。");
      return entry.getData(writer, { useWebWorkers: false });
    }
    const book = await new EPUB({
      loadText: name => load(name, new TextWriter()),
      loadBlob: (name, type) => load(name, new BlobWriter(type)),
      getSize: name => entries.get(name)?.uncompressedSize ?? 0,
    }).init();
    return { book, archive };
  } catch (error) {
    await archive.close();
    throw error;
  }
}
