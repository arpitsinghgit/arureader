import JSZip, { type JSZipObject } from "jszip";
import DOMPurify from "dompurify";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { BookMetadata, ParsedBook, Section, TocItem } from "../types";

// pdf.js targets current browsers; these guarded shims only fill gaps on
// slightly older WebViews so PDFs never fail to open for runtime reasons.
if (typeof (Promise as any).withResolvers !== "function") {
  (Promise as any).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}
if (typeof (Promise as any).try !== "function") {
  (Promise as any).try = function <T>(fn: (...args: never[]) => T): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (err) {
      return Promise.reject(err);
    }
  };
}
const uint8Proto: any = Uint8Array.prototype as any;
if (typeof uint8Proto.toHex !== "function") {
  uint8Proto.toHex = function (this: Uint8Array): string {
    let out = "";
    for (const byte of this) out += byte.toString(16).padStart(2, "0");
    return out;
  };
}

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export class UnsupportedFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedFormatError";
  }
}

export { IMAGE_EXTS, NEEDS_CONVERSION_EXTS } from "./format";
import { NEEDS_CONVERSION_EXTS, formatOf, titleFromFilename } from "./format";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
}

function sectionText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function elsByLocal(root: ParentNode, local: string): Element[] {
  return Array.from(root.querySelectorAll("*")).filter(
    (el) => el.localName.toLowerCase() === local,
  );
}

function attrByLocal(el: Element, local: string): string | null {
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName.toLowerCase() === local) return attr.value;
  }
  return null;
}

function directChild(el: Element, local: string): Element | undefined {
  return Array.from(el.children).find(
    (child) => child.localName.toLowerCase() === local,
  );
}

function collapse(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function dirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function resolvePath(baseDir: string, href: string): string {
  const clean = href.split("#")[0].split("?")[0].replace(/\\/g, "/");
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    /* keep raw */
  }
  const parts = decoded.startsWith("/")
    ? []
    : baseDir
      ? baseDir.split("/")
      : [];
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}


function findZipFile(zip: JSZip, path: string): JSZipObject | null {
  const direct = zip.file(path);
  if (direct) return direct;
  const norm = (value: string) =>
    value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const target = norm(path);
  let decoded = target;
  try {
    decoded = norm(decodeURIComponent(path));
  } catch {
    /* keep raw */
  }
  return (
    Object.values(zip.files).find((entry) => {
      const name = norm(entry.name);
      return name === target || name === decoded;
    }) ?? null
  );
}

function decodeBytesFallback(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes);
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

async function decodeTextBlob(blob: Blob): Promise<string> {
  return decodeBytesFallback(new Uint8Array(await blob.arrayBuffer()));
}

async function decodeXmlBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const preview = new TextDecoder("windows-1252").decode(bytes.subarray(0, 512));
  const match = /encoding\s*=\s*["']([^"']+)["']/i.exec(preview);
  if (match) {
    try {
      return new TextDecoder(match[1]).decode(bytes);
    } catch {
      /* fall through */
    }
  }
  return decodeBytesFallback(bytes);
}

async function decodeHtmlBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const preview = new TextDecoder("windows-1252").decode(bytes.subarray(0, 4096));
  const match = /charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i.exec(preview);
  if (match && !/^utf-?8$/i.test(match[1])) {
    try {
      return new TextDecoder(match[1]).decode(bytes);
    } catch {
      /* fall through */
    }
  }
  return decodeBytesFallback(bytes);
}

async function coverBlobFromUrl(url: string): Promise<Blob | null> {
  if (!url || !/^(blob:|data:|https?:)/i.test(url)) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    return blob.size > 0 ? blob : null;
  } catch {
    return null;
  }
}

interface ResolvedLinkTarget {
  id: string;
  selector?: string;
}

function linkValue(resolved: ResolvedLinkTarget): string {
  return `chapter:${resolved.id}` + (resolved.selector ? `#${resolved.selector}` : "");
}

function processProcessedHtml(
  rawHtml: string,
  resolveInternal?: (href: string) => string | null,
): { html: string; title?: string; text: string } {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  const imgSrcs = Array.from(doc.querySelectorAll("img")).map((img) => img.getAttribute("src") ?? "");
  const aHrefs = Array.from(doc.querySelectorAll("a")).map((a) => a.getAttribute("href") ?? "");
  const title =
    collapse(doc.querySelector("h1, h2")?.textContent) ||
    collapse(doc.querySelector("title")?.textContent) ||
    undefined;
  const bodyHtml = doc.body?.innerHTML ?? rawHtml;
  const clean = DOMPurify.sanitize(bodyHtml, { ADD_ATTR: ["data-link"] });
  const cleanDoc = new DOMParser().parseFromString(clean, "text/html");
  cleanDoc.querySelectorAll("img").forEach((img, idx) => {
    const orig = imgSrcs[idx] ?? "";
    if (/^(blob:|data:|https?:)/i.test(orig)) img.setAttribute("src", orig);
    else img.removeAttribute("src");
  });
  cleanDoc.querySelectorAll("a").forEach((a, idx) => {
    const orig = aHrefs[idx] ?? "";
    if (/^(https?:|mailto:|tel:)/i.test(orig)) {
      a.setAttribute("href", orig);
      if (/^https?:/i.test(orig)) a.setAttribute("target", "_blank");
      return;
    }
    const routed = resolveInternal ? resolveInternal(orig) : null;
    if (routed) a.setAttribute("data-link", routed);
    a.removeAttribute("href");
  });
  const text = (cleanDoc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
  return { html: cleanDoc.body?.innerHTML ?? clean, title, text };
}

/* ------------------------------- EPUB ---------------------------------- */

interface EpubItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
}

interface EpubStructure {
  title: string;
  author: string;
  series?: string;
  coverBlob: Blob | null;
  spine: EpubItem[];
  toc: TocItem[];
  fileToSection: Map<string, number>;
}

