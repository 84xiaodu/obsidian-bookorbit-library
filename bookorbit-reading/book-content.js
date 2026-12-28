const fs = require("fs").promises;
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

const TMP_DIR_NAME = "bookorbit-companion";
const DEFAULT_MAX_CHARS = 12_000;
const MAX_READ_CHARS = 40_000;

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function getTmpDir() {
  return path.join(os.tmpdir(), TMP_DIR_NAME);
}

async function ensureTmpDir() {
  const dir = getTmpDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function getSpoilerGuardEnabled(view) {
  if (!view?.plugin?.settings) return true;
  return view.plugin.settings.companionSpoilerGuard !== false;
}

function currentEpubLocation(view) {
  const element = view?.engine?.element;
  const last = element?.lastLocation;
  const book = element?.book;
  const totalSections = Array.isArray(book?.sections) ? book.sections.length : 0;
  let sectionIndex = Number.isSafeInteger(last?.section?.current) ? last.section.current : null;
  if (sectionIndex == null && typeof view?.viewPosition === "string" && element?.resolveNavigation) {
    try {
      const resolved = element.resolveNavigation(view.viewPosition);
      if (Number.isSafeInteger(resolved?.index)) sectionIndex = resolved.index;
    } catch {}
  }
  if (sectionIndex == null && Number.isSafeInteger(view?.currentSectionIndex)) {
    sectionIndex = view.currentSectionIndex;
  }
  let inTo = Number.isFinite(view?.currentSectionInTo) ? clamp(view.currentSectionInTo, 0, 1) : null;
  if (inTo == null) {
    const renderer = element?.renderer;
    if (renderer) {
      if (renderer.scrolled && Number.isFinite(renderer.end) && Number.isFinite(renderer.viewSize) && renderer.viewSize > 0) {
        inTo = clamp(renderer.end / renderer.viewSize, 0, 1);
      } else if (Number.isFinite(renderer.page) && Number.isFinite(renderer.pages) && renderer.pages > 2) {
        inTo = clamp(renderer.page / (renderer.pages - 2), 0, 1);
      }
    }
  }
  if (inTo == null) inTo = 1;
  const fraction = Number.isFinite(last?.fraction)
    ? clamp(last.fraction, 0, 1)
    : Number.isFinite(view?.viewPercentage)
      ? clamp(view.viewPercentage / 100, 0, 1)
      : 0;
  return {
    sectionIndex: sectionIndex ?? 0,
    totalSections,
    inTo,
    fraction,
    cfi: last?.cfi || (typeof view?.viewPosition === "string" ? view.viewPosition : view?.viewPosition?.cfi || null),
    chapterTitle: last?.tocItem?.label || "",
  };
}

function currentPdfLocation(view) {
  const doc = view?.engine?.doc;
  const totalPages = Number.isSafeInteger(doc?.numPages) ? doc.numPages : 0;
  const posPage = Number.isSafeInteger(view?.viewPosition?.page) ? view.viewPosition.page : null;
  const enginePage = Number.isSafeInteger(view?.engine?.page) ? view.engine.page : null;
  const page = posPage || enginePage || 1;
  const fraction = totalPages > 0 ? clamp(page / totalPages, 0, 1) : 0;
  return {
    page,
    totalPages,
    fraction,
    chapterTitle: `第 ${page} 页`,
  };
}

function normalizeFurthest(raw, format) {
  if (!raw || typeof raw !== "object") return null;
  if (format === "pdf") {
    const page = Number.isSafeInteger(raw.page) && raw.page > 0 ? raw.page : null;
    if (page == null) return null;
    return {
      format: "pdf",
      page,
      totalPages: Number.isSafeInteger(raw.totalPages) && raw.totalPages > 0 ? raw.totalPages : null,
      fraction: Number.isFinite(raw.fraction) ? clamp(raw.fraction, 0, 1) : null,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  }
  const sectionIndex = Number.isSafeInteger(raw.sectionIndex) && raw.sectionIndex >= 0 ? raw.sectionIndex : null;
  if (sectionIndex == null) return null;
  return {
    format: "epub",
    sectionIndex,
    inTo: Number.isFinite(raw.inTo) ? clamp(raw.inTo, 0, 1) : 1,
    fraction: Number.isFinite(raw.fraction) ? clamp(raw.fraction, 0, 1) : null,
    cfi: typeof raw.cfi === "string" ? raw.cfi : null,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

function getFurthest(view) {
  if (!view || !view.format) return null;
  const slot = view.slot || view.format;
  const saved = normalizeFurthest(view.state?.furthest?.[slot], view.format);
  if (view.format === "pdf") {
    const cur = currentPdfLocation(view);
    if (!saved) {
      return {
        format: "pdf",
        page: cur.page,
        totalPages: cur.totalPages || null,
        fraction: cur.fraction,
        updatedAt: Date.now(),
      };
    }
    if (cur.page > saved.page) {
      return {
        format: "pdf",
        page: cur.page,
        totalPages: cur.totalPages || saved.totalPages,
        fraction: cur.fraction,
        updatedAt: Date.now(),
      };
    }
    return saved;
  }
  const cur = currentEpubLocation(view);
  if (!saved) {
    return {
      format: "epub",
      sectionIndex: cur.sectionIndex,
      inTo: cur.inTo,
      fraction: cur.fraction,
      cfi: cur.cfi,
      updatedAt: Date.now(),
    };
  }
  if (cur.sectionIndex > saved.sectionIndex || (cur.sectionIndex === saved.sectionIndex && cur.inTo > saved.inTo)) {
    return {
      format: "epub",
      sectionIndex: cur.sectionIndex,
      inTo: cur.inTo,
      fraction: cur.fraction,
      cfi: cur.cfi || saved.cfi,
      updatedAt: Date.now(),
    };
  }
  return saved;
}

function updateFurthest(view, sample) {
  if (!view?.state || !view.format || !sample) return false;
  const slot = view.slot || view.format;
  const map = (view.state.furthest ??= {});
  const current = normalizeFurthest(map[slot], view.format);
  const now = Date.now();
  if (view.format === "pdf") {
    const page = Number.isSafeInteger(sample.page) && sample.page > 0 ? sample.page : null;
    if (page == null) return false;
    const totalPages = Number.isSafeInteger(sample.totalPages) && sample.totalPages > 0
      ? sample.totalPages
      : (current?.totalPages || view.engine?.doc?.numPages || null);
    const fraction = totalPages ? clamp(page / totalPages, 0, 1) : (Number.isFinite(sample.fraction) ? clamp(sample.fraction, 0, 1) : null);
    if (!current || page > current.page || (page === current.page && totalPages && current.totalPages !== totalPages)) {
      map[slot] = { format: "pdf", page, totalPages, fraction, updatedAt: now };
      return true;
    }
    return false;
  }
  const sectionIndex = Number.isSafeInteger(sample.sectionIndex) && sample.sectionIndex >= 0 ? sample.sectionIndex : null;
  if (sectionIndex == null) return false;
  const inTo = Number.isFinite(sample.inTo) ? clamp(sample.inTo, 0, 1) : 1;
  const fraction = Number.isFinite(sample.fraction) ? clamp(sample.fraction, 0, 1) : current?.fraction ?? null;
  const cfi = typeof sample.cfi === "string" ? sample.cfi : current?.cfi ?? null;
  const advanced = !current
    || sectionIndex > current.sectionIndex
    || (sectionIndex === current.sectionIndex && inTo > current.inTo + 0.005);
  if (advanced) {
    map[slot] = { format: "epub", sectionIndex, inTo, fraction, cfi, updatedAt: now };
    return true;
  }
  return false;
}

function getReadingContext(view) {
  if (!view || view.closed || !view.book) {
    return {
      open: false,
      message: "当前 Obsidian 中没有打开的 BookOrbit 书籍。",
    };
  }
  const format = view.format || "";
  const furthest = getFurthest(view);
  const spoilerGuard = getSpoilerGuardEnabled(view);
  const annotationCount = typeof view.marks === "function" ? view.marks().length : 0;
  let location;
  if (format === "pdf") {
    const cur = currentPdfLocation(view);
    location = {
      label: view.location?.textContent || `${cur.page} / ${cur.totalPages || "?"}`,
      chapterTitle: cur.chapterTitle,
      page: cur.page,
      totalPages: cur.totalPages,
      percentage: Math.round(cur.fraction * 1000) / 10,
      fraction: cur.fraction,
    };
  } else {
    const cur = currentEpubLocation(view);
    location = {
      label: view.location?.textContent || cur.chapterTitle,
      chapterTitle: cur.chapterTitle,
      sectionIndex: cur.sectionIndex,
      totalSections: cur.totalSections,
      inTo: Math.round(cur.inTo * 1000) / 1000,
      cfi: cur.cfi,
      percentage: Math.round(cur.fraction * 1000) / 10,
      fraction: cur.fraction,
    };
  }
  return {
    open: true,
    book: {
      id: view.book.id,
      title: view.book.title || "",
      authors: Array.isArray(view.book.authors) ? view.book.authors : [],
      series: view.book.series || "",
      format,
      fileId: view.fileId ?? null,
    },
    format,
    location,
    furthest,
    spoilerGuard,
    selection: view.selected ? {
      text: view.selected.text || "",
      chapterTitle: view.selected.chapterTitle || "",
      cfi: view.selected.cfi || null,
      pdf: view.selected.pdf ? { page: view.selected.pdf.page + 1, rect: view.selected.pdf.rect } : null,
    } : null,
    annotationCount,
  };
}

function resolveEpubHrefToSection(book, element, href) {
  if (!href) return null;
  try {
    if (typeof book?.resolveHref === "function") {
      const resolved = book.resolveHref(href);
      if (Number.isSafeInteger(resolved?.index) && resolved.index >= 0) return resolved.index;
    }
    if (typeof element?.resolveNavigation === "function") {
      const resolved = element.resolveNavigation(href);
      if (Number.isSafeInteger(resolved?.index) && resolved.index >= 0) return resolved.index;
    }
  } catch {}
  const base = String(href).split("#")[0];
  const sections = book?.sections || [];
  const idx = sections.findIndex(sec => sec?.id === base || sec?.id?.endsWith("/" + base));
  return idx >= 0 ? idx : null;
}

async function resolvePdfDestToPage(doc, dest) {
  if (!doc || dest == null) return null;
  try {
    const target = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    const ref = Array.isArray(target) ? target[0] : null;
    if (ref == null) return null;
    if (typeof ref === "number") return ref + 1;
    const idx = await doc.getPageIndex(ref);
    return Number.isSafeInteger(idx) ? idx + 1 : null;
  } catch {
    return null;
  }
}

async function listChapters(view) {
  if (!view || view.closed || !view.book || !view.engine) {
    throw new Error("当前没有已加载的书籍。");
  }
  const furthest = getFurthest(view);
  const spoilerGuard = getSpoilerGuardEnabled(view);
  if (view.format === "pdf") {
    const doc = view.engine.doc;
    if (!doc) throw new Error("PDF 文档尚未加载完成。");
    const totalPages = doc.numPages || 0;
    const furthestPage = furthest?.page ?? 1;
    const outline = typeof doc.getOutline === "function" ? await doc.getOutline().catch(() => null) : null;
    const chapters = [];
    if (Array.isArray(outline) && outline.length) {
      const walk = async (items, depth) => {
        for (const item of items) {
          const page = await resolvePdfDestToPage(doc, item.dest);
          chapters.push({
            title: String(item.title || "").trim() || (page ? `第 ${page} 页` : "未命名章节"),
            page,
            depth,
            read: page != null ? page <= furthestPage : false,
          });
          if (Array.isArray(item.items) && item.items.length) {
            await walk(item.items, depth + 1);
          }
        }
      };
      await walk(outline, 0);
    } else {
      const step = totalPages <= 20 ? 1 : totalPages <= 100 ? 5 : 10;
      for (let start = 1; start <= totalPages; start += step) {
        const end = Math.min(totalPages, start + step - 1);
        chapters.push({
          title: start === end ? `第 ${start} 页` : `第 ${start}-${end} 页`,
          page: start,
          endPage: end,
          depth: 0,
          read: start <= furthestPage,
          synthetic: true,
        });
      }
    }
    return {
      format: "pdf",
      bookId: view.book.id,
      title: view.book.title || "",
      totalPages,
      furthest,
      spoilerGuard,
      chapters,
    };
  }

  const element = view.engine.element;
  const book = element?.book;
  const sections = book?.sections || [];
  const toc = Array.isArray(book?.toc) && book.toc.length ? book.toc : (Array.isArray(view.contents) ? view.contents : []);
  const furthestSec = furthest?.sectionIndex ?? 0;
  const chapters = [];
  if (toc.length) {
    const walk = (items, depth) => {
      for (const item of items) {
        const section = resolveEpubHrefToSection(book, element, item.href);
        chapters.push({
          title: String(item.label || "").trim() || (section != null ? `第 ${section + 1} 节` : "未命名章节"),
          href: item.href || null,
          section,
          depth,
          read: section != null ? section <= furthestSec : false,
        });
        if (Array.isArray(item.subitems) && item.subitems.length) {
          walk(item.subitems, depth + 1);
        }
      }
    };
    walk(toc, 0);
  } else {
    for (let i = 0; i < sections.length; i++) {
      chapters.push({
        title: `第 ${i + 1} 节`,
        href: sections[i]?.id || null,
        section: i,
        depth: 0,
        read: i <= furthestSec,
        synthetic: true,
      });
    }
  }
  return {
    format: "epub",
    bookId: view.book.id,
    title: view.book.title || "",
    totalSections: sections.length,
    furthest,
    spoilerGuard,
    chapters,
  };
}

function htmlToPlainText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractImagesFromHtml(html, resolveHref) {
  const images = [];
  const regex = /<img\b[^>]*>/gi;
  let match;
  while ((match = regex.exec(String(html || ""))) !== null) {
    const tag = match[0];
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const raw = srcMatch?.[1] || srcMatch?.[2] || "";
    if (!raw) continue;
    const resolved = typeof resolveHref === "function" ? resolveHref(raw) : raw;
    images.push({ href: resolved, rawSrc: raw, alt: altMatch?.[1] || altMatch?.[2] || "" });
  }
  return images;
}

function extractDocTextAndImages(doc, section) {
  const resolveHref = raw => (typeof section?.resolveHref === "function" ? section.resolveHref(raw) : raw);
  if (!doc) return { text: "", images: [] };
  if (typeof doc === "string") {
    return { text: htmlToPlainText(doc), images: extractImagesFromHtml(doc, resolveHref) };
  }
  const root = doc.body || doc.documentElement;
  if (!root) return { text: "", images: [] };
  const images = [];
  if (typeof root.querySelectorAll === "function") {
    for (const img of root.querySelectorAll("img[src]")) {
      const raw = img.getAttribute("src") || "";
      if (!raw) continue;
      images.push({ href: resolveHref(raw), rawSrc: raw, alt: img.getAttribute("alt") || "" });
    }
    for (const img of root.querySelectorAll("image")) {
      const raw = img.getAttribute("href") || img.getAttribute("xlink:href") || img.getAttributeNS?.("http://www.w3.org/1999/xlink", "href") || "";
      if (!raw) continue;
      images.push({ href: resolveHref(raw), rawSrc: raw, alt: "" });
    }
  }
  let text = "";
  if (typeof root.cloneNode === "function") {
    const clone = root.cloneNode(true);
    if (typeof clone.querySelectorAll === "function") {
      for (const el of clone.querySelectorAll("script, style, noscript")) el.remove();
      for (const br of clone.querySelectorAll("br")) br.replaceWith("\n");
      for (const block of clone.querySelectorAll("p, div, li, blockquote, h1, h2, h3, h4, h5, h6, tr")) {
        block.append("\n");
      }
    }
    text = String(clone.textContent || "");
  } else {
    text = String(root.textContent || "");
  }
  text = text
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, images };
}

async function loadEpubSectionContent(book, secIndex) {
  const section = book?.sections?.[secIndex];
  if (!section) throw new Error(`找不到第 ${secIndex} 节。`);
  if (typeof section.text === "string") {
    return {
      text: section.text,
      images: Array.isArray(section.images) ? section.images : [],
    };
  }
  if (typeof section.createDocument === "function") {
    const doc = await section.createDocument();
    return extractDocTextAndImages(doc, section);
  }
  if (typeof book?.loadText === "function" && section.id) {
    const raw = await book.loadText(section.id);
    return {
      text: htmlToPlainText(raw),
      images: extractImagesFromHtml(raw, rawHref => (typeof section.resolveHref === "function" ? section.resolveHref(rawHref) : rawHref)),
    };
  }
  return { text: "", images: [] };
}

function findEpubChapterTitle(book, element, secIndex) {
  const toc = book?.toc || [];
  let matched = "";
  const walk = items => {
    for (const item of items) {
      const idx = resolveEpubHrefToSection(book, element, item.href);
      if (idx != null && idx <= secIndex) matched = item.label || matched;
      if (Array.isArray(item.subitems) && item.subitems.length) walk(item.subitems);
    }
  };
  walk(toc);
  return matched;
}

function resolveSectionArg(view, sectionArg) {
  const book = view.engine?.element?.book;
  const sections = book?.sections || [];
  if (sectionArg == null || sectionArg === "") {
    return currentEpubLocation(view).sectionIndex;
  }
  if (Number.isSafeInteger(sectionArg)) return sectionArg;
  if (typeof sectionArg === "string") {
    const trimmed = sectionArg.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const byHref = resolveEpubHrefToSection(book, view.engine?.element, trimmed);
    if (byHref != null) return byHref;
    const byId = sections.findIndex(sec => sec?.id === trimmed || sec?.id?.includes(trimmed));
    if (byId >= 0) return byId;
    const lower = trimmed.toLowerCase();
    const walkToc = items => {
      for (const item of items || []) {
        if (String(item.label || "").toLowerCase().includes(lower)) {
          const idx = resolveEpubHrefToSection(book, view.engine?.element, item.href);
          if (idx != null) return idx;
        }
        const child = walkToc(item.subitems);
        if (child != null) return child;
      }
      return null;
    };
    const byTitle = walkToc(book?.toc);
    if (byTitle != null) return byTitle;
  }
  throw new Error(`无法解析章节标识：${sectionArg}`);
}

async function extractPdfPageText(doc, pageNum) {
  const page = await doc.getPage(pageNum);
  const content = await page.getTextContent();
  const items = Array.isArray(content?.items) ? content.items : [];
  let text = "";
  for (const item of items) {
    if (typeof item?.str !== "string") continue;
    text += item.str;
    if (item.hasEOL) text += "\n";
    else if (item.str && !/\s$/.test(item.str)) text += " ";
  }
  return text
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readSection(view, options = {}) {
  if (!view || view.closed || !view.book || !view.engine) {
    throw new Error("当前没有已加载的书籍。");
  }
  const {
    section,
    page,
    start_char = 0,
    end_char,
    include_unread = false,
  } = options || {};
  const spoilerGuard = getSpoilerGuardEnabled(view);
  const allowUnread = Boolean(include_unread) || !spoilerGuard;
  const furthest = getFurthest(view);
  const start = Math.max(0, Number.isSafeInteger(start_char) ? start_char : 0);
  const requestedEnd = Number.isSafeInteger(end_char) && end_char > start
    ? Math.min(start + MAX_READ_CHARS, end_char)
    : start + DEFAULT_MAX_CHARS;

  if (view.format === "pdf") {
    const doc = view.engine.doc;
    if (!doc) throw new Error("PDF 文档尚未加载完成。");
    const totalPages = doc.numPages || 0;
    const rawPage = page ?? section ?? currentPdfLocation(view).page;
    const pageNum = typeof rawPage === "string" && /^\d+$/.test(rawPage.trim()) ? Number(rawPage.trim()) : Number(rawPage);
    if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > totalPages) {
      throw new Error(`页码超出范围（有效范围：1 - ${totalPages}）。`);
    }
    const furthestPage = furthest?.page ?? 1;
    if (!allowUnread && pageNum > furthestPage) {
      return {
        format: "pdf",
        page: pageNum,
        section: pageNum,
        total_pages: totalPages,
        blocked: true,
        spoiler_guarded: true,
        truncated_by_spoiler_guard: true,
        furthest,
        text: "",
        message: `防剧透保护已开启：第 ${pageNum} 页超出你当前最远已读位置（第 ${furthestPage} 页）。如需读取未读内容，请确认后传入 include_unread: true。`,
      };
    }
    const fullText = await extractPdfPageText(doc, pageNum);
    const actualEnd = Math.min(fullText.length, requestedEnd);
    const slice = fullText.slice(start, actualEnd);
    return {
      format: "pdf",
      page: pageNum,
      section: pageNum,
      total_pages: totalPages,
      chapter_title: `第 ${pageNum} 页`,
      text: slice,
      start_char: start,
      end_char: actualEnd,
      total_chars: fullText.length,
      readable_chars: fullText.length,
      has_more: actualEnd < fullText.length,
      blocked: false,
      spoiler_guarded: !allowUnread,
      truncated_by_spoiler_guard: false,
      furthest,
    };
  }

  const element = view.engine.element;
  const book = element?.book;
  const sections = book?.sections || [];
  if (!sections.length) throw new Error("EPUB 章节列表为空。");
  const secIndex = resolveSectionArg(view, section);
  if (!Number.isSafeInteger(secIndex) || secIndex < 0 || secIndex >= sections.length) {
    throw new Error(`章节序号超出范围（有效范围：0 - ${sections.length - 1}）。`);
  }
  const furthestSec = furthest?.sectionIndex ?? 0;
  const furthestInTo = clamp(furthest?.inTo ?? 1, 0, 1);
  if (!allowUnread && secIndex > furthestSec) {
    return {
      format: "epub",
      section: secIndex,
      total_sections: sections.length,
      id: sections[secIndex]?.id || null,
      blocked: true,
      spoiler_guarded: true,
      truncated_by_spoiler_guard: true,
      furthest,
      text: "",
      message: `防剧透保护已开启：第 ${secIndex} 节超出你当前最远已读位置（第 ${furthestSec} 节）。如需读取未读内容，请确认后传入 include_unread: true。`,
    };
  }

  const { text: fullText, images } = await loadEpubSectionContent(book, secIndex);
  let readableChars = fullText.length;
  let truncatedBySpoiler = false;
  if (!allowUnread && secIndex === furthestSec && furthestInTo < 1) {
    readableChars = Math.min(fullText.length, Math.max(0, Math.ceil(fullText.length * furthestInTo)));
    truncatedBySpoiler = readableChars < fullText.length;
  }
  const clampedStart = Math.min(start, readableChars);
  const actualEnd = Math.min(readableChars, Math.max(clampedStart, requestedEnd));
  const slice = fullText.slice(clampedStart, actualEnd);
  return {
    format: "epub",
    section: secIndex,
    total_sections: sections.length,
    id: sections[secIndex]?.id || null,
    chapter_title: findEpubChapterTitle(book, element, secIndex),
    text: slice,
    start_char: clampedStart,
    end_char: actualEnd,
    total_chars: fullText.length,
    readable_chars: readableChars,
    has_more: actualEnd < readableChars,
    blocked: false,
    spoiler_guarded: !allowUnread,
    truncated_by_spoiler_guard: truncatedBySpoiler,
    furthest,
    image_count: images.length,
    images: images.map((img, idx) => ({ index: idx, href: img.href, alt: img.alt || "" })),
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchesInText(text, pattern, maxCount) {
  const results = [];
  if (!text || maxCount <= 0) return results;
  pattern.lastIndex = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const matched = match[0];
    if (!matched) {
      pattern.lastIndex++;
      continue;
    }
    const index = match.index;
    const from = Math.max(0, index - 70);
    const to = Math.min(text.length, index + matched.length + 70);
    const prefix = from > 0 ? "…" : "";
    const suffix = to < text.length ? "…" : "";
    results.push({
      match: matched,
      char_offset: index,
      snippet: prefix + text.slice(from, to).replace(/\s+/g, " ").trim() + suffix,
    });
    if (results.length >= maxCount) break;
  }
  return results;
}

async function grepBook(view, options = {}) {
  if (!view || view.closed || !view.book || !view.engine) {
    throw new Error("当前没有已加载的书籍。");
  }
  const { query, regex = false, limit = 20, include_unread = false } = options || {};
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("请提供非空的搜索关键词 query。");
  }
  let pattern;
  try {
    pattern = new RegExp(regex ? query : escapeRegExp(query.trim()), "gi");
  } catch (error) {
    throw new Error("正则表达式无效：" + error.message);
  }
  const maxResults = clamp(Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 20, 1, 100);
  const spoilerGuard = getSpoilerGuardEnabled(view);
  const allowUnread = Boolean(include_unread) || !spoilerGuard;
  const furthest = getFurthest(view);
  const matches = [];
  let truncated = false;

  if (view.format === "pdf") {
    const doc = view.engine.doc;
    if (!doc) throw new Error("PDF 文档尚未加载完成。");
    const totalPages = doc.numPages || 0;
    const maxPage = allowUnread ? totalPages : Math.min(totalPages, furthest?.page ?? 1);
    for (let pageNum = 1; pageNum <= maxPage; pageNum++) {
      const text = await extractPdfPageText(doc, pageNum);
      const hits = findMatchesInText(text, pattern, maxResults - matches.length + 1);
      for (const hit of hits) {
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
        matches.push({
          format: "pdf",
          page: pageNum,
          section: pageNum,
          chapter_title: `第 ${pageNum} 页`,
          ...hit,
        });
      }
      if (truncated) break;
    }
    return {
      format: "pdf",
      query,
      regex: Boolean(regex),
      spoiler_guarded: !allowUnread,
      searched_up_to: { page: maxPage, total_pages: totalPages },
      total_matches: matches.length,
      truncated,
      matches,
    };
  }

  const element = view.engine.element;
  const book = element?.book;
  const sections = book?.sections || [];
  const furthestSec = furthest?.sectionIndex ?? 0;
  const furthestInTo = clamp(furthest?.inTo ?? 1, 0, 1);
  const maxSection = allowUnread ? sections.length - 1 : Math.min(sections.length - 1, furthestSec);
  for (let secIndex = 0; secIndex <= maxSection; secIndex++) {
    const { text: fullText } = await loadEpubSectionContent(book, secIndex);
    const searchable = (!allowUnread && secIndex === furthestSec && furthestInTo < 1)
      ? fullText.slice(0, Math.ceil(fullText.length * furthestInTo))
      : fullText;
    const chapterTitle = findEpubChapterTitle(book, element, secIndex);
    const hits = findMatchesInText(searchable, pattern, maxResults - matches.length + 1);
    for (const hit of hits) {
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      matches.push({
        format: "epub",
        section: secIndex,
        id: sections[secIndex]?.id || null,
        chapter_title: chapterTitle,
        ...hit,
      });
    }
    if (truncated) break;
  }
  return {
    format: "epub",
    query,
    regex: Boolean(regex),
    spoiler_guarded: !allowUnread,
    searched_up_to: { section: maxSection, total_sections: sections.length, inTo: allowUnread ? 1 : furthestInTo },
    total_matches: matches.length,
    truncated,
    matches,
  };
}

function normalizeRegion(region) {
  if (!region || typeof region !== "object") return null;
  const x = clamp(Number(region.x ?? 0), 0, 0.99);
  const y = clamp(Number(region.y ?? 0), 0, 0.99);
  const w = clamp(Number(region.w ?? (1 - x)), 0.01, 1 - x);
  const h = clamp(Number(region.h ?? (1 - y)), 0.01, 1 - y);
  return { x, y, w, h };
}

async function canvasToPngBuffer(canvas) {
  if (typeof canvas.toBuffer === "function") {
    return canvas.toBuffer("image/png");
  }
  if (typeof canvas.toDataURL === "function") {
    const dataUrl = canvas.toDataURL("image/png");
    const prefix = "data:image/png;base64,";
    if (!dataUrl.startsWith(prefix)) throw new Error("Canvas 导出 PNG 失败。");
    return Buffer.from(dataUrl.slice(prefix.length), "base64");
  }
  if (typeof canvas.convertToBlob === "function") {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return Buffer.from(await blob.arrayBuffer());
  }
  throw new Error("当前环境不支持 Canvas 导出 PNG。");
}

function createOffscreenCanvas(view, width, height) {
  if (typeof view?.createCanvas === "function") {
    return view.createCanvas(width, height);
  }
  const ownerDoc = view?.root?.ownerDocument || (typeof document !== "undefined" ? document : null);
  if (ownerDoc?.createElement) {
    const canvas = ownerDoc.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height);
  }
  throw new Error("当前环境不支持离屏 Canvas 渲染。");
}

async function viewPage(view, options = {}) {
  if (!view || view.closed || !view.book || !view.engine) {
    throw new Error("当前没有已加载的书籍。");
  }
  if (view.format !== "pdf") {
    throw new Error("view_page 仅适用于 PDF 书籍；EPUB 请使用 read_section 或 get_image。");
  }
  const doc = view.engine.doc;
  if (!doc) throw new Error("PDF 文档尚未加载完成。");
  const totalPages = doc.numPages || 0;
  const pageNum = Number.isSafeInteger(options.page) ? options.page : currentPdfLocation(view).page;
  if (!Number.isSafeInteger(pageNum) || pageNum < 1 || pageNum > totalPages) {
    throw new Error(`页码超出范围（有效范围：1 - ${totalPages}）。`);
  }
  const spoilerGuard = getSpoilerGuardEnabled(view);
  const allowUnread = Boolean(options.include_unread) || !spoilerGuard;
  const furthest = getFurthest(view);
  const furthestPage = furthest?.page ?? 1;
  if (!allowUnread && pageNum > furthestPage) {
    return {
      blocked: true,
      spoiler_guarded: true,
      page: pageNum,
      total_pages: totalPages,
      furthest,
      message: `防剧透保护已开启：第 ${pageNum} 页超出最远已读位置（第 ${furthestPage} 页）。如需截图，请确认后传入 include_unread: true。`,
    };
  }

  const region = normalizeRegion(options.region);
  const scale = clamp(Number(options.scale ?? (region ? 2.2 : 1.5)), 0.5, 4);
  const page = await doc.getPage(pageNum);
  const viewport = page.getViewport({ scale });
  const fullWidth = Math.max(1, Math.ceil(viewport.width));
  const fullHeight = Math.max(1, Math.ceil(viewport.height));

  let outWidth = fullWidth;
  let outHeight = fullHeight;
  let offsetX = 0;
  let offsetY = 0;
  if (region) {
    offsetX = Math.floor(region.x * fullWidth);
    offsetY = Math.floor(region.y * fullHeight);
    outWidth = Math.max(1, Math.min(fullWidth - offsetX, Math.ceil(region.w * fullWidth)));
    outHeight = Math.max(1, Math.min(fullHeight - offsetY, Math.ceil(region.h * fullHeight)));
  }

  // Cap max pixels to avoid runaway memory use in Electron
  const maxPixels = 12_000_000;
  let pixelScale = 1;
  if (outWidth * outHeight > maxPixels) {
    pixelScale = Math.sqrt(maxPixels / (outWidth * outHeight));
    outWidth = Math.max(1, Math.floor(outWidth * pixelScale));
    outHeight = Math.max(1, Math.floor(outHeight * pixelScale));
  }

  const canvas = createOffscreenCanvas(view, outWidth, outHeight);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法获取离屏 Canvas 2D 上下文。");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, outWidth, outHeight);
  const transform = [pixelScale, 0, 0, pixelScale, -offsetX * pixelScale, -offsetY * pixelScale];
  const renderTask = page.render({ canvas, canvasContext: ctx, viewport, transform });
  await renderTask.promise;

  const png = await canvasToPngBuffer(canvas);
  const dir = await ensureTmpDir();
  const filename = `pdf-b${view.book.id}-p${pageNum}-${randomUUID().slice(0, 8)}.png`;
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, png);

  return {
    blocked: false,
    path: filePath,
    mime: "image/png",
    page: pageNum,
    total_pages: totalPages,
    width: outWidth,
    height: outHeight,
    full_width: fullWidth,
    full_height: fullHeight,
    scale,
    region,
    size_bytes: png.length,
  };
}

function guessMimeFromHref(href, fallback = "application/octet-stream") {
  const ext = path.extname(String(href || "").split("?")[0]).toLowerCase();
  const map = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".avif": "image/avif",
  };
  return map[ext] || fallback;
}

