import JSZip from "jszip";
import { PDFDocument, rgb } from "pdf-lib";
import type { Annotation, BookRecord } from "../types";
import { parseBook } from "./parsers";

/* Download a copy of the book file itself with the reader's annotations
   baked in: translucent rectangles drawn on PDF pages, an annotations
   appendix page inside EPUBs, redrawn pages in CBZ archives, and inline
   ==highlight== markers for plain-text formats. */

function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "book"
  );
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function extOf(book: BookRecord): string {
  const m = /\.([a-z0-9]+)$/i.exec(book.fileName ?? "");
  return m ? m[1].toLowerCase() : "";
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return { r: 1, g: 0.84, b: 0.3 };
  const n = parseInt(m[1], 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function pageLabelOf(ann: Annotation): string {
  return ann.pageLabel ?? (ann.pageRect ? `Page ${ann.sectionIndex + 1}` : "");
}

function annRects(ann: Annotation): { x: number; y: number; w: number; h: number }[] {
  if (ann.wordRects && ann.wordRects.length > 0) return ann.wordRects;
  return ann.pageRect ? [ann.pageRect] : [];
}

/* ------------------------------- PDF ------------------------------- */

async function exportPdf(book: BookRecord, anns: Annotation[]): Promise<string> {
  const doc = await PDFDocument.load(await book.blob!.arrayBuffer());
  const count = doc.getPageCount();
  for (const ann of anns) {
    const rects = annRects(ann);
    if (rects.length === 0 || ann.sectionIndex < 0 || ann.sectionIndex >= count) continue;
    const page = doc.getPage(ann.sectionIndex);
    const { width: W, height: H } = page.getSize();
    const { r, g, b } = hexToRgb(ann.color);
    for (const rc of rects) {
      page.drawRectangle({
        x: rc.x * W,
        y: H - (rc.y + rc.h) * H,
        width: Math.max(1, rc.w * W),
        height: Math.max(1, rc.h * H),
        color: rgb(r, g, b),
        opacity: 0.42,
        borderColor: rgb(r, g, b),
        borderOpacity: 0.85,
        borderWidth: 0.75,
      });
    }
  }
  const bytes = await doc.save();
  const name = `${slug(book.title)} (annotated).pdf`;
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  saveBlob(new Blob([buf], { type: "application/pdf" }), name);
  return name;
}

/* ------------------------------- EPUB ------------------------------ */

function annotationsXhtml(book: BookRecord, anns: Annotation[]): string {
  const sorted = [...anns].sort((a, b) => a.sectionIndex - b.sectionIndex || a.createdAt - b.createdAt);
  const parts: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Annotations</title></head><body>`,
    `<h1>Annotations — ${esc(book.title)}</h1>`,
  ];
  let lastSection = "";
  for (const ann of sorted) {
    const where = [pageLabelOf(ann), ann.sectionTitle].filter(Boolean).join(" · ");
    if (where !== lastSection) {
      parts.push(`<h2>${esc(where || "Notes")}</h2>`);
      lastSection = where;
    }
    const label = ann.kind === "bookmark" ? "Bookmark" : ann.kind === "note" ? "Note" : "Highlight";
    parts.push(`<p><strong>${label}:</strong> <mark style="background:${esc(ann.color)}66">${esc(ann.text)}</mark></p>`);
    if (ann.note) parts.push(`<p><em>Note: ${esc(ann.note)}</em></p>`);
  }
  parts.push(`</body></html>`);
  return parts.join("\n");
}

async function exportEpub(book: BookRecord, anns: Annotation[]): Promise<string> {
  const src = await JSZip.loadAsync(book.blob!);
  const out = new JSZip();
  /* EPUB requires `mimetype` first and uncompressed — rebuild the archive
     in order so the annotated copy opens everywhere. */
  const mime = src.file("mimetype");
  if (mime) out.file("mimetype", await mime.async("arraybuffer"), { compression: "STORE" });
  for (const [path, entry] of Object.entries(src.files)) {
    if (entry.dir || path === "mimetype") continue;
    out.file(path, await entry.async("arraybuffer"));
  }
  const name = `${slug(book.title)} (annotated).epub`;
  try {
    const container = await src.file("META-INF/container.xml")!.async("string");
    const opfPath = /full-path="([^"]+)"/.exec(container)?.[1];
    if (!opfPath) throw new Error("OPF not found");
    const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
    let opf = await src.file(opfPath)!.async("string");
    out.file(`${opfDir}annotations.xhtml`, annotationsXhtml(book, anns));
    if (!opf.includes("arureader-annotations")) {
      opf = opf
        .replace(
          "</manifest>",
          `<item id="arureader-annotations" href="annotations.xhtml" media-type="application/xhtml+xml"/></manifest>`,
        )
        .replace("</spine>", `<itemref idref="arureader-annotations"/></spine>`);
      out.file(opfPath, opf);
    }
  } catch {
    /* Unusual container layout — ship the annotations as JSON inside the zip. */
    out.file("arureader-annotations.json", JSON.stringify(anns, null, 2));
  }
  const blob = await out.generateAsync({ type: "blob", mimeType: "application/epub+zip" });
  saveBlob(blob, name);
  return name;
}

/* -------------------------------- CBZ ------------------------------- */

async function exportCbz(book: BookRecord, anns: Annotation[]): Promise<string> {
  const zip = await JSZip.loadAsync(book.blob!);
  const entries = Object.entries(zip.files)
    .filter(([path, e]) => !e.dir && /\.(jpe?g|png|webp|bmp|avif)$/i.test(path))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  const byPage = new Map<number, Annotation[]>();
  for (const ann of anns) {
    if (annRects(ann).length === 0) continue;
    const list = byPage.get(ann.sectionIndex) ?? [];
    list.push(ann);
    byPage.set(ann.sectionIndex, list);
  }
  for (const [idx, list] of byPage) {
    const entry = entries[idx]?.[1];
    if (!entry) continue;
    try {
      const imgBlob = await entry.async("blob");
      const bmp = await createImageBitmap(imgBlob);
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        bmp.close();
        continue;
      }
      ctx.drawImage(bmp, 0, 0);
      for (const ann of list) {
        const { r, g, b } = hexToRgb(ann.color);
        ctx.fillStyle = `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},0.42)`;
        ctx.strokeStyle = `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},0.9)`;
        ctx.lineWidth = Math.max(2, bmp.width * 0.002);
        for (const rc of annRects(ann)) {
          const x = rc.x * bmp.width;
          const y = rc.y * bmp.height;
          const w = Math.max(1, rc.w * bmp.width);
          const h = Math.max(1, rc.h * bmp.height);
          ctx.fillRect(x, y, w, h);
          ctx.strokeRect(x, y, w, h);
        }
      }
      bmp.close();
      const lower = entry.name.toLowerCase();
      const type = lower.endsWith(".png") ? "image/png" : lower.endsWith(".webp") ? "image/webp" : "image/jpeg";
      const outBlob = await new Promise<Blob | null>((res) => canvas.toBlob(res, type, 0.92));
      if (outBlob) zip.file(entry.name, outBlob);
    } catch {
      /* leave this page untouched */
    }
  }
  const name = `${slug(book.title)} (annotated).cbz`;
  const blob = await zip.generateAsync({ type: "blob" });
  saveBlob(blob, name);
  return name;
}

/* --------------------------- text formats --------------------------- */

function annotationsAppendix(anns: Annotation[]): string {
  return [...anns]
    .sort((a, b) => a.sectionIndex - b.sectionIndex || a.createdAt - b.createdAt)
    .map((ann) => {
      const where = [pageLabelOf(ann), ann.sectionTitle].filter(Boolean).join(" · ");
      const kind = ann.kind === "bookmark" ? "Bookmark" : ann.kind === "note" ? "Note" : "Highlight";
      return `- [${kind}${where ? ` · ${where}` : ""}] ${ann.text}${ann.note ? `\n  Note: ${ann.note}` : ""}`;
    })
    .join("\n");
}

async function exportText(book: BookRecord, anns: Annotation[]): Promise<string> {
  const name = `${slug(book.title)} (annotated).txt`;
  let sections: { title: string; text?: string }[] = [];
  try {
    const parsed = await parseBook(book.blob!, book.fileName ?? "book.txt");
    sections = parsed.sections;
  } catch {
    /* appendix-only fallback below */
  }
  const parts: string[] = [
    `${book.title}${book.author ? ` — ${book.author}` : ""}`,
    `Annotated copy exported from AruReader · ${new Date().toLocaleString()}`,
    "",
  ];
  sections.forEach((sec, i) => {
    parts.push(sec.title || `Section ${i + 1}`);
    const text = sec.text ?? "";
    if (!text) {
      parts.push("");
      return;
    }
    let out = text;
    const ops = anns
      .filter((a) => a.sectionIndex === i && annRects(a).length === 0)
      .sort((a, b) => b.start - a.start);
    for (const ann of ops) {
      if (ann.kind === "bookmark") {
        const p = Math.min(Math.max(0, ann.start), out.length);
        out = `${out.slice(0, p)}🔖${out.slice(p)}`;
      } else if (ann.end > ann.start && ann.start >= 0 && ann.end <= text.length) {
        out = `${out.slice(0, ann.start)}==${text.slice(ann.start, ann.end)}==${ann.note ? ` [${ann.note}]` : ""}${out.slice(ann.end)}`;
      }
    }
    parts.push(out, "");
  });
  const pageAnns = anns.filter((a) => annRects(a).length > 0);
  if (pageAnns.length > 0) {
    parts.push("Page annotations (positioned on the original pages):", annotationsAppendix(pageAnns), "");
  } else if (sections.length === 0 && anns.length > 0) {
    parts.push(annotationsAppendix(anns), "");
  }
  saveBlob(new Blob(["\ufeff" + parts.join("\n")], { type: "text/plain;charset=utf-8" }), name);
  return name;
}

/* ------------------------------ entry ------------------------------- */

export async function downloadAnnotatedBook(book: BookRecord, anns: Annotation[]): Promise<string> {
  if (!book.blob) throw new Error("Book file not stored on this device");
  const ext = extOf(book);
  if (ext === "pdf") return exportPdf(book, anns);
  if (ext === "epub" || ext === "kepub") return exportEpub(book, anns);
  if (ext === "cbz") return exportCbz(book, anns);
  return exportText(book, anns);
}