async function epubStructure(zip: JSZip): Promise<EpubStructure> {
  const containerFile = findZipFile(zip, "META-INF/container.xml");
  if (!containerFile) {
    throw new UnsupportedFormatError(
      "This ZIP/EPUB does not contain a valid EPUB structure (META-INF/container.xml is missing).",
    );
  }
  const containerDoc = new DOMParser().parseFromString(
    await containerFile.async("text"),
    "text/xml",
  );
  const rootfilePath = elsByLocal(containerDoc, "rootfile")[0]?.getAttribute("full-path") ?? "";
  if (!rootfilePath) throw new Error("EPUB root file not declared.");
  const opfFile = findZipFile(zip, rootfilePath);
  if (!opfFile) throw new Error("EPUB package file (OPF) is missing.");
  const opfDir = dirOf(rootfilePath);
  const opf = new DOMParser().parseFromString(await opfFile.async("text"), "text/xml");

  const metadataEl = elsByLocal(opf, "metadata")[0];
  const title = metadataEl ? collapse(elsByLocal(metadataEl, "title")[0]?.textContent) : "";
  let author = "";
  if (metadataEl) {
    const creators = elsByLocal(metadataEl, "creator");
    const preferred =
      creators.find((c) => (attrByLocal(c, "role") ?? "").toLowerCase() === "aut") ?? creators[0];
    author = collapse(preferred?.textContent);
  }
  let series: string | undefined;
  if (metadataEl) {
    for (const meta of elsByLocal(metadataEl, "meta")) {
      if ((meta.getAttribute("name") ?? "").toLowerCase() === "calibre:series") {
        series = meta.getAttribute("content") ?? undefined;
      }
    }
  }

  const manifest = new Map<string, EpubItem>();
  for (const item of elsByLocal(opf, "item")) {
    const id = item.getAttribute("id") ?? "";
    const href = item.getAttribute("href") ?? "";
    if (!id || !href) continue;
    manifest.set(id, {
      id,
      href: resolvePath(opfDir, href),
      mediaType: item.getAttribute("media-type") ?? "",
      properties: item.getAttribute("properties") ?? "",
    });
  }

  const spine: EpubItem[] = [];
  const spineEl = elsByLocal(opf, "spine")[0];
  if (spineEl) {
    for (const ref of elsByLocal(spineEl, "itemref")) {
      const idref = ref.getAttribute("idref") ?? "";
      const item = manifest.get(idref);
      if (item) spine.push(item);
    }
  }

  const fileToSection = new Map<string, number>();
  spine.forEach((item, i) => fileToSection.set(item.href, i));

  // Cover
  let coverBlob: Blob | null = null;
  const coverMeta = metadataEl
    ? elsByLocal(metadataEl, "meta").find(
        (m) => (m.getAttribute("name") ?? "").toLowerCase() === "cover",
      )
    : undefined;
  const coverItem =
    (coverMeta ? manifest.get(coverMeta.getAttribute("content") ?? "") : undefined) ??
    [...manifest.values()].find((i) => i.properties.split(/\s+/).includes("cover"));
  if (coverItem) {
    const f = findZipFile(zip, coverItem.href);
    if (f) coverBlob = await f.async("blob");
  }

  // TOC — EPUB3 nav preferred, NCX fallback
  const toc: TocItem[] = [];
  const navItem = [...manifest.values()].find((i) =>
    i.properties.split(/\s+/).includes("nav"),
  );
  if (navItem) {
    const f = findZipFile(zip, navItem.href);
    if (f) {
      const doc = new DOMParser().parseFromString(await f.async("text"), "text/html");
      const navDir = dirOf(navItem.href);
      const scope = doc.querySelector("nav") ?? doc.body ?? doc;
      Array.from(scope.querySelectorAll("a")).forEach((a, i) => {
        const href = a.getAttribute("href") ?? "";
        const sectionIndex = fileToSection.get(resolvePath(navDir, href));
        if (sectionIndex === undefined) return;
        let depth = 0;
        let li: Element | null = a.closest("li");
        while (li) {
          if (li.parentElement && /^(OL|UL)$/.test(li.parentElement.tagName)) depth += 1;
          li = li.parentElement?.closest("li") ?? null;
        }
        toc.push({
          id: `toc-${i}`,
          label: collapse(a.textContent) || `Section ${sectionIndex + 1}`,
          sectionIndex,
          depth: Math.max(0, depth - 1),
        });
      });
    }
  }
  if (toc.length === 0) {
    const ncxItem =
      [...manifest.values()].find((i) => i.mediaType.includes("dtbncx")) ??
      [...manifest.values()].find((i) => /\.ncx$/i.test(i.href));
    if (ncxItem) {
      const f = findZipFile(zip, ncxItem.href);
      if (f) {
        const doc = new DOMParser().parseFromString(await f.async("text"), "text/xml");
        const ncxDir = dirOf(ncxItem.href);
        elsByLocal(doc, "navpoint").forEach((point, i) => {
          const content = elsByLocal(point, "content")[0];
          const src = content?.getAttribute("src") ?? "";
          const sectionIndex = fileToSection.get(resolvePath(ncxDir, src));
          if (sectionIndex === undefined) return;
          let depth = 0;
          let parent: Element | null = point.parentElement;
          while (parent) {
            if (parent.localName.toLowerCase() === "navpoint") depth += 1;
            parent = parent.parentElement;
          }
          toc.push({
            id: `toc-${i}`,
            label: collapse(elsByLocal(point, "text")[0]?.textContent) || `Section ${sectionIndex + 1}`,
            sectionIndex,
            depth,
          });
        });
      }
    }
  }

  return { title, author, series, coverBlob, spine, toc, fileToSection };
}

function makeSection(id: string, title: string, html: string, href?: string): Section {
  return { id, title, html, text: htmlToText(html), href };
}