function extFromMime(mime, href) {
  const map = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
    "image/avif": ".avif",
  };
  return map[mime] || path.extname(String(href || "")) || ".bin";
}

async function readEpubAssetBuffer(view, href) {
  const book = view.engine?.element?.book;
  const archive = view.engine?.archive;
  const normalized = decodeURI(String(href || "").replace(/^\/+/, ""));
  let mime = book?.resources?.manifest?.find(item => item.href === normalized)?.mediaType || "";

  if (typeof book?.loadBlob === "function") {
    const blob = await book.loadBlob(normalized, mime || undefined);
    if (blob) {
      mime = blob.type || mime || guessMimeFromHref(normalized);
      const buf = Buffer.isBuffer(blob)
        ? blob
        : blob instanceof Uint8Array
          ? Buffer.from(blob)
          : Buffer.from(await blob.arrayBuffer());
      return { buffer: buf, mime };
    }
  }

  if (archive && typeof archive.getEntries === "function") {
    const entries = await archive.getEntries();
    const entry = entries.find(e => !e.directory && (e.filename === normalized || e.filename.endsWith("/" + normalized)));
    if (entry) {
      let data;
      if (typeof entry.getBuffer === "function") {
        data = await entry.getBuffer();
      } else if (typeof entry.getData === "function") {
        const chunks = [];
        const writer = {
          init() {},
          writeUint8Array(arr) { chunks.push(Buffer.from(arr)); },
          getData() { return Buffer.concat(chunks); },
        };
        data = await entry.getData(writer, { useWebWorkers: false });
      }
      if (data) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        return { buffer: buf, mime: mime || guessMimeFromHref(entry.filename) };
      }
    }
  }

  throw new Error(`在 EPUB 归档中找不到图片资源：${href}`);
}