async function parseEpub(zip: JSZip, structure: EpubStructure): Promise<ParsedBook> {
  const sections: Section[] = [];
  const imageUrls = new Map<string, string>();

  async function blobUrlFor(path: string): Promise<string | null> {
    const cached = imageUrls.get(path);
    if (cached) return cached;
    const f = findZipFile(zip, path);
    if (!f) return null;
    const url = URL.createObjectURL(await f.async("blob"));
    imageUrls.set(path, url);
    return url;
  }

  for (let i = 0; i < structure.spine.length; i++) {
    const item = structure.spine[i];
    const file = findZipFile(zip, item.href);
    if (!file) continue;
    const raw = await file.async("text");
    const doc = new DOMParser().parseFromString(raw, "text/html");
    const itemDir = dirOf(item.href);

    // Internal links become data-link for the reader to route.
    doc.querySelectorAll("a[href]").forEach((a) => {
      const href = a.getAttribute("href") ?? "";
      if (/^(https?:|mailto:|tel:|data:|#)/i.test(href)) {
        if (/^https?:/i.test(href)) a.setAttribute("target", "_blank");
        return;
      }
      a.setAttribute("data-link", resolvePath(itemDir, href));
      a.removeAttribute("href");
    });

    const bodyHtml = doc.body?.innerHTML ?? "";
    const clean = DOMPurify.sanitize(bodyHtml, { ADD_ATTR: ["data-link"] });

    // Swap local images for blob URLs (only our own URLs are injected).
    const cleanDoc = new DOMParser().parseFromString(clean, "text/html");
    for (const img of Array.from(cleanDoc.querySelectorAll("img"))) {
      const src = img.getAttribute("src") ?? "";
      if (!src || /^data:|^blob:|^https?:/i.test(src)) continue;
      const url = await blobUrlFor(resolvePath(itemDir, src));
      if (url) img.setAttribute("src", url);
      else img.removeAttribute("src");
    }
    const html = cleanDoc.body?.innerHTML ?? clean;

    const heading = doc.querySelector("h1, h2")?.textContent;
    const tocLabel = structure.toc.find((t) => t.sectionIndex === i)?.label;
    const title = collapse(heading) || tocLabel || `Section ${i + 1}`;
    sections.push(makeSection(item.href, title, html, item.href));
  }

  if (sections.length === 0) throw new Error("No readable sections were found in this EPUB.");

  return {
    sections,
    toc: structure.toc,
    kind: "reflow",
    title: structure.title || undefined,
    author: structure.author || undefined,
    coverBlob: structure.coverBlob,
    pageCount: sections.length,
  };
}

/* -------------------------------- FB2 ----------------------------------- */

function base64ToBlob(b64: string, type: string): Blob {
  const binary = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

function fb2Metadata(doc: Document): { title: string; author: string; series?: string } {
  const titleInfo = elsByLocal(doc, "title-info")[0];
  if (!titleInfo) return { title: "", author: "" };
  const title = collapse(directChild(titleInfo, "book-title")?.textContent);
  const authorEl = directChild(titleInfo, "author");
  const author = authorEl
    ? [
        directChild(authorEl, "first-name")?.textContent,
        directChild(authorEl, "middle-name")?.textContent,
        directChild(authorEl, "last-name")?.textContent,
      ]
        .filter(Boolean)
        .join(" ")
        .trim()
    : "";
  const sequence = directChild(titleInfo, "sequence");
  return {
    title,
    author: collapse(author),
    series: sequence?.getAttribute("name") ?? undefined,
  };
}

function fb2Inline(node: Node, imageUrls: Map<string, string>): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.textContent ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  const local = el.localName.toLowerCase();
  const inner = Array.from(el.childNodes)
    .map((c) => fb2Inline(c, imageUrls))
    .join("");
  switch (local) {
    case "emphasis":
      return `<em>${inner}</em>`;
    case "strong":
      return `<strong>${inner}</strong>`;
    case "strikethrough":
      return `<s>${inner}</s>`;
    case "a": {
      const href = attrByLocal(el, "href") ?? "";
      return /^https?:/i.test(href) ? `<a href="${escapeHtml(href)}" target="_blank">${inner}</a>` : inner;
    }
    case "image": {
      const href = attrByLocal(el, "href") ?? "";
      const url = imageUrls.get(href);
      return url ? `<img src="${url}" alt="" />` : "";
    }
    case "empty":
      return "<br />";
    case "sup":
      return `<sup>${inner}</sup>`;
    case "sub":
      return `<sub>${inner}</sub>`;
    default:
      return inner;
  }
}

function fb2Block(node: Node, imageUrls: Map<string, string>): string {
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  const local = el.localName.toLowerCase();
  if (local === "section" || local === "title" || local === "binary") return "";
  if (local === "p") return `<p>${fb2InlineChildren(el, imageUrls)}</p>`;
  if (local === "epigraph" || local === "quotation" || local === "annotation") {
    const inner = Array.from(el.children)
      .map((c) => fb2Block(c, imageUrls))
      .join("");
    return `<blockquote>${inner}</blockquote>`;
  }
  if (local === "v") return `<p class="verse">${fb2InlineChildren(el, imageUrls)}</p>`;
  return Array.from(el.childNodes)
    .map((c) => fb2Block(c, imageUrls))
    .join("");
}

function fb2InlineChildren(el: Element, imageUrls: Map<string, string>): string {
  return Array.from(el.childNodes)
    .map((c) => fb2Inline(c, imageUrls))
    .join("");
}

function parseFb2Text(xmlText: string): { parsed: ParsedBook } {
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  const meta = fb2Metadata(doc);

  const imageUrls = new Map<string, string>();
  for (const binary of elsByLocal(doc, "binary")) {
    const id = binary.getAttribute("id") ?? "";
    const type = binary.getAttribute("content-type") ?? "image/jpeg";
    if (!id) continue;
    try {
      imageUrls.set(`#${id}`, URL.createObjectURL(base64ToBlob(binary.textContent ?? "", type)));
    } catch {
      /* corrupt binary — skip */
    }
  }

  const sections: Section[] = [];
  const body = elsByLocal(doc, "body")[0];
  if (!body) throw new Error("No body found in this FB2 file.");

  function walk(container: Element): void {
    for (const child of Array.from(container.children)) {
      if (child.localName.toLowerCase() !== "section") continue;
      const titleEl = directChild(child, "title");
      const titleFromEl = titleEl ? collapse(titleEl.textContent) : "";
      let html = "";
      if (titleFromEl) html += `<h2>${escapeHtml(titleFromEl)}</h2>`;
      for (const node of Array.from(child.childNodes)) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const el = node as Element;
        if (el.localName.toLowerCase() === "section" || el.localName.toLowerCase() === "title") continue;
        html += fb2Block(el, imageUrls);
      }
      sections.push(
        makeSection(
          `fb2-${sections.length}`,
          titleFromEl || `Section ${sections.length + 1}`,
          html || "<p></p>",
        ),
      );
      walk(child);
    }
  }
  walk(body);

  if (sections.length === 0) throw new Error("No readable sections were found in this FB2 file.");
  return {
    parsed: {
      sections,
      toc: sections.map((s, i) => ({ id: `toc-${i}`, label: s.title, sectionIndex: i, depth: 0 })),
      kind: "reflow",
      title: meta.title || undefined,
      author: meta.author || undefined,
      pageCount: sections.length,
    },
  };
}

/* -------------------------------- CBZ ----------------------------------- */

function mimeForImage(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}

function comicInfoTitle(xml: string | undefined): string | undefined {
  if (!xml) return undefined;
  try {
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    return doc.querySelector("Title")?.textContent?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function imageBookFromEntries(
  entries: Array<{ name: string; blob: Blob }>,
  comicInfoXml?: string,
): Promise<ParsedBook> {
  const sorted = [...entries].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  if (sorted.length === 0) throw new Error("No images were found in this comic archive.");
  const sections: Section[] = sorted.map((entry, i) => ({
    id: `page-${i}`,
    title: `Page ${i + 1}`,
    imageUrl: URL.createObjectURL(entry.blob),
    text: `Page ${i + 1}`,
  }));
  return {
    sections,
    toc: sections.map((sec, i) => ({ id: `toc-${i}`, label: sec.title, sectionIndex: i, depth: 0 })),
    kind: "images",
    title: comicInfoTitle(comicInfoXml),
    coverBlob: sorted[0].blob,
    pageCount: sections.length,
  };
}

async function parseCbz(zip: JSZip): Promise<ParsedBook> {
  const files = Object.values(zip.files).filter((f) => {
    if (f.dir) return false;
    const parts = f.name.split(/[\\/]/);
    if (parts.some((part) => part.startsWith(".") || part === "__MACOSX")) return false;
    const base = parts[parts.length - 1];
    if (base.startsWith("._")) return false;
    return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(base);
  });
  const entries: Array<{ name: string; blob: Blob }> = [];
  for (const f of files) entries.push({ name: f.name, blob: await f.async("blob") });
  const infoFile = findZipFile(zip, "ComicInfo.xml");
  const infoXml = infoFile ? await infoFile.async("string").catch(() => undefined) : undefined;
  return imageBookFromEntries(entries, infoXml);
}

async function parseComicArchive(blob: Blob, metadataOnly = false): Promise<ParsedBook> {
  const { createExtractorFromData } = await import("node-unrar-js");
  const wasmModule: any = await import("node-unrar-js/dist/js/unrar.wasm?url");
  const wasmUrl: string = wasmModule.default ?? wasmModule;
  const wasmBinary = await (await fetch(wasmUrl)).arrayBuffer();
  const extractor = await createExtractorFromData({
    data: await blob.arrayBuffer(),
    wasmBinary,
  });
  const headers = Array.from(extractor.getFileList().fileHeaders).filter(
    (h) => !h.flags.directory,
  );
  const isImageName = (n: string) => /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(n);
  const isJunk = (n: string) => {
    const parts = n.split(/[\\/]/);
    return (
      parts.some((part) => part.startsWith(".") || part === "__MACOSX") ||
      parts[parts.length - 1].startsWith("._")
    );
  };
  const images = headers
    .filter((h) => isImageName(h.name) && !isJunk(h.name))
    .map((h) => h.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const infoName = headers.find((h) => /comicinfo\.xml$/i.test(h.name))?.name;
  if (images.length === 0) throw new Error("No images were found in this comic archive.");
  const toBlob = (bytes: Uint8Array, name: string) =>
    new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
      type: mimeForImage(name),
    });
  if (metadataOnly) {
    const wanted = [images[0], infoName].filter(Boolean) as string[];
    const extracted = Array.from(extractor.extract({ files: wanted }).files);
    const cover = extracted.find((f) => f.extraction && isImageName(f.fileHeader.name));
    const info = extracted.find((f) => f.extraction && /comicinfo\.xml$/i.test(f.fileHeader.name));
    return {
      sections: [],
      toc: [],
      kind: "images",
      title: comicInfoTitle(info?.extraction ? new TextDecoder().decode(info.extraction as Uint8Array) : undefined),
      coverBlob: cover?.extraction ? toBlob(cover.extraction as Uint8Array, cover.fileHeader.name) : null,
      pageCount: images.length,
    };
  }
  const wanted = [...images, ...(infoName ? [infoName] : [])];
  const extracted = Array.from(extractor.extract({ files: wanted }).files);
  const entries = extracted
    .filter((f) => f.extraction && isImageName(f.fileHeader.name))
    .map((f) => ({ name: f.fileHeader.name, blob: toBlob(f.extraction as Uint8Array, f.fileHeader.name) }));
  const info = extracted.find((f) => f.extraction && /comicinfo\.xml$/i.test(f.fileHeader.name));
  return imageBookFromEntries(
    entries,
    info?.extraction ? new TextDecoder().decode(info.extraction as Uint8Array) : undefined,
  );
}

/* -------------------------------- PDF ----------------------------------- */

type PdfDoc = Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>;

async function renderPdfCover(doc: PdfDoc): Promise<Blob | null> {
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 640 / Math.max(1, base.width));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    await page.render({ canvasContext: ctx, viewport } as never).promise;
    page.cleanup();
    return await new Promise<Blob | null>((res) =>
      canvas.toBlob((b) => res(b), "image/jpeg", 0.82),
    );
  } catch {
    return null;
  }
}

/** Render a PDF's first page as a JPEG thumbnail (used for library covers). */
export async function pdfCoverBlob(blob: Blob): Promise<Blob | null> {
  try {
    const data = new Uint8Array(await blob.arrayBuffer());
    const doc = await pdfjsLib.getDocument({ data }).promise;
    try {
      return await renderPdfCover(doc);
    } finally {
      await doc.destroy().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

interface PdfOutlineItem {
  title: string;
  dest?: unknown;
  items?: PdfOutlineItem[];
}

async function pdfOutlineToc(pdf: PdfDoc, pageCount: number): Promise<TocItem[]> {
  const toc: TocItem[] = [];
  try {
    const outline = (await pdf.getOutline()) as PdfOutlineItem[] | null;
    if (outline?.length) {
      let count = 0;
      const walk = async (items: PdfOutlineItem[], depth: number): Promise<void> => {
        for (const item of items) {
          if (count >= 300) return;
          let sectionIndex = 0;
          try {
            const dest = (
              typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest
            ) as unknown[];
            if (Array.isArray(dest) && dest[0]) {
              sectionIndex = await pdf.getPageIndex(dest[0] as never);
            }
          } catch {
            /* keep first page */
          }
          toc.push({
            id: `pdf-toc-${toc.length}`,
            label: item.title?.trim() || "Section",
            sectionIndex: Math.min(Math.max(0, sectionIndex), Math.max(0, pageCount - 1)),
            depth,
          });
          count++;
          if (item.items?.length) await walk(item.items, depth + 1);
        }
      };
      await walk(outline, 0);
    }
  } catch {
    /* outline optional */
  }
  if (toc.length === 0) {
    const step = Math.max(1, Math.ceil(pageCount / 100));
    for (let i = 0; i < pageCount; i += step) {
      toc.push({ id: `pdf-toc-${i}`, label: `Page ${i + 1}`, sectionIndex: i, depth: 0 });
    }
  }
  return toc;
}

async function pdfMetaTitleAuthor(pdf: PdfDoc): Promise<{ title?: string; author?: string }> {
  try {
    const meta = (await pdf.getMetadata()) as unknown as { info?: Record<string, unknown> } | null;
    const info = meta?.info ?? {};
    return {
      title: typeof info.Title === "string" && info.Title.trim() ? info.Title.trim() : undefined,
      author: typeof info.Author === "string" && info.Author.trim() ? info.Author.trim() : undefined,
    };
  } catch {
    return {};
  }
}

/** Light open: metadata + outline only, so huge PDFs open instantly in original-page mode. */
async function parsePdfFast(blob: Blob): Promise<ParsedBook> {
  const data = new Uint8Array(await blob.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const { title, author } = await pdfMetaTitleAuthor(pdf);
  const pageCount = pdf.numPages;
  const toc = await pdfOutlineToc(pdf, pageCount);
  await pdf.destroy().catch(() => undefined);
  const sections: Section[] = Array.from({ length: pageCount }, (_, i) => ({
    id: `pdf-page-${i + 1}`,
    title: `Page ${i + 1}`,
    text: "",
    html: "",
  }));
  return { sections, toc, kind: "reflow", title, author, pageCount };
}

/** Full text extraction (parallel) for text/reflow mode and search. Scanned pages fall back to images. */
export async function parsePdfText(blob: Blob): Promise<ParsedBook> {
  const data = new Uint8Array(await blob.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const { title, author } = await pdfMetaTitleAuthor(pdf);
  const pageCount = pdf.numPages;

  const extractPage = async (p: number): Promise<Section> => {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const lines: string[] = [];
    let current = "";
    for (const item of content.items) {
      const textItem = item as { str?: string; hasEOL?: boolean };
      if (typeof textItem.str !== "string") continue;
      current += textItem.str;
      if (textItem.hasEOL) {
        lines.push(current);
        current = "";
      }
    }
    if (current.trim()) lines.push(current);

    const paragraphs: string[] = [];
    let buffer = "";
    const flush = () => {
      if (buffer.trim()) paragraphs.push(buffer.trim());
      buffer = "";
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flush();
        continue;
      }
      buffer = buffer ? `${buffer} ${trimmed}` : trimmed;
      if (/[.!?…]["”)]?$/.test(trimmed) || buffer.length > 240) flush();
    }
    flush();
    const joined = paragraphs.join(" ");

    if (!joined.trim()) {
      try {
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(2.5, 1400 / Math.max(1, base.width));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext("2d");
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport } as never).promise;
          const imgBlob = await new Promise<Blob | null>((res) =>
            canvas.toBlob((b) => res(b), "image/jpeg", 0.85),
          );
          if (imgBlob) {
            page.cleanup();
            return {
              id: `pdf-page-${p}`,
              title: `Page ${p}`,
              imageUrl: URL.createObjectURL(imgBlob),
              text: `Page ${p}`,
            };
          }
        }
      } catch {
        /* fall through to an empty text page */
      }
    }
    page.cleanup();
    return {
      id: `pdf-page-${p}`,
      title: `Page ${p}`,
      html: paragraphs.map((para) => `<p>${escapeHtml(para)}</p>`).join("") || "<p></p>",
      text: sectionText(joined),
    };
  };

  const ordered: Array<Section | null> = new Array(pageCount).fill(null);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= pageCount) return;
      try {
        ordered[i] = await extractPage(i + 1);
      } catch {
        ordered[i] = { id: `pdf-page-${i + 1}`, title: `Page ${i + 1}`, html: "<p></p>", text: "" };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pageCount) }, () => worker()));
  const toc = await pdfOutlineToc(pdf, pageCount);
  await pdf.destroy().catch(() => undefined);
  const sections = ordered.filter((sec): sec is Section => sec !== null);
  const imagePages = sections.filter((sec) => sec.imageUrl).length;
  const mostlyScanned = imagePages > 0 && imagePages >= Math.floor(sections.length / 2);
  return {
    sections,
    toc,
    kind: mostlyScanned ? "images" : "reflow",
    title,
    author,
    pageCount,
  };
}