async function getImage(view, options = {}) {
  if (!view || view.closed || !view.book || !view.engine) {
    throw new Error("当前没有已加载的书籍。");
  }
  if (view.format !== "epub") {
    throw new Error("get_image 仅适用于 EPUB 书籍；PDF 请使用 view_page。");
  }
  const book = view.engine.element?.book;
  const sections = book?.sections || [];
  const spoilerGuard = getSpoilerGuardEnabled(view);
  const allowUnread = Boolean(options.include_unread) || !spoilerGuard;
  const furthest = getFurthest(view);
  const furthestSec = furthest?.sectionIndex ?? 0;

  let targetHref = typeof options.href === "string" && options.href.trim() ? options.href.trim() : null;
  let secIndex = null;
  let imageIndex = Number.isSafeInteger(options.image_index) ? options.image_index : 0;

  if (!targetHref) {
    secIndex = resolveSectionArg(view, options.section);
    if (secIndex < 0 || secIndex >= sections.length) {
      throw new Error(`章节序号超出范围（有效范围：0 - ${sections.length - 1}）。`);
    }
    if (!allowUnread && secIndex > furthestSec) {
      return {
        blocked: true,
        spoiler_guarded: true,
        section: secIndex,
        furthest,
        message: `防剧透保护已开启：第 ${secIndex} 节超出最远已读位置（第 ${furthestSec} 节）。`,
      };
    }
    const { images } = await loadEpubSectionContent(book, secIndex);
    if (!images.length) {
      throw new Error(`第 ${secIndex} 节没有内嵌图片。`);
    }
    if (imageIndex < 0 || imageIndex >= images.length) {
      throw new Error(`图片序号超出范围（该节共有 ${images.length} 张图片，索引 0 - ${images.length - 1}）。`);
    }
    targetHref = images[imageIndex].href;
  } else if (options.section != null) {
    secIndex = resolveSectionArg(view, options.section);
    if (!allowUnread && secIndex > furthestSec) {
      return {
        blocked: true,
        spoiler_guarded: true,
        section: secIndex,
        furthest,
        message: `防剧透保护已开启：第 ${secIndex} 节超出最远已读位置（第 ${furthestSec} 节）。`,
      };
    }
  }

  const { buffer, mime } = await readEpubAssetBuffer(view, targetHref);
  const dir = await ensureTmpDir();
  const ext = extFromMime(mime, targetHref);
  const filename = `epub-b${view.book.id}-img-${randomUUID().slice(0, 8)}${ext}`;
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, buffer);

  return {
    blocked: false,
    path: filePath,
    mime,
    href: targetHref,
    section: secIndex,
    image_index: secIndex != null ? imageIndex : null,
    size_bytes: buffer.length,
  };
}

module.exports = {
  getTmpDir,
  getSpoilerGuardEnabled,
  getFurthest,
  updateFurthest,
  getReadingContext,
  listChapters,
  readSection,
  grepBook,
  viewPage,
  getImage,
};