/* -------------------------------- DOCX ---------------------------------- */

async function parseDocx(blob: Blob): Promise<ParsedBook> {
  const mod: any = await import("mammoth");
  const convertToHtml = mod.convertToHtml ?? mod.default?.convertToHtml;
  if (typeof convertToHtml !== "function") throw new Error("DOCX converter failed to load.");
  const result = await convertToHtml({ buffer: new Uint8Array(await blob.arrayBuffer()) });
  const clean = DOMPurify.sanitize(result.value);
  const doc = new DOMParser().parseFromString(clean, "text/html");
  const sections: Section[] = [];
  let currentTitle = "Document";
  let currentHtml = "";
  const flush = () => {
    if (currentHtml.trim()) {
      sections.push(makeSection(`docx-${sections.length}`, currentTitle, currentHtml));
    }
  };
  Array.from(doc.body.childNodes).forEach((node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (/^H[12]$/.test(el.tagName)) {
        flush();
        currentTitle = collapse(el.textContent) || "Section";
        currentHtml = el.outerHTML;
        return;
      }
      currentHtml += el.outerHTML;
    } else if (node.textContent?.trim()) {
      currentHtml += `<p>${escapeHtml(node.textContent.trim())}</p>`;
    }
  });
  flush();
  if (sections.length === 0) throw new Error("No readable content was found in this document.");
  return {
    sections,
    toc: sections.map((s, i) => ({ id: `toc-${i}`, label: s.title, sectionIndex: i, depth: 0 })),
    kind: "reflow",
    pageCount: sections.length,
  };
}

/* ------------------------------ plain text ------------------------------- */

const CHAPTER_RE =
  /^(chapter|part|book|section|appendix|prologue|epilogue)\b[\s\S]{0,60}$/i;

function parseTextBook(text: string, sectionPrefix: string): { sections: Section[]; firstHeading?: string } {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((para) => para.trim())
    .filter(Boolean);

  const sections: Section[] = [];
  let title = "Section 1";
  let body: string[] = [];
  let length = 0;
  let firstHeading: string | undefined;

  const flush = () => {
    if (body.length === 0) return;
    const html = body
      .map((para) => {
        const firstLine = para.split("\n")[0].trim();
        if (CHAPTER_RE.test(firstLine) && para.split("\n").length <= 3 && firstLine.length <= 70) {
          const rest = para.split("\n").slice(1).join("\n").trim();
          return `<h2>${escapeHtml(firstLine)}</h2>${rest ? `<p>${escapeHtml(rest.replace(/\s*\n\s*/g, " "))}</p>` : ""}`;
        }
        return `<p>${escapeHtml(para.replace(/\s*\n\s*/g, " "))}</p>`;
      })
      .join("");
    sections.push(makeSection(`${sectionPrefix}-${sections.length}`, title, html));
    body = [];
    length = 0;
  };

  for (const para of paragraphs) {
    const firstLine = para.split("\n")[0].trim();
    const isHeading =
      CHAPTER_RE.test(firstLine) && firstLine.length <= 70 && para.split("\n").length <= 3;
    if (isHeading && body.length > 0) {
      flush();
      title = firstLine;
      if (!firstHeading) firstHeading = firstLine;
    } else if (!firstHeading && sections.length === 0 && body.length === 0 && firstLine.length <= 70) {
      firstHeading = firstLine;
    }
    if (length > 14000 && body.length > 0) {
      flush();
      title = `Section ${sections.length + 1}`;
    }
    body.push(para);
    length += para.length;
  }
  flush();
  return { sections, firstHeading };
}

function formatInline(raw: string): string {
  let out = escapeHtml(raw);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/(^|[^_])_([^_\n]+)_/g, "$1<em>$2</em>");
  out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank">$1</a>');
  return out;
}

function parseMarkdown(text: string): { sections: Section[]; firstHeading?: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const sections: Section[] = [];
  let title = "Document";
  let parts: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let inFence = false;
  let fenceBuffer: string[] = [];
  let firstHeading: string | undefined;

  const flushParagraph = () => {
    if (paragraph.length) {
      parts.push(`<p>${formatInline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      parts.push(`<ul>${list.map((item) => `<li>${formatInline(item)}</li>`).join("")}</ul>`);
      list = [];
    }
  };
  const flushSection = () => {
    flushParagraph();
    flushList();
    if (parts.length) {
      sections.push(makeSection(`md-${sections.length}`, title, parts.join("")));
      parts = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine;
    if (/^```/.test(line.trim())) {
      if (inFence) {
        parts.push(`<pre><code>${escapeHtml(fenceBuffer.join("\n"))}</code></pre>`);
        fenceBuffer = [];
        inFence = false;
      } else {
        flushParagraph();
        flushList();
        inFence = true;
      }
      continue;
    }
    if (inFence) {
      fenceBuffer.push(line);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      const headingText = heading[2].replace(/[#\s]+$/, "");
      if (level <= 2) {
        flushSection();
        title = headingText;
        if (!firstHeading) firstHeading = headingText;
        parts.push(`<h${level}>${formatInline(headingText)}</h${level}>`);
      } else {
        parts.push(`<h${level + 1}>${formatInline(headingText)}</h${level + 1}>`);
      }
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushParagraph();
      flushList();
      parts.push("<hr />");
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushParagraph();
      flushList();
      parts.push(`<blockquote><p>${formatInline(quote[1])}</p></blockquote>`);
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      list.push(item[1]);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  if (inFence && fenceBuffer.length) {
    parts.push(`<pre><code>${escapeHtml(fenceBuffer.join("\n"))}</code></pre>`);
  }
  flushSection();
  return { sections, firstHeading };
}

function parseHtmlText(raw: string): ParsedBook {
  const start = raw.search(/<!doctype html|<html[\s>]/i);
  const htmlText = start > 0 ? raw.slice(start) : raw;
  const doc = new DOMParser().parseFromString(htmlText, "text/html");
  const title = collapse(doc.title) || undefined;

  const bodyHtml = DOMPurify.sanitize(doc.body?.innerHTML ?? "", { ADD_ATTR: ["data-link"] });
  const cleanDoc = new DOMParser().parseFromString(bodyHtml, "text/html");
  cleanDoc.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") ?? "";
    if (!/^data:|^blob:|^https?:/i.test(src)) img.remove();
  });
  // Assign heading ids on the same document we serialize, so TOC anchors exist.
  const toc: TocItem[] = [];
  cleanDoc.querySelectorAll("h1, h2, h3").forEach((heading, i) => {
    if (!heading.id) heading.id = `heading-${i}`;
    toc.push({
      id: `toc-${i}`,
      label: collapse(heading.textContent) || `Heading ${i + 1}`,
      sectionIndex: 0,
      depth: heading.tagName === "H1" ? 0 : heading.tagName === "H2" ? 1 : 2,
      anchorId: heading.id,
    });
  });
  const html = cleanDoc.body?.innerHTML ?? bodyHtml;
  const section = makeSection("html-0", title ?? "Document", html);

  return { sections: [section], toc, kind: "reflow", title, pageCount: 1 };
}

function parseRtf(raw: string): string {
  const DESTINATIONS = new Set([
    "fonttbl", "colortbl", "stylesheet", "info", "datastore", "themedata", "generator",
    "latentstyles", "listtable", "listoverridetable", "rsidtbl", "revtbl", "pgptbl",
    "nonesttables", "xmlnstbl", "category", "xmlattrname", "xmlattrvalue", "xmlname",
    "xmlopen", "xmlclose", "xmlsdsect", "pict",
  ]);
  let out = "";
  const stack: Array<{ skip: boolean }> = [];
  const skipping = () => stack.some((group) => group.skip);
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "{") {
      let skip = skipping();
      let j = i + 1;
      if (raw[j] === "\\" && raw[j + 1] === "*") {
        skip = true; // {\* ...} is a destination group
      } else if (raw[j] === "\\") {
        const word = /^[a-zA-Z]+/.exec(raw.slice(j + 1));
        if (word && DESTINATIONS.has(word[0])) skip = true;
      }
      stack.push({ skip });
      i += 1;
      continue;
    }
    if (ch === "}") {
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = raw[i + 1] ?? "";
      if (next === "'") {
        const code = parseInt(raw.slice(i + 2, i + 4), 16);
        if (!skipping() && !Number.isNaN(code)) out += String.fromCharCode(code);
        i += 4;
        continue;
      }
      const control = /^([a-zA-Z]+)(-?\d+)? ?/.exec(raw.slice(i + 1));
      if (control) {
        const word = control[1];
        if (!skipping()) {
          if (word === "par") out += "\n\n";
          else if (word === "line") out += "\n";
          else if (word === "tab") out += "\t";
          else if (word === "u") {
            const code = parseInt(control[2] ?? "0", 10);
            out += String.fromCharCode(code < 0 ? code + 65536 : code);
            let after = i + 1 + control[0].length;
            if (raw[after] === "?") after += 1; // skip the '?' fallback char
            i = after;
            continue;
          }
        }
        i += 1 + control[0].length;
        continue;
      }
      if (!skipping()) {
        if (next === "~") out += "\u00a0";
        else if (next === "-") out += "\u00ad";
        else if (next === "_") out += "-";
        else if (next) out += next;
      }
      i += 2;
      continue;
    }
    if (!skipping()) out += ch;
    i += 1;
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}


async function parseEpubLingo(blob: Blob, filename: string): Promise<ParsedBook> {
  const { initEpubFile } = await import("@lingo-reader/epub-parser");
  const file = blob instanceof File ? blob : new File([blob], filename, { type: blob.type || "application/epub+zip" });
  const book: any = await initEpubFile(file);
  const meta: any = book.getMetadata?.() ?? {};
  const spine: any[] = book.getSpine?.() ?? [];
  const idToSpineIndex = new Map<string, number>();
  spine.forEach((item: any, i: number) => {
    if (item?.id !== undefined && item?.id !== null) idToSpineIndex.set(String(item.id), i);
  });
  const resolve = (href: string): ResolvedLinkTarget | undefined => {
    try {
      const r = book.resolveHref?.(href);
      return r ? { id: String(r.id), selector: r.selector } : undefined;
    } catch {
      return undefined;
    }
  };
  const labelByChapterId = new Map<string, string>();
  const tocRaw: Array<{ label: string; depth: number; chapterId: string; selector?: string }> = [];
  const walkToc = (items: any[], depth: number): void => {
    for (const item of items ?? []) {
      const r = item.href ? resolve(String(item.href)) : undefined;
      if (r) {
        if (!labelByChapterId.has(r.id)) labelByChapterId.set(r.id, String(item.label ?? ""));
        tocRaw.push({ label: String(item.label ?? ""), depth, chapterId: r.id, selector: r.selector });
      }
      if (item.children?.length) walkToc(item.children, depth + 1);
    }
  };
  walkToc(book.getToc?.() ?? [], 0);

  const ordered: Array<Section | null> = new Array(spine.length).fill(null);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= spine.length) return;
      const item = spine[i];
      const media = String(item.mediaType ?? "");
      if (media && !/xhtml|html/i.test(media)) continue;
      let chapter: any;
      try {
        chapter = await book.loadChapter(item.id);
      } catch {
        continue;
      }
      if (!chapter?.html) continue;
      const processed = processProcessedHtml(chapter.html, (href) => {
        const r = resolve(href);
        return r ? linkValue(r) : null;
      });
      if (!processed.html.trim()) continue;
      const chapterId = String(item.id);
      ordered[i] = {
        id: `chapter:${chapterId}`,
        href: `chapter:${chapterId}`,
        title:
          processed.title ||
          labelByChapterId.get(chapterId) ||
          String(item.href ?? "")
            .split("/")
            .pop()
            ?.replace(/\.(xhtml?|html)$/i, "") ||
          `Section ${i + 1}`,
        html: processed.html,
        text: processed.text,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, spine.length) }, () => worker()));
  const sections = ordered.filter((sec): sec is Section => sec !== null);
  const sectionIndexById = new Map<string, number>();
  sections.forEach((sec, idx) => sectionIndexById.set(sec.id.slice("chapter:".length), idx));
  if (sections.length === 0) throw new Error("No readable chapters found in this EPUB.");

  const toc: TocItem[] = [];
  for (const raw of tocRaw) {
    const idx = sectionIndexById.get(raw.chapterId);
    if (idx === undefined) continue;
    toc.push({
      id: `toc-${toc.length}`,
      label: raw.label || sections[idx].title,
      sectionIndex: idx,
      depth: raw.depth,
      anchorId: raw.selector,
    });
  }

  const creators: any[] = Array.isArray(meta.creator) ? meta.creator : [];
  const preferAut = creators.filter((c: any) => /aut/i.test(String(c?.role ?? "")));
  const authorList = (preferAut.length ? preferAut : creators)
    .map((c: any) => (typeof c === "string" ? c : String(c?.contributor ?? "")))
    .filter(Boolean);
  const coverBlob = await coverBlobFromUrl(String(book.getCoverImage?.() ?? ""));

  return {
    sections,
    toc,
    kind: "reflow",
    title: meta.title || undefined,
    author: authorList.join(", ") || undefined,
    coverBlob,
    pageCount: sections.length,
  };
}

async function parseMobiLingo(
  blob: Blob,
  _filename: string,
  preferKf8: boolean,
  metadataOnly = false,
): Promise<ParsedBook> {
  const { initMobiFile, initKf8File } = await import("@lingo-reader/mobi-parser");
  // The library's File path is unreliable (its buffer helper assumes .buffer);
  // bytes are the documented, working input shape.
  const file = new Uint8Array(await blob.arrayBuffer());
  const attempts: Array<(f: Uint8Array) => Promise<any>> = preferKf8
    ? [(f: Uint8Array) => initKf8File(f), (f: Uint8Array) => initMobiFile(f)]
    : [(f: Uint8Array) => initMobiFile(f), (f: Uint8Array) => initKf8File(f)];
  let lastError: unknown = null;

  for (const init of attempts) {
    try {
      const book: any = await init(file);
      const spine: any[] = book.getSpine?.() ?? [];
      if (!spine.length) throw new Error("empty spine");
      const meta: any = book.getMetadata?.() ?? {};
      const title = meta.title || undefined;
      const author = (Array.isArray(meta.author) ? meta.author.join(", ") : meta.author) || undefined;
      const coverRef = String(book.getCoverImage?.() ?? "");
      let coverBlob = await coverBlobFromUrl(coverRef);
      if (!coverBlob && /^[A-Za-z0-9+/=\s]+$/.test(coverRef) && coverRef.length > 200) {
        try {
          const binary = atob(coverRef.replace(/\s/g, ""));
          const raw = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) raw[i] = binary.charCodeAt(i);
          coverBlob = new Blob([raw], { type: "image/jpeg" });
        } catch {
          /* not a cover */
        }
      }

      if (metadataOnly) {
        return { sections: [], toc: [], kind: "reflow", title, author, coverBlob, pageCount: spine.length };
      }

      const idToSpineIndex = new Map<string, number>();
      spine.forEach((item: any, i: number) => {
        if (item?.id !== undefined && item?.id !== null) idToSpineIndex.set(String(item.id), i);
      });
      const resolve = (href: string): ResolvedLinkTarget | undefined => {
        try {
          const r = book.resolveHref?.(href);
          return r ? { id: String(r.id), selector: r.selector } : undefined;
        } catch {
          return undefined;
        }
      };
      const labelByChapterId = new Map<string, string>();
      const tocRaw: Array<{ label: string; depth: number; chapterId: string; selector?: string }> = [];
      const walkToc = (items: any[], depth: number): void => {
        for (const item of items ?? []) {
          const r = item.href ? resolve(String(item.href)) : undefined;
          if (r) {
            if (!labelByChapterId.has(r.id)) labelByChapterId.set(r.id, String(item.label ?? ""));
            tocRaw.push({ label: String(item.label ?? ""), depth, chapterId: r.id, selector: r.selector });
          }
          if (item.children?.length) walkToc(item.children, depth + 1);
        }
      };
      walkToc(book.getToc?.() ?? [], 0);

      const sections: Section[] = [];
      const sectionIndexById = new Map<string, number>();
      let mobiCount = 0;
      for (const item of spine) {
        if (++mobiCount % 16 === 0) await new Promise((r) => setTimeout(r, 0));
        let chapter: any;
        try {
          chapter = book.loadChapter(item.id);
          if (chapter && typeof chapter.then === "function") chapter = await chapter;
        } catch {
          continue;
        }
        if (!chapter?.html) continue;
        const processed = processProcessedHtml(chapter.html, (href) => {
          const r = resolve(href);
          return r ? linkValue(r) : null;
        });
        if (!processed.html.trim()) continue;
        const chapterId = String(item.id);
        sectionIndexById.set(chapterId, sections.length);
        sections.push({
          id: `chapter:${chapterId}`,
          href: `chapter:${chapterId}`,
          title: processed.title || labelByChapterId.get(chapterId) || `Section ${sections.length + 1}`,
          html: processed.html,
          text: processed.text,
        });
      }
      if (sections.length === 0) throw new Error("no readable chapters");

      const toc: TocItem[] = [];
      for (const raw of tocRaw) {
        const idx = sectionIndexById.get(raw.chapterId);
        if (idx === undefined) continue;
        toc.push({
          id: `toc-${toc.length}`,
          label: raw.label || sections[idx].title,
          sectionIndex: idx,
          depth: raw.depth,
          anchorId: raw.selector,
        });
      }

      return { sections, toc, kind: "reflow", title, author, coverBlob, pageCount: sections.length };
    } catch (err) {
      lastError = err;
    }
  }
  throw new UnsupportedFormatError(
    `Couldn't decode this Kindle file${lastError instanceof Error ? ` (${lastError.message.slice(0, 120)})` : ""}. It may be DRM-protected or an unusual variant — DRM-free MOBI/AZW3 (e.g. converted with Calibre) work best.`,
  );
}

/* ------------------------------ public API ------------------------------ */

export async function parseBook(blob: Blob, filename: string): Promise<ParsedBook> {
  const ext = formatOf(filename);

  if (NEEDS_CONVERSION_EXTS.has(ext)) {
    throw new UnsupportedFormatError(
      `${ext} files are imported and kept safely, but full in-app decoding arrives with the conversion pipeline (Calibre / WASM). Convert this book to EPUB or PDF to read it now.`,
    );
  }

  if (ext === "CBR") return parseComicArchive(blob, false);

  if (["EPUB", "KEPUB", "FBZ", "CBZ", "ZIP"].includes(ext)) {
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(blob);
    } catch {
      throw new UnsupportedFormatError("This archive could not be opened as EPUB/CBZ.");
    }
    if (findZipFile(zip, "META-INF/container.xml")) {
      try {
        return await parseEpubLingo(blob, filename);
      } catch {
        return parseEpub(zip, await epubStructure(zip));
      }
    }
    const fb2Entry = Object.values(zip.files).find((f) => /\.fb2$/i.test(f.name));
    if (fb2Entry) return parseFb2Text(await fb2Entry.async("text")).parsed;
    const imageEntry = Object.values(zip.files).find((f) =>
      /\.(png|jpe?g|webp|gif)$/i.test(f.name),
    );
    if (imageEntry) return parseCbz(zip);
    throw new UnsupportedFormatError("This ZIP does not look like an EPUB, FB2 or CBZ book.");
  }

  switch (ext) {
    case "FB2":
      return parseFb2Text(await decodeXmlBlob(blob)).parsed;
    case "PDF":
      return parsePdfFast(blob);
    case "DOCX":
      return parseDocx(blob);
    case "TXT":
    case "TEXT": {
      const { sections, firstHeading } = parseTextBook(await decodeTextBlob(blob), "txt");
      return {
        sections,
        toc: sections.map((s, i) => ({ id: `toc-${i}`, label: s.title, sectionIndex: i, depth: 0 })),
        kind: "reflow",
        title: firstHeading,
        pageCount: sections.length,
      };
    }
    case "MD":
    case "MARKDOWN": {
      const { sections, firstHeading } = parseMarkdown(await decodeTextBlob(blob));
      return {
        sections,
        toc: sections.map((s, i) => ({ id: `toc-${i}`, label: s.title, sectionIndex: i, depth: 0 })),
        kind: "reflow",
        title: firstHeading,
        pageCount: sections.length,
      };
    }
    case "HTML":
    case "HTM":
    case "MHT":
    case "MHTML":
    case "XHTML":
      return parseHtmlText(await decodeHtmlBlob(blob));
    case "RTF": {
      const { sections } = parseTextBook(parseRtf(await decodeTextBlob(blob)), "rtf");
      return {
        sections,
        toc: sections.map((s, i) => ({ id: `toc-${i}`, label: s.title, sectionIndex: i, depth: 0 })),
        kind: "reflow",
        pageCount: sections.length,
      };
    }
    case "MOBI":
    case "AZW":
    case "PRC":
      return parseMobiLingo(blob, filename, false);
    case "AZW3":
    case "KF8":
    case "AZW4":
      return parseMobiLingo(blob, filename, true);
    default:
      throw new UnsupportedFormatError(
        `${ext} is not decoded yet. Supported now: EPUB, KEPUB, PDF, FB2/FBZ, CBZ, DOCX, TXT, Markdown, HTML/MHT and RTF.`,
      );
  }
}

export async function extractMetadata(blob: Blob, filename: string): Promise<BookMetadata> {
  const ext = formatOf(filename);
  try {
    if (ext === "CBR") {
      try {
        const parsed = await parseComicArchive(blob, true);
        return {
          title: parsed.title,
          coverBlob: parsed.coverBlob ?? null,
          pageCount: parsed.pageCount,
          kind: "images" as const,
        };
      } catch {
        return { kind: "images" as const };
      }
    }
    if (["EPUB", "KEPUB", "FBZ", "CBZ", "ZIP"].includes(ext)) {
      const zip = await JSZip.loadAsync(blob);
      if (findZipFile(zip, "META-INF/container.xml")) {
        const structure = await epubStructure(zip);
        return {
          title: structure.title || undefined,
          author: structure.author || undefined,
          series: structure.series,
          coverBlob: structure.coverBlob,
          pageCount: Math.max(1, structure.spine.length),
          kind: "reflow",
        };
      }
      const fb2Entry = Object.values(zip.files).find((f) => /\.fb2$/i.test(f.name));
      if (fb2Entry) {
        const doc = new DOMParser().parseFromString(await fb2Entry.async("text"), "text/xml");
        const meta = fb2Metadata(doc);
        return { title: meta.title || undefined, author: meta.author || undefined, series: meta.series, kind: "reflow" };
      }
      const images = Object.values(zip.files).filter(
        (f) => !f.dir && /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name),
      );
      if (images.length)
        return { pageCount: images.length, kind: "images", title: titleFromFilename(filename) };
      return { title: titleFromFilename(filename) };
    }
    switch (ext) {
      case "FB2": {
        const doc = new DOMParser().parseFromString(await decodeXmlBlob(blob), "text/xml");
        const meta = fb2Metadata(doc);
        return { title: meta.title || undefined, author: meta.author || undefined, series: meta.series, kind: "reflow" };
      }
      case "PDF": {
        const data = new Uint8Array(await blob.arrayBuffer());
        const pdf = await pdfjsLib.getDocument({ data }).promise;
        let title: string | undefined;
        let author: string | undefined;
        try {
          const info = ((await pdf.getMetadata()) as unknown as { info?: Record<string, unknown> } | null)?.info ?? {};
          if (typeof info.Title === "string" && info.Title.trim()) title = info.Title.trim();
          if (typeof info.Author === "string" && info.Author.trim()) author = info.Author.trim();
        } catch {
          /* optional */
        }
        const pageCount = pdf.numPages;
        const coverBlob = await renderPdfCover(pdf);
        await pdf.destroy().catch(() => undefined);
        return { title, author, coverBlob, pageCount, kind: "reflow" };
      }
      case "HTML":
      case "HTM":
      case "MHT":
      case "MHTML": {
        const doc = new DOMParser().parseFromString(await decodeHtmlBlob(blob), "text/html");
        return { title: collapse(doc.title) || undefined, kind: "reflow" };
      }
      case "MD":
      case "MARKDOWN": {
        const text = await decodeTextBlob(blob);
        const match = /^#\s+(.+)$/m.exec(text);
        return { title: match ? match[1].trim() : undefined, kind: "reflow" };
      }
      case "DOCX":
      case "TXT":
      case "RTF":
        return { kind: "reflow" };
      case "MOBI":
      case "AZW":
      case "PRC":
      case "AZW3":
      case "KF8":
      case "AZW4": {
        try {
          const preferKf8 = ext === "AZW3" || ext === "KF8" || ext === "AZW4";
          const parsed = await parseMobiLingo(blob, filename, preferKf8, true);
          return {
            title: parsed.title,
            author: parsed.author,
            coverBlob: parsed.coverBlob ?? null,
            pageCount: parsed.pageCount,
            kind: "reflow",
          };
        } catch {
          return { kind: "reflow" };
        }
      }
      default:
        return {};
    }
  } catch {
    return {};
  }
}
