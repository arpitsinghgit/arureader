import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useDeferredValue,
  type CSSProperties,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ArrowLeft,
  Bookmark,
  BookmarkCheck,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsDown,
  Copy,
  Highlighter,
  ListTree,
  Maximize,
  Minimize,
  Pause,
  Play,
  Ruler,
  Search,
  Square,
  StickyNote,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { dbAllFonts, dbDeleteFont, dbPutFont, uid } from "../lib/idb";
import type { Annotation, BookRecord, ParsedBook, ReaderSettings, ReadingState, StoredFont, TocItem } from "../types";

if (!pdfjsLib.GlobalWorkerOptions.workerSrc) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
}

/* Trim near-white margins from a rendered PDF page so textfills small screens. */
function cropCanvasMargins(src: HTMLCanvasElement): { canvas: HTMLCanvasElement; left: number; top: number; width: number; height: number } | null {
  try {
    const w = src.width;
    const h = src.height;
    if (w < 40 || h < 40) return null;
    /* Probe a downscaled copy (~220px wide) instead of reading every pixel of
       a multi-megapixel page on the main thread — on big PDFs the old scan
       stalled each page turn for seconds. */
    const probeW = 220;
    const probeScale = probeW / w;
    const probeH = Math.max(1, Math.round(h * probeScale));
    const probe = document.createElement("canvas");
    probe.width = probeW;
    probe.height = probeH;
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    if (!pctx) return null;
    pctx.fillStyle = "#ffffff";
    pctx.fillRect(0, 0, probeW, probeH);
    pctx.drawImage(src, 0, 0, probeW, probeH);
    const img = pctx.getImageData(0, 0, probeW, probeH).data;
    const isBg = (x: number, y: number): boolean => {
      const i = (y * probeW + x) * 4;
      if (img[i + 3] < 8) return true;
      return img[i] > 246 && img[i + 1] > 246 && img[i + 2] > 246;
    };
    let minX = probeW;
    let minY = probeH;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < probeH; y++) {
      for (let x = 0; x < probeW; x++) {
        if (!isBg(x, y)) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    const pad = Math.max(8, Math.round(w * 0.012));
    minX = Math.max(0, Math.floor(minX / probeScale) - pad);
    minY = Math.max(0, Math.floor(minY / probeScale) - pad);
    maxX = Math.min(w - 1, Math.ceil((maxX + 1) / probeScale) + pad);
    maxY = Math.min(h - 1, Math.ceil((maxY + 1) / probeScale) + pad);
    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    if (cw >= w * 0.98 && ch >= h * 0.98) return null;
    const out = document.createElement("canvas");
    out.width = cw;
    out.height = ch;
    const octx = out.getContext("2d");
    if (!octx) return null;
    octx.drawImage(src, minX, minY, cw, ch, 0, 0, cw, ch);
    return { canvas: out, left: minX, top: minY, width: cw, height: ch };
  } catch {
    return null;
  }
}
import { FONT_OPTIONS, THEMES, getTheme } from "../lib/themes";
import "./Reader.css";

const HIGHLIGHT_COLORS = ["#ffd54d", "#ff8a80", "#a5d6a7", "#90caf9", "#f48fb1"];

interface PdfPageMeta {
  scale: number;
  fullW: number;
  fullH: number;
  cropL: number;
  cropT: number;
  cropW: number;
  cropH: number;
}

interface PageRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface JumpTarget {
  sectionIndex: number;
  charOffset?: number;
  annId?: string;
}

interface PendingJump {
  fraction: number;
  charOffset?: number;
  searchText?: string;
}

interface ReaderProps {
  book: BookRecord;
  parsed: ParsedBook;
  initialSettings: ReaderSettings;
  annotations: Annotation[];
  jumpTo?: JumpTarget | null;
  onSettings: (settings: ReaderSettings) => void;
  onSaveState: (state: ReadingState) => void;
  onAddAnnotation: (ann: Omit<Annotation, "id" | "createdAt">) => void;
  onUpdateAnnotation: (id: string, patch: Partial<Annotation>) => void;
  onDeleteAnnotation: (id: string) => void;
  onClose: (elapsedSeconds: number, finalState: ReadingState, settings: ReaderSettings) => void;
  paceCharsPerSec?: number;
  onReplaceParsed?: (parsed: ParsedBook) => void;
}

interface SelectionBar {
  x: number;
  y: number;
  text: string;
  start: number;
  end: number;
}

interface SearchResult {
  sectionIndex: number;
  charIndex: number;
  snippet: string;
  sectionTitle: string;
}


function collectTextNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) nodes.push(node as Text);
  return nodes;
}

function resolveTextPosition(
  container: Node,
  node: Node,
  offset: number,
): { textNode: Text; inner: number } {
  let current: Node = node;
  let inner = offset;
  if (current.nodeType !== Node.TEXT_NODE) {
    let child: ChildNode | null =
      current.childNodes[Math.min(inner, Math.max(0, current.childNodes.length - 1))] ?? null;
    while (child && child.nodeType !== Node.TEXT_NODE) {
      child = child.firstChild;
    }
    if (!child) {
      const first = collectTextNodes(container)[0];
      return { textNode: first, inner: first.length };
    }
    current = child;
    inner = 0;
  }
  return { textNode: current as Text, inner };
}

function charOffsetOf(container: Node, node: Node, offset: number): number {
  const { textNode, inner } = resolveTextPosition(container, node, offset);
  let acc = 0;
  for (const candidate of collectTextNodes(container)) {
    if (candidate === textNode) return acc + inner;
    acc += candidate.length;
  }
  return acc;
}

function positionAtOffset(container: Node, target: number): { node: Text; inner: number } | null {
  let acc = 0;
  for (const node of collectTextNodes(container)) {
    if (target <= acc + node.length) return { node, inner: target - acc };
    acc += node.length;
  }
  const nodes = collectTextNodes(container);
  const last = nodes[nodes.length - 1];
  return last ? { node: last, inner: last.length } : null;
}

function applyHighlights(container: HTMLElement, anns: Annotation[]): void {
  const ranges = anns
    .filter((a) => a.kind !== "bookmark" && a.end > a.start)
    .sort((a, b) => b.start - a.start);
  for (const ann of ranges) {
    const start = positionAtOffset(container, ann.start);
    const end = positionAtOffset(container, ann.end);
    if (!start || !end) continue;
    try {
      const range = document.createRange();
      range.setStart(start.node, start.inner);
      range.setEnd(end.node, end.inner);
      if (range.collapsed) continue;
      const mark = document.createElement("mark");
      mark.className = "hl";
      mark.dataset.annId = ann.id;
      mark.style.background = ann.color;
      mark.appendChild(range.extractContents());
      range.insertNode(mark);
    } catch {
      /* overlapping ranges — skip gracefully */
    }
  }
}

export default function Reader({
  book,
  parsed,
  initialSettings,
  annotations,
  jumpTo,
  onSettings,
  onSaveState,
  onAddAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onClose,
  paceCharsPerSec: paceCharsPerSecProp,
  onReplaceParsed,
}: ReaderProps) {
  const isImages = parsed.kind === "images";
  const sectionCount = parsed.sections.length;

  const initialChapter = Math.min(
    Math.max(0, jumpTo?.sectionIndex ?? book.state?.sectionIndex ?? 0),
    Math.max(0, sectionCount - 1),
  );
  const initialFraction = (() => {
    if (jumpTo?.charOffset !== undefined) {
      const len = parsed.sections[initialChapter]?.text?.length ?? 0;
      return len > 0 ? Math.min(1, jumpTo.charOffset / len) : 0;
    }
    return book.state?.fraction ?? 0;
  })();

  const [settings, setSettings] = useState<ReaderSettings>(
    () =>
      ({
        view: "single",
        pdfRender: "original",
        boldText: false,
        letterSpacing: 0,
        paraSpacing: 1,
        justify: false,
        hyphenate: false,
        autoWarmth: false,
        wakeLock: false,
        texture: "none",
        fontWeight: 400,
        pageAnim: "slide",
        tapLeft: "prev",
        tapRight: "next",
        volumeKeys: true,
        orientation: "auto",
        openFullscreen: false,
        ...(initialSettings as Partial<ReaderSettings>),
      }) as ReaderSettings,
  );
  const isPdfBook = book.format.toUpperCase() === "PDF";
  const pdfOriginal =
    isPdfBook && settings.pdfRender === "original" && !!book.blob && !isImages;
  const pageLike = isImages || pdfOriginal;
  const pdfContinuous = pdfOriginal && !!settings.pdfScroll;
  const isDouble = settings.view === "double";
  const pdfHostRef = useRef<HTMLDivElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]> | null>(null);
  const [pdfHasPage, setPdfHasPage] = useState(false);
  const pdfPageCacheRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const pdfPageMetaRef = useRef<Map<number, PdfPageMeta>>(new Map());
  const [chapter, setChapter] = useState(initialChapter);
  const pdfContPagesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const [contRatios, setContRatios] = useState<Map<number, number>>(new Map());
  const [contW, setContW] = useState(0);
  const contPageRef = useRef(chapter);
  const contReportTimerRef = useRef(0);
  const contInitRef = useRef(false);
  const chapterRef = useRef(chapter);
  chapterRef.current = chapter;
  const [jumpNonce, setJumpNonce] = useState(0);
  const [showToc, setShowToc] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [customFonts, setCustomFonts] = useState<StoredFont[]>([]);
  const fontFacesRef = useRef<Map<string, FontFace>>(new Map());
  const fontInputRef = useRef<HTMLInputElement | null>(null);
  const [dict, setDict] = useState<{
    word: string;
    anchor: { x: number; y: number };
    status: "loading" | "done" | "error";
    phonetic?: string;
    meanings?: Array<{ pos: string; defs: string[] }>;
  } | null>(null);
  const [sleepMins, setSleepMins] = useState(0);
  const [showSearch, setShowSearch] = useState(false);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [query, setQuery] = useState("");
  const [searchScope, setSearchScope] = useState<"book" | "chapter">("book");
  const [selBar, setSelBar] = useState<SelectionBar | null>(null);
  const [noteMode, setNoteMode] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [activeAnnId, setActiveAnnId] = useState<string | null>(null);
  const [annNoteDraft, setAnnNoteDraft] = useState("");
  const [autoPlaying, setAutoPlaying] = useState(false);
  const [ttsState, setTtsState] = useState<"idle" | "playing" | "paused">("idle");
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voiceURI, setVoiceURI] = useState("");
  const [speakingLine, setSpeakingLine] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [zoom, setZoom] = useState<{ scale: number; x: number; y: number }>({ scale: 1, x: 0, y: 0 });
  const zoomPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ dist: number; cx: number; cy: number; scale: number; x: number; y: number } | null>(null);
  const panRef = useRef<{ x: number; y: number; zx: number; zy: number; moved: boolean; t: number } | null>(null);
  const readerRootRef = useRef<HTMLDivElement | null>(null);
  const zoomContainerRef = useRef<HTMLDivElement | null>(null);
  const pageLikeRef = useRef(pageLike);
  pageLikeRef.current = pageLike;

  useEffect(() => {
    /* Page turns keep the zoom level (recentred) — resetting to 100% on every
       page made zooming nearly unusable for multi-page reading. */
    if (!pdfContinuous) setZoom((z) => ({ scale: z.scale, x: 0, y: 0 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter, isDouble, pdfOriginal]);

  /* Pages/chapters turned this session (feeds the daily pages goal). */
  const pagesTurnedRef = useRef(0);
  const lastCountedChapterRef = useRef(chapter);
  useEffect(() => {
    if (chapter !== lastCountedChapterRef.current) {
      pagesTurnedRef.current += Math.abs(chapter - lastCountedChapterRef.current);
      lastCountedChapterRef.current = chapter;
    }
  }, [chapter]);

  const clampZoom = (z: { scale: number; x: number; y: number }, w: number, h: number) => {
    const scale = Math.min(4, Math.max(0.25, z.scale));
    if (scale <= 1) return { scale, x: 0, y: 0 }; // zoomed out: centred, whole page visible
    const maxX = Math.max(0, (w * (scale - 1)) / 2 + 60);
    const maxY = Math.max(0, (h * (scale - 1)) / 2 + 60);
    return {
      scale,
      x: Math.min(maxX, Math.max(-maxX, z.x)),
      y: Math.min(maxY, Math.max(-maxY, z.y)),
    };
  };

  /* ----------------------- page annotations (PDF/images) -----------------------
     Rectangles are stored as fractions of the displayed page wrapper, so they
     survive window resizes and zoom. Flip pages get them via imperative DOM
     sync (canvases are appended imperatively); continuous pages likewise. */
  const [pagePop, setPagePop] = useState<
    | { mode: "new"; index: number; rect: PageRect; x: number; y: number; wordRects?: PageRect[]; text?: string; full?: boolean }
    | { mode: "view"; ann: Annotation; x: number; y: number }
    | null
  >(null);
  const [popColor, setPopColor] = useState(HIGHLIGHT_COLORS[0]);
  const [popNote, setPopNote] = useState("");
  const [popEditing, setPopEditing] = useState(false);
  const [flashAnnId, setFlashAnnId] = useState<string | null>(jumpTo?.annId ?? null);
  const flashAnnIdRef = useRef<string | null>(jumpTo?.annId ?? null);
  flashAnnIdRef.current = flashAnnId;
  const pageAnchorRef = useRef<null | {
    index: number;
    pointerId: number;
    el: HTMLElement;
    ax: number;
    ay: number;
    active: boolean;
    timer: number;
  }>(null);
  const pageSelElRef = useRef<HTMLDivElement | null>(null);
  const pendingAnnRef = useRef<{ id: string; pointerId: number; x: number; y: number; wrapEl: HTMLElement } | null>(null);
  const lastPointerTypeRef = useRef<string>("");
  const justSelectedRef = useRef(0);

  useEffect(() => {
    if (!flashAnnId) return;
    const t = window.setTimeout(() => setFlashAnnId(null), 2600);
    return () => window.clearTimeout(t);
  }, [flashAnnId]);

  useEffect(() => {
    const blockScroll = (e: TouchEvent) => {
      if (pageAnchorRef.current?.active) e.preventDefault();
    };
    document.addEventListener("touchmove", blockScroll, { passive: false });
    return () => document.removeEventListener("touchmove", blockScroll);
  }, []);

  useEffect(() => {
    if (!pagePop) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest(".page-ann-pop") && !t.closest(".page-ann")) setPagePop(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [pagePop]);

  /* Page rects are stored as fractions of the FULL page. The canvas is
     margin-cropped before display, and the crop changes slightly whenever a
     page re-renders at a new zoom — storing cropped-canvas fractions made
     marks drift. Convert at the save/render boundary instead. */
  function toFullRect(r: PageRect, meta?: PdfPageMeta): PageRect {
    if (!meta) return r;
    return {
      x: (meta.cropL + r.x * meta.cropW) / meta.fullW,
      y: (meta.cropT + r.y * meta.cropH) / meta.fullH,
      w: (r.w * meta.cropW) / meta.fullW,
      h: (r.h * meta.cropH) / meta.fullH,
    };
  }
  function toDisplayRect(r: PageRect, meta?: PdfPageMeta): PageRect {
    if (!meta) return r;
    return {
      x: (r.x * meta.fullW - meta.cropL) / meta.cropW,
      y: (r.y * meta.fullH - meta.cropT) / meta.cropH,
      w: (r.w * meta.fullW) / meta.cropW,
      h: (r.h * meta.fullH) / meta.cropH,
    };
  }
  function fracPoint(el: HTMLElement, clientX: number, clientY: number): { x: number; y: number } {
    const r = el.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width))),
      y: Math.min(1, Math.max(0, (clientY - r.top) / Math.max(1, r.height))),
    };
  }
  function normRect(ax: number, ay: number, bx: number, by: number): PageRect {
    return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
  }
  function cancelPageSelection(): void {
    const a = pageAnchorRef.current;
    if (!a) return;
    if (a.timer) window.clearTimeout(a.timer);
    pageSelElRef.current?.remove();
    pageSelElRef.current = null;
    a.el.querySelectorAll(".page-sel").forEach((n) => n.remove());
    pageAnchorRef.current = null;
  }
  function updateSelOverlay(el: HTMLElement, r: PageRect): void {
    let d = pageSelElRef.current;
    if (!d || d.parentElement !== el) {
      d?.remove();
      d = document.createElement("div");
      d.className = "page-sel";
      el.appendChild(d);
      pageSelElRef.current = d;
    }
    d.style.left = `${r.x * 100}%`;
    d.style.top = `${r.y * 100}%`;
    d.style.width = `${r.w * 100}%`;
    d.style.height = `${r.h * 100}%`;
  }
  function appendPageOverlays(wrap: HTMLElement, index: number): void {
    wrap.querySelectorAll(".page-ann").forEach((n) => n.remove());
    if (!wrap.querySelector("canvas, img")) return; // continuous page not rendered yet
    for (const ann of annotationsRef.current) {
      if (ann.sectionIndex !== index || !ann.pageRect) continue;
      const meta = ann.pageFull ? pdfPageMetaRef.current.get(index) : undefined;
      const rects = (ann.wordRects && ann.wordRects.length > 0 ? ann.wordRects : [ann.pageRect]).map((r) =>
        toDisplayRect(r, meta),
      );
      for (const r of rects) {
        const d = document.createElement("button");
        d.type = "button";
        d.className = `page-ann${ann.id === flashAnnIdRef.current ? " flash" : ""}`;
        d.dataset.annId = ann.id;
        d.setAttribute("aria-label", ann.note ? `Annotation: ${ann.note}` : "Page annotation");
        d.style.left = `${r.x * 100}%`;
        d.style.top = `${r.y * 100}%`;
        d.style.width = `${r.w * 100}%`;
        d.style.height = `${r.h * 100}%`;
        /* Translucent ink — the page text stays readable underneath. */
        d.style.background = `color-mix(in srgb, ${ann.color} 42%, transparent)`;
        wrap.appendChild(d);
      }
    }
  }
  function popPosForRect(wrapEl: HTMLElement, rect: PageRect): { x: number; y: number } {
    const r = wrapEl.getBoundingClientRect();
    const x = Math.min(
      Math.max(r.left + (rect.x + rect.w / 2) * r.width - 150, 8),
      Math.max(8, window.innerWidth - 308),
    );
    let y = r.top + (rect.y + rect.h) * r.height + 10;
    if (y + 230 > window.innerHeight) y = Math.max(8, r.top + rect.y * r.height - 240);
    return { x, y };
  }
  function openPagePopNew(index: number, rect: PageRect, wrapEl: HTMLElement, extra?: { wordRects?: PageRect[]; text?: string }): void {
    const pos = popPosForRect(wrapEl, rect);
    setPopColor(HIGHLIGHT_COLORS[0]);
    setPopNote("");
    const meta = pdfPageMetaRef.current.get(index);
    setPagePop({
      mode: "new",
      index,
      rect: toFullRect(rect, meta),
      x: pos.x,
      y: pos.y,
      wordRects: extra?.wordRects?.map((r) => toFullRect(r, meta)),
      text: extra?.text,
      full: !!meta,
    });
  }
  function openPagePopView(ann: Annotation, wrapEl: HTMLElement | null, fallbackX: number, fallbackY: number): void {
    const meta = wrapEl ? pdfPageMetaRef.current.get(Number(wrapEl.dataset.index ?? ann.sectionIndex)) : undefined;
    const dispRect = ann.pageRect ? (ann.pageFull ? toDisplayRect(ann.pageRect, meta) : ann.pageRect) : { x: 0, y: 0, w: 0, h: 0 };
    const pos = wrapEl ? popPosForRect(wrapEl, dispRect) : { x: fallbackX, y: fallbackY };
    setPopColor(ann.color);
    setPopNote(ann.note ?? "");
    setPopEditing(false);
    setPagePop({ mode: "view", ann, x: pos.x, y: pos.y });
  }
  function handlePageAnnCapture(e: ReactMouseEvent<HTMLDivElement>): void {
    const t = (e.target as HTMLElement).closest(".page-ann") as HTMLElement | null;
    if (!t?.dataset.annId) return;
    e.stopPropagation();
    e.preventDefault();
    if (Date.now() - justSelectedRef.current < 900) return; // pointerup already opened it
    const ann = annotations.find((a) => a.id === t.dataset.annId);
    if (!ann || !ann.pageRect) return;
    justSelectedRef.current = Date.now();
    openPagePopView(ann, t.closest(".pdf-page-wrap") as HTMLElement | null, e.clientX, e.clientY);
  }
  function closePagePop(): void {
    setPagePop(null);
    window.getSelection()?.removeAllRanges();
  }
  function savePagePopNew(): void {
    if (!pagePop || pagePop.mode !== "new") return;
    const note = popNote.trim();
    onAddAnnotation({
      bookId: book.id,
      kind: "highlight",
      sectionIndex: pagePop.index,
      sectionTitle: parsed.sections[pagePop.index]?.title ?? `Page ${pagePop.index + 1}`,
      start: 0,
      end: 0,
      text: pagePop.text || note || `Page ${pagePop.index + 1} highlight`,
      color: popColor,
      note: note || undefined,
      pageRect: pagePop.rect,
      ...(pagePop.wordRects && pagePop.wordRects.length > 0 ? { wordRects: pagePop.wordRects } : {}),
      ...(pagePop.full ? { pageFull: true } : {}),
    });
    setPagePop(null);
    window.getSelection()?.removeAllRanges();
  }

  useEffect(() => {
    const scope = zoomContainerRef.current;
    if (!scope) return;
    scope.querySelectorAll<HTMLElement>(".pdf-page-wrap").forEach((wrap) => {
      appendPageOverlays(wrap, Number(wrap.dataset.index ?? chapterRef.current));
    });
    if (pdfDoc) {
      scope.querySelectorAll<HTMLElement>(".pdf-page-wrap").forEach((wrap) => {
        void mountTextLayer(wrap, Number(wrap.dataset.index ?? chapterRef.current));
      });
    }
  }, [annotations, flashAnnId, chapter, isDouble, pdfDoc, pdfHasPage, pdfContinuous]);

  /* --------------------- PDF text layer (word selection) ---------------------
     When a PDF page has an embedded text layer, pdf.js renders transparent,
     selectable spans over the canvas (the same approach as the pdf.js viewer).
     Word rectangles for a highlight come from the browser's own selection
     ranges, so they always line up with the printed page. Scanned pages get
     no layer and simply use region marking. */
  function layoutTextLayer(wrap: HTMLElement): void {
    const layer = wrap.querySelector<HTMLElement>(".pdf-text-layer");
    const meta = pdfPageMetaRef.current.get(Number(wrap.dataset.index ?? -1));
    if (!layer || !meta) return;
    const s = wrap.clientWidth / Math.max(1, meta.cropW);
    layer.style.transform = `translate(${-meta.cropL * s}px, ${-meta.cropT * s}px) scale(${s})`;
  }

  async function mountTextLayer(wrap: HTMLElement, index: number): Promise<void> {
    try {
      if (!pdfDoc) return;
      if (wrap.querySelector(".pdf-text-layer") || wrap.dataset.tlPending === "1") return;
      if (!window.matchMedia("(pointer: fine)").matches) return;
      const meta = pdfPageMetaRef.current.get(index);
      if (!meta || !wrap.querySelector("canvas")) return;
      wrap.dataset.tlPending = "1";
      const page = await pdfDoc.getPage(index + 1);
      const layer = document.createElement("div");
      layer.className = "pdf-text-layer";
      layer.style.setProperty("--total-scale-factor", String(meta.scale));
      layer.style.setProperty("--scale-round-x", "1px");
      layer.style.setProperty("--scale-round-y", "1px");
      layer.style.transformOrigin = "0 0";
      wrap.appendChild(layer);
      const viewport = page.getViewport({ scale: meta.scale });
      const tl = new pdfjsLib.TextLayer({
        textContentSource: page.streamTextContent(),
        container: layer,
        viewport,
      });
      await tl.render();
      page.cleanup();
      if (!wrap.isConnected) {
        layer.remove();
        return;
      }
      layoutTextLayer(wrap);
    } catch {
      /* progressive enhancement only — region annotation still works */
    } finally {
      delete wrap.dataset.tlPending;
    }
  }

  useEffect(() => {
    const onResize = () => {
      zoomContainerRef.current
        ?.querySelectorAll<HTMLElement>(".pdf-page-wrap")
        .forEach((w) => layoutTextLayer(w));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  function handlePdfTextMouseUp(): void {
    if (lastPointerTypeRef.current !== "mouse") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const anchorEl = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    const wrap = anchorEl?.closest(".pdf-page-wrap") as HTMLElement | null;
    if (!wrap || !wrap.contains(range.commonAncestorContainer)) return;
    const wr = wrap.getBoundingClientRect();
    if (wr.width < 10 || wr.height < 10) return;
    const rects: PageRect[] = [];
    for (const r of Array.from(range.getClientRects())) {
      if (r.width < 2 || r.height < 2) continue;
      rects.push({
        x: Math.min(1, Math.max(0, (r.left - wr.left) / wr.width)),
        y: Math.min(1, Math.max(0, (r.top - wr.top) / wr.height)),
        w: Math.min(1, r.width / wr.width),
        h: Math.min(1, r.height / wr.height),
      });
    }
    if (rects.length === 0) return;
    let x = 1;
    let y = 1;
    let x2 = 0;
    let y2 = 0;
    for (const r of rects) {
      x = Math.min(x, r.x);
      y = Math.min(y, r.y);
      x2 = Math.max(x2, r.x + r.w);
      y2 = Math.max(y2, r.y + r.h);
    }
    justSelectedRef.current = Date.now();
    openPagePopNew(Number(wrap.dataset.index ?? chapter), { x, y, w: x2 - x, h: y2 - y }, wrap, {
      wordRects: rects,
      text: sel.toString().trim(),
    });
  }

  function onZoomPointerDown(e: ReactPointerEvent<HTMLDivElement>): void {
    lastPointerTypeRef.current = e.pointerType;
    /* Pressing directly on a saved mark: a tap opens it (edit/delete), while
       dragging away from it starts a fresh selection. Nothing is captured
       yet, so the tap remains a real tap — previously this press started a
       new selection and pointer capture swallowed the click, which made
       marks impossible to open or delete. */
    const annHit = (e.target as HTMLElement).closest(".page-ann") as HTMLElement | null;
    if (annHit?.dataset.annId) {
      const wEl = annHit.closest(".pdf-page-wrap") as HTMLElement | null;
      if (wEl && e.isPrimary) {
        pendingAnnRef.current = { id: annHit.dataset.annId, pointerId: e.pointerId, x: e.clientX, y: e.clientY, wrapEl: wEl };
      }
      return;
    }
    pendingAnnRef.current = null;
    /* Page-annotation selection takes precedence over pan/swipe when the press
       starts on a page at fit zoom. Mouse/pen: drag immediately. Touch:
       long-press (380ms) then drag — plain touch drags still scroll/turn. */
    const wrapHit = (e.target as HTMLElement).closest(".pdf-page-wrap") as HTMLElement | null;
    if (wrapHit && zoom.scale <= 1.05 && e.button !== 2) {
      if (!e.isPrimary) {
        cancelPageSelection();
      } else if (e.pointerType === "mouse" && wrapHit.querySelector(".pdf-text-layer span")) {
        return; // embedded text present: mouse drag makes a real text selection
      } else {
        const p = fracPoint(wrapHit, e.clientX, e.clientY);
        const idx = Number(wrapHit.dataset.index ?? chapter);
        if (e.pointerType === "touch") {
          const timer = window.setTimeout(() => {
            const cur = pageAnchorRef.current;
            if (cur && cur.pointerId === e.pointerId) {
              cur.active = true;
              try {
                wrapHit.setPointerCapture(e.pointerId);
              } catch {
                /* ignore */
              }
              setPagePop(null);
              updateSelOverlay(wrapHit, { x: cur.ax, y: cur.ay, w: 0.001, h: 0.001 });
            }
          }, 380);
          pageAnchorRef.current = { index: idx, pointerId: e.pointerId, el: wrapHit, ax: p.x, ay: p.y, active: false, timer };
          return;
        }
        pageAnchorRef.current = { index: idx, pointerId: e.pointerId, el: wrapHit, ax: p.x, ay: p.y, active: true, timer: 0 };
        try {
          wrapHit.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        setPagePop(null);
        return;
      }
    }
    if (pdfContinuous) return;
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    zoomPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = Array.from(zoomPointersRef.current.values());
    if (pts.length === 2) {
      const rect = el.getBoundingClientRect();
      pinchRef.current = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1,
        cx: (pts[0].x + pts[1].x) / 2 - rect.left - rect.width / 2,
        cy: (pts[0].y + pts[1].y) / 2 - rect.top - rect.height / 2,
        scale: zoom.scale,
        x: zoom.x,
        y: zoom.y,
      };
      panRef.current = null;
    } else if (pts.length === 1) {
      panRef.current = { x: e.clientX, y: e.clientY, zx: zoom.x, zy: zoom.y, moved: false, t: Date.now() };
    }
  }

  function onZoomPointerMove(e: ReactPointerEvent<HTMLDivElement>): void {
    const pending = pendingAnnRef.current;
    if (pending && pending.pointerId === e.pointerId) {
      if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > 12) {
        const p0 = fracPoint(pending.wrapEl, pending.x, pending.y);
        pageAnchorRef.current = {
          index: Number(pending.wrapEl.dataset.index ?? chapter),
          pointerId: e.pointerId,
          el: pending.wrapEl,
          ax: p0.x,
          ay: p0.y,
          active: true,
          timer: 0,
        };
        try {
          pending.wrapEl.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        pendingAnnRef.current = null;
        setPagePop(null);
      } else {
        return;
      }
    }
    const anchor = pageAnchorRef.current;
    if (anchor && anchor.pointerId === e.pointerId) {
      if (!anchor.active) {
        const r = anchor.el.getBoundingClientRect();
        const dist = Math.hypot(e.clientX - (r.left + anchor.ax * r.width), e.clientY - (r.top + anchor.ay * r.height));
        if (dist > 14) cancelPageSelection(); // it was a scroll/swipe, not a long-press
        return;
      }
      const p = fracPoint(anchor.el, e.clientX, e.clientY);
      updateSelOverlay(anchor.el, normRect(anchor.ax, anchor.ay, p.x, p.y));
      return;
    }
    if (!zoomPointersRef.current.has(e.pointerId)) return;
    zoomPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const pinch = pinchRef.current;
    if (pinch && zoomPointersRef.current.size >= 2) {
      const pts = Array.from(zoomPointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const cx = (pts[0].x + pts[1].x) / 2 - rect.left - rect.width / 2;
      const cy = (pts[0].y + pts[1].y) / 2 - rect.top - rect.height / 2;
      const scale = Math.min(4, Math.max(0.25, pinch.scale * Math.pow(dist / pinch.dist, 0.55)));
      const ratio = pinch.scale > 0 ? scale / pinch.scale : 1;
      setZoom(
        clampZoom(
          { scale, x: cx - (pinch.cx - pinch.x) * ratio, y: cy - (pinch.cy - pinch.y) * ratio },
          rect.width,
          rect.height,
        ),
      );
      return;
    }
    const pan = panRef.current;
    if (pan && zoom.scale > 1) {
      const dx = e.clientX - pan.x;
      const dy = e.clientY - pan.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) pan.moved = true;
      if (pan.moved) {
        setZoom(clampZoom({ scale: zoom.scale, x: pan.zx + dx, y: pan.zy + dy }, rect.width, rect.height));
      }
    }
  }

  function onZoomPointerEnd(e: ReactPointerEvent<HTMLDivElement>): void {
    const pending = pendingAnnRef.current;
    if (pending && pending.pointerId === e.pointerId) {
      pendingAnnRef.current = null;
      const ann = annotationsRef.current.find((a) => a.id === pending.id);
      if (ann && ann.pageRect && Math.hypot(e.clientX - pending.x, e.clientY - pending.y) <= 12) {
        justSelectedRef.current = Date.now();
        setPagePop(null);
        openPagePopView(ann, pending.wrapEl, e.clientX, e.clientY);
      }
      return;
    }
    const anchor = pageAnchorRef.current;
    if (anchor && anchor.pointerId === e.pointerId) {
      const wasActive = anchor.active;
      const idx = anchor.index;
      const endEl = anchor.el;
      const endP = fracPoint(endEl, e.clientX, e.clientY);
      const rect = normRect(anchor.ax, anchor.ay, endP.x, endP.y);
      cancelPageSelection();
      zoomPointersRef.current.delete(e.pointerId);
      if (zoomPointersRef.current.size < 2) pinchRef.current = null;
      if (zoomPointersRef.current.size === 0) panRef.current = null;
      if (wasActive && rect.w > 0.008 && rect.h > 0.006) {
        justSelectedRef.current = Date.now();
        openPagePopNew(idx, rect, endEl);
      }
      return;
    }
    const wasPinching = pinchRef.current !== null;
    const pan = panRef.current;
    zoomPointersRef.current.delete(e.pointerId);
    if (zoomPointersRef.current.size < 2) pinchRef.current = null;
    if (zoomPointersRef.current.size === 0) panRef.current = null;
    setZoom((z) => (z.scale >= 0.92 && z.scale <= 1.05 ? { scale: 1, x: 0, y: 0 } : z));
    if (pan && !wasPinching && zoomPointersRef.current.size === 0) {
      const dx = e.clientX - pan.x;
      const dy = e.clientY - pan.y;
      if (Math.abs(dx) >= 72 && Math.abs(dy) <= Math.abs(dx) / 2 && Date.now() - pan.t <= 600) {
        if (dx < 0) nextPageOrChapter();
        else prevPageOrChapter();
      }
    }
  }

  function toggleZoomAt(e: { clientX: number; clientY: number }, el: HTMLElement): void {
    const rect = el.getBoundingClientRect();
    if (zoom.scale > 1.05 || zoom.scale < 0.95) {
      setZoom({ scale: 1, x: 0, y: 0 });
      return;
    }
    const cx = e.clientX - rect.left - rect.width / 2;
    const cy = e.clientY - rect.top - rect.height / 2;
    const scale = 2.5;
    setZoom(clampZoom({ scale, x: -cx * (scale - 1), y: -cy * (scale - 1) }, rect.width, rect.height));
  }

  /* Zoom toward a screen point (cursor / pinch centre / element centre),
     keeping the content under that point stationary. */
  function zoomAtPoint(clientX: number, clientY: number, factor: number, el: HTMLElement | null): void {
    const target = el ?? zoomContainerRef.current;
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const mx = clientX - rect.left - rect.width / 2;
    const my = clientY - rect.top - rect.height / 2;
    setZoom((prev) => {
      let scale = Math.min(4, Math.max(0.25, prev.scale * factor));
      if (scale > 0.92 && scale < 1.08) scale = 1; // gentle detent at fit-width
      const ratio = scale / prev.scale;
      return clampZoom(
        { scale, x: mx - (mx - prev.x) * ratio, y: my - (my - prev.y) * ratio },
        rect.width,
        rect.height,
      );
    });
  }
  function zoomStep(factor: number): void {
    const el = zoomContainerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    zoomAtPoint(rect.left + rect.width / 2, rect.top + rect.height / 2, factor, el);
  }

  const zoomStyle: CSSProperties = {
    transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
    transformOrigin: "center center",
    willChange: zoom.scale > 1 ? "transform" : "auto",
  };
  /* Continuous mode: zoom.scale widens the column (100%..400%) instead of transforming. */
  const contColW = Math.min(Math.max(contW - 24, 280), 1100) * zoom.scale;

  /* Text-page gestures: pinch adjusts font size; a quick horizontal swipe turns the chapter. */
  const textPinchRef = useRef<{ dist: number; fontSize: number } | null>(null);
  const textPinchedRef = useRef(false);
  const swipeRef = useRef<{ x: number; y: number; t: number } | null>(null);
  const readerPageRef = useRef<HTMLDivElement | null>(null);

  function onTextGestureDown(e: ReactPointerEvent<HTMLDivElement>): void {
    zoomPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (zoomPointersRef.current.size === 1) {
      swipeRef.current = { x: e.clientX, y: e.clientY, t: Date.now() };
    } else if (zoomPointersRef.current.size === 2) {
      const pts = Array.from(zoomPointersRef.current.values());
      textPinchRef.current = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1,
        fontSize: settingsRef.current.fontSize,
      };
      textPinchedRef.current = true;
      swipeRef.current = null;
    }
  }
  function onTextGestureMove(e: ReactPointerEvent<HTMLDivElement>): void {
    if (!zoomPointersRef.current.has(e.pointerId)) return;
    zoomPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pinch = textPinchRef.current;
    if (pinch && zoomPointersRef.current.size >= 2) {
      const pts = Array.from(zoomPointersRef.current.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      const next = Math.min(42, Math.max(12, Math.round(pinch.fontSize * Math.pow(dist / pinch.dist, 0.6) * 2) / 2));
      if (next !== settingsRef.current.fontSize) patchSettingsLive({ fontSize: next });
    }
  }
  function onTextGestureEnd(e: ReactPointerEvent<HTMLDivElement>): void {
    const wasPinching = textPinchedRef.current;
    const swipe = swipeRef.current;
    zoomPointersRef.current.delete(e.pointerId);
    if (zoomPointersRef.current.size < 2) textPinchRef.current = null;
    if (zoomPointersRef.current.size === 0) {
      textPinchedRef.current = false;
      swipeRef.current = null;
    }
    if (!wasPinching && swipe && zoomPointersRef.current.size === 0) {
      const dx = e.clientX - swipe.x;
      const dy = e.clientY - swipe.y;
      const sel = window.getSelection();
      if (
        Math.abs(dx) >= 72 &&
        Math.abs(dy) <= Math.abs(dx) / 2 &&
        Date.now() - swipe.t <= 600 &&
        (!sel || sel.isCollapsed)
      ) {
        if (dx < 0) nextPageOrChapter();
        else prevPageOrChapter();
      }
    }
  }
  /* Desktop zoom: Ctrl+wheel and Ctrl+=/-/0 work in EVERY mode.
     PDF/image pages zoom about the cursor; text pages adjust font size.
     Attached once to the reader root (the old text-only listener was tied to
     chapter changes and never existed in PDF mode — one reason zoom felt
     missing). Native listener because React's onWheel is passive and cannot
     preventDefault the browser's own zoom. */
  useEffect(() => {
    const el = readerRootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      /* Magnitude-aware damping: one mouse notch ≈ ±9%, trackpad swipes
         (many tiny deltas) ease smoothly instead of slamming to the limits. */
      const delta = e.deltaY * (e.deltaMode === 1 ? 24 : 1);
      const factor = Math.min(1.09, Math.max(0.92, Math.exp(-delta * 0.0016)));
      if (pageLikeRef.current) {
        zoomAtPoint(e.clientX, e.clientY, factor, zoomContainerRef.current);
      } else {
        pinchFontSize(factor);
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        if (pageLikeRef.current) zoomStep(1.2);
        else pinchFontSize(1.09);
      } else if (e.key === "-") {
        e.preventDefault();
        if (pageLikeRef.current) zoomStep(0.83);
        else pinchFontSize(0.92);
      } else if (e.key === "0") {
        e.preventDefault();
        if (pageLikeRef.current) setZoom({ scale: 1, x: 0, y: 0 });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey);
    return () => {
      el.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [progressNow, setProgressNow] = useState(book.state?.progress ?? 0);
  const [charNow, setCharNow] = useState(jumpTo?.charOffset ?? book.state?.charOffset ?? 0);
  const [scrub, setScrub] = useState<number | null>(null);
  const [rulerDragging, setRulerDragging] = useState(false);

  const theme = getTheme(settings.themeId);
  const section = parsed.sections[chapter];
  const activeAnn = activeAnnId ? annotations.find((a) => a.id === activeAnnId) ?? null : null;
  const bookmarkedSections = useMemo(
    () => new Set(annotations.filter((a) => a.kind === "bookmark").map((a) => a.sectionIndex)),
    [annotations],
  );

  const totalChars = useMemo(
    () => parsed.sections.reduce((sum, s) => sum + (s.text?.length ?? 0), 0),
    [parsed],
  );
  const charsBefore = useMemo(
    () => parsed.sections.slice(0, chapter).reduce((sum, s) => sum + (s.text?.length ?? 0), 0),
    [parsed, chapter],
  );
  const hrefToSection = useMemo(() => {
    const map = new Map<string, number>();
    parsed.sections.forEach((s, i) => {
      if (s.href) map.set(s.href, i);
    });
    return map;
  }, [parsed]);

  const annSignature = useMemo(
    () =>
      annotations
        .map((a) => `${a.id}:${a.kind}:${a.start}:${a.end}:${a.color}:${a.note ?? ""}`)
        .join("|"),
    [annotations],
  );

  const bookmarkTolerance = Math.max(28, (section?.text?.length ?? 0) * 0.03);
  const bookmarkHere =
    annotations.find(
      (a) =>
        a.kind === "bookmark" &&
        a.sectionIndex === chapter &&
        Math.abs(a.start - charNow) <= bookmarkTolerance,
    ) ?? null;

  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef<PendingJump>({
    fraction: initialFraction,
    charOffset:
      jumpTo?.charOffset ??
      (book.state && book.state.charOffset > 0 ? book.state.charOffset : undefined),
  });
  const lastSaveRef = useRef(0);
  const idleTimerRef = useRef<number | null>(null);
  const chromeTimerRef = useRef<number | null>(null);
  const panelsOpenRef = useRef(false);
  const startTimeRef = useRef(Date.now());
  const ttsTokenRef = useRef(0);
  const ttsContinueRef = useRef(false);
  const closedRef = useRef(false);
  const lastCommitRef = useRef(-1);
  const saveLatestRef = useRef<() => void>(() => undefined);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  panelsOpenRef.current =
    showToc || showSettings || showSearch || selBar !== null || activeAnn !== null;

  function updateSettings(patch: Partial<ReaderSettings>): void {
    const next = { ...settings, ...patch };
    setSettings(next);
    onSettings(next);
  }

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  function patchSettingsLive(patch: Partial<ReaderSettings>): void {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    onSettings(next);
  }
  function pinchFontSize(factor: number): void {
    const current = settingsRef.current.fontSize;
    const next = Math.min(42, Math.max(12, Math.round(current * factor * 2) / 2));
    if (next !== current) patchSettingsLive({ fontSize: next });
  }
  function tapSide(side: "left" | "right"): void {
    const action = side === "left" ? (settings.tapLeft ?? "prev") : (settings.tapRight ?? "next");
    if (action === "prev") prevPageOrChapter();
    else if (action === "next") nextPageOrChapter();
    else if (action === "chrome") {
      setChromeVisible((v) => !v);
      pokeChrome();
    }
  }

  const lastPokeRef = useRef(0);
  function pokeChrome(): void {
    setChromeVisible(true);
    const now = Date.now();
    if (now - lastPokeRef.current < 700) return;
    lastPokeRef.current = now;
    if (chromeTimerRef.current) window.clearTimeout(chromeTimerRef.current);
    chromeTimerRef.current = window.setTimeout(() => {
      if (!panelsOpenRef.current) setChromeVisible(false);
    }, 3400);
  }

  useEffect(() => {
    pokeChrome();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showToc, showSettings, showSearch, activeAnnId]);

  function currentFraction(): number {
    const el = scrollRef.current;
    if (!el || pageLike) return 0;
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 0;
  }

  /** Character offset (in rendered DOM text coordinates) near the reading line. */
  function domCharOffset(): number {
    const host = articleRef.current;
    const scroller = scrollRef.current;
    const rawLen = host?.textContent?.length ?? section?.text?.length ?? 0;
    if (!host || !scroller || pageLike) return 0;
    try {
      const rect = scroller.getBoundingClientRect();
      const range = document.caretRangeFromPoint?.(
        rect.left + rect.width / 2,
        rect.top + rect.height * 0.32,
      );
      if (range && host.contains(range.startContainer)) {
        return charOffsetOf(host, range.startContainer, range.startOffset);
      }
    } catch {
      /* caretRangeFromPoint unsupported — fall through to fraction estimate */
    }
    return Math.round(currentFraction() * rawLen);
  }

  function computeState(): ReadingState {
    let progress: number;
    let fraction: number;
    let charOffset: number;
    if (pageLike) {
      fraction = sectionCount <= 1 ? 1 : chapter / (sectionCount - 1);
      charOffset = 0;
      progress = sectionCount > 0 ? (chapter + 1) / sectionCount : 0;
    } else {
      fraction = currentFraction();
      charOffset = domCharOffset();
      const len = section?.text?.length ?? 0;
      progress = totalChars > 0 ? (charsBefore + fraction * len) / totalChars : 0;
    }
    return { sectionIndex: chapter, fraction, charOffset, progress, updatedAt: Date.now() };
  }

  function savePosition(force = false): void {
    if (closedRef.current) return;
    const now = Date.now();
    if (!force && now - lastSaveRef.current < 1500) return;
    lastSaveRef.current = now;
    const state = computeState();
    setProgressNow(state.progress);
    setCharNow(state.charOffset);
    onSaveState(state);
  }
  saveLatestRef.current = () => savePosition(true);

  useEffect(() => {
    return () => {
      if (!closedRef.current) saveLatestRef.current();
      ttsTokenRef.current += 1;
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
      if (chromeTimerRef.current) window.clearTimeout(chromeTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function gotoChapter(index: number, fraction = 0, opts?: { charOffset?: number; searchText?: string }): void {
    const target = Math.min(Math.max(0, index), sectionCount - 1);
    savePosition(true);
    pendingRef.current = { fraction, charOffset: opts?.charOffset, searchText: opts?.searchText };
    setChapter(target);
    setJumpNonce((n) => n + 1);
    setSelBar(null);
    setActiveAnnId(null);
    setPagePop(null);
    cancelPageSelection();
    pokeChrome();
  }

  function nextPageOrChapter(): void {
    if (pageLike) {
      if (chapter < sectionCount - 1) {
        gotoChapter(Math.min(chapter + (isDouble ? 2 : 1), sectionCount - 1), 0);
      }
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    if (settings.mode === "page" && el.scrollTop < max - 4) {
      el.scrollBy({ top: el.clientHeight * 0.98, behavior: "smooth" });
    } else if (chapter < sectionCount - 1) {
      gotoChapter(chapter + 1, 0);
    }
  }

  function prevPageOrChapter(): void {
    if (pageLike) {
      if (chapter > 0) gotoChapter(Math.max(chapter - (isDouble ? 2 : 1), 0), 0);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    if (settings.mode === "page" && el.scrollTop > 4) {
      el.scrollBy({ top: -el.clientHeight * 0.98, behavior: "smooth" });
    } else if (chapter > 0) {
      gotoChapter(chapter - 1, 1);
    }
  }

  /* --------------------------- content render --------------------------- */
  useEffect(() => {
    if (pageLike) return;
    const host = articleRef.current;
    if (!host || !section) return;
    host.innerHTML = section.html ?? "";
    const chapterAnns = annotationsRef.current.filter((a) => a.sectionIndex === chapter && !a.pageRect);
    applyHighlights(host, chapterAnns);
    // annSignature stands in for `annotations` so unrelated saves don't reset the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter, section?.id, annSignature, pageLike]);

  function scrollToCharOffset(charOffset: number): boolean {
    const host = articleRef.current;
    const scroller = scrollRef.current;
    if (!host || !scroller) return false;
    const pos = positionAtOffset(host, charOffset);
    if (!pos) return false;
    let el: HTMLElement | null = pos.node.parentElement;
    while (el && el !== host) {
      if (/^(P|H[1-6]|LI|BLOCKQUOTE|PRE|FIGURE|TR)$/.test(el.tagName)) break;
      el = el.parentElement;
    }
    const target = el ?? host;
    const top =
      target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 84;
    scroller.scrollTop = Math.max(0, top);
    return true;
  }

  /* ------------------------------ restore ------------------------------- */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    raf = window.requestAnimationFrame(() => {
      if (pageLike) {
        el.scrollTop = 0;
        return;
      }
      const pending = pendingRef.current;
      let done = false;
      if (pending.charOffset !== undefined) {
        done = scrollToCharOffset(pending.charOffset);
      }
      if (!done && pending.searchText) {
        const host = articleRef.current;
        const raw = host?.textContent ?? "";
        const q = pending.searchText.toLowerCase();
        const expected = Math.floor((host?.textContent.length ?? 0) * pending.fraction * 0.7);
        let idx = raw.toLowerCase().indexOf(q, Math.max(0, expected - 200));
        if (idx < 0) idx = raw.toLowerCase().indexOf(q);
        if (idx >= 0) done = scrollToCharOffset(idx);
      }
      if (!done) {
        const max = el.scrollHeight - el.clientHeight;
        el.scrollTop = pending.fraction * max;
      }
      pendingRef.current = { fraction: 0 };
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter, jumpNonce, pageLike]);


  /* True-quality PDF pages, rendered from the untouched original file.
     The document lives in STATE (never a ref) and each load effect destroys
     exactly the document it created, so a cancelled load can never leave a
     destroyed document behind — the old ref+nonce scheme could, which showed
     up as permanently blank pages on big files. disableAutoFetch stops pdf.js
     from pulling every page's resources upfront on huge files. */
  useEffect(() => {
    if (!pdfOriginal || !book.blob) {
      setPdfDoc(null);
      return;
    }
    let cancelled = false;
    let created: Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]> | null = null;
    (async () => {
      try {
        const bytes = new Uint8Array(await book.blob!.arrayBuffer());
        const doc = await pdfjsLib.getDocument({
          data: bytes,
          disableAutoFetch: true,
        } as never).promise;
        created = doc;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        pdfPageCacheRef.current.clear();
    pdfPageMetaRef.current.clear();
        setPdfDoc(doc);
      } catch {
        if (!cancelled) updateSettings({ pdfRender: "text" });
      }
    })();
    return () => {
      cancelled = true;
      if (created) void created.destroy();
      setPdfDoc((cur) => (cur === created ? null : cur));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfOriginal, book.id]);

  async function renderPdfPageToCanvas(
    doc: Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>,
    index: number,
    targetCssWidth?: number,
  ): Promise<HTMLCanvasElement | null> {
    const host = pdfHostRef.current;
    const hostWidth = host?.clientWidth || window.innerWidth;
    const perPage =
      targetCssWidth ??
      (isDouble
        ? Math.max(220, hostWidth / 2 - 14)
        : Math.min(Math.max(280, hostWidth - 32), 1100));
    const page = await doc.getPage(index + 1);
    try {
      const base = page.getViewport({ scale: 1 });
      /* DPR-aware scale for crispness, hard pixel caps so giant pages stay fast. */
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      let scale = Math.min(2.5, Math.max(1, (perPage * dpr) / base.width));
      const pixelScaleCap = Math.min(2600 / base.width, 3400 / base.height);
      if (scale > pixelScaleCap) scale = Math.max(1, pixelScaleCap);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return null;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport } as never).promise;
      const cropped = cropCanvasMargins(canvas);
      pdfPageMetaRef.current.set(index, {
        scale,
        fullW: canvas.width,
        fullH: canvas.height,
        cropL: cropped ? cropped.left : 0,
        cropT: cropped ? cropped.top : 0,
        cropW: cropped ? cropped.width : canvas.width,
        cropH: cropped ? cropped.height : canvas.height,
      });
      return cropped ? cropped.canvas : canvas;
    } finally {
      page.cleanup();
    }
  }

  useEffect(() => {
    if (pdfContinuous || !pdfOriginal || !pdfDoc || !pdfHostRef.current) return;
    let cancelled = false;
    let prefetchTimer = 0;
    (async () => {
      const host = pdfHostRef.current;
      if (!host) return;
      setPdfHasPage(false);
      host.innerHTML = "";
      const indexes = isDouble ? [chapter, chapter + 1] : [chapter];
      let attempted = 0;
      for (const index of indexes) {
        if (cancelled || index < 0 || index >= sectionCount) continue;
        attempted++;
        try {
          let canvas = pdfPageCacheRef.current.get(index);
          if (!canvas) {
            const fresh = await renderPdfPageToCanvas(pdfDoc, index);
            if (!fresh) continue;
            canvas = fresh;
            pdfPageCacheRef.current.set(index, canvas);
            while (pdfPageCacheRef.current.size > 8) {
              const oldest = pdfPageCacheRef.current.keys().next().value as number;
              pdfPageCacheRef.current.delete(oldest);
            }
          }
          if (cancelled) return;
          const wrap = document.createElement("div");
          wrap.className = "pdf-page-wrap";
          wrap.dataset.index = String(index);
          wrap.appendChild(canvas);
          host.appendChild(wrap);
        } catch {
          /* per-page failure: the empty-host fallback below handles it */
        }
      }
      if (cancelled) return;
      if (host.childElementCount > 0) {
        setPdfHasPage(true);
        /* Pre-render the next page(s) during idle time so turns feel instant. */
        const nextIndexes = isDouble ? [chapter + 2, chapter + 3] : [chapter + 1];
        prefetchTimer = window.setTimeout(() => {
          void (async () => {
            for (const idx of nextIndexes) {
              if (idx < 0 || idx >= sectionCount || pdfPageCacheRef.current.has(idx)) continue;
              try {
                const c = await renderPdfPageToCanvas(pdfDoc, idx);
                if (c) pdfPageCacheRef.current.set(idx, c);
              } catch {
                /* prefetch is best-effort */
              }
            }
          })();
        }, 300);
      } else if (attempted > 0) {
        /* Document loaded but no page would render — degrade to text mode
           instead of staring at a blank page forever. */
        updateSettings({ pdfRender: "text" });
      }
    })();
    return () => {
      cancelled = true;
      if (prefetchTimer) window.clearTimeout(prefetchTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfOriginal, pdfDoc, chapter, isDouble, sectionCount, pdfContinuous]);

  /* ---------------- continuous-scroll PDF mode ----------------
     Pages are lightweight placeholders (measured aspect ratios); real
     canvases render via IntersectionObserver as they near the viewport,
     reusing the same cache/renderer as flip mode. Scroll-spy reports the
     current page back as `chapter` (debounced) so progress saves, the
     title bar and keyboard turns all keep working. */
  useEffect(() => {
    if (!pdfContinuous || !pdfDoc) return;
    let cancelled = false;
    (async () => {
      const sizes = new Map<number, number>();
      for (let i = 0; i < sectionCount; i++) {
        if (cancelled) return;
        try {
          const pg = await pdfDoc.getPage(i + 1);
          const vp = pg.getViewport({ scale: 1 });
          sizes.set(i, vp.height / vp.width);
          pg.cleanup();
        } catch {
          sizes.set(i, 1.414);
        }
        if (i % 25 === 24) setContRatios(new Map(sizes));
      }
      if (!cancelled) setContRatios(new Map(sizes));
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfContinuous, pdfDoc, sectionCount]);

  useEffect(() => {
    if (!pdfContinuous) return;
    const root = zoomContainerRef.current;
    if (!root) return;
    const measure = () => setContW(root.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    return () => ro.disconnect();
  }, [pdfContinuous, pdfDoc]);

  useEffect(() => {
    if (!pdfContinuous || !pdfDoc) return;
    const root = zoomContainerRef.current;
    if (!root) return;
    pdfPageCacheRef.current.clear();
    pdfPageMetaRef.current.clear();
    const colCss = Math.min(Math.max((contW || root.clientWidth) - 24, 280), 1100) * zoom.scale;
    const renderContPage = async (idx: number): Promise<void> => {
      const el = pdfContPagesRef.current.get(idx);
      if (!el || el.dataset.done === "1") return;
      el.dataset.done = "1";
      let canvas = pdfPageCacheRef.current.get(idx);
      if (!canvas) {
        try {
          canvas = (await renderPdfPageToCanvas(pdfDoc, idx, colCss)) ?? undefined;
        } catch {
          canvas = undefined;
        }
        if (canvas) {
          pdfPageCacheRef.current.set(idx, canvas);
          while (pdfPageCacheRef.current.size > 48) {
            const oldest = pdfPageCacheRef.current.keys().next().value as number;
            pdfPageCacheRef.current.delete(oldest);
          }
        }
      }
      if (!canvas) {
        el.dataset.done = "";
        return;
      }
      canvas.style.width = "100%";
      canvas.style.height = "auto";
      canvas.style.display = "block";
      el.replaceChildren(canvas);
      appendPageOverlays(el, idx);
      void mountTextLayer(el, idx);
      el.style.aspectRatio = "auto";
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          void renderContPage(Number((entry.target as HTMLElement).dataset.index));
        }
      },
      { root, rootMargin: "900px 0px", threshold: 0 },
    );
    pdfContPagesRef.current.forEach((el) => {
      el.dataset.done = "";
      el.style.aspectRatio = `1 / ${(contRatios.get(Number(el.dataset.index)) ?? 1.414).toFixed(4)}`;
      io.observe(el);
    });
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfContinuous, pdfDoc, sectionCount, contW, zoom.scale]);

  useEffect(() => {
    if (!pdfContinuous || !pdfDoc) return;
    const root = zoomContainerRef.current;
    if (!root) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idx = Number((entry.target as HTMLElement).dataset.index);
          contPageRef.current = idx;
          window.clearTimeout(contReportTimerRef.current);
          contReportTimerRef.current = window.setTimeout(() => {
            if (idx !== chapterRef.current) setChapter(idx);
          }, 350);
        }
      },
      { root, rootMargin: "-40% 0px -40% 0px", threshold: 0 },
    );
    pdfContPagesRef.current.forEach((el) => io.observe(el));
    return () => {
      io.disconnect();
      window.clearTimeout(contReportTimerRef.current);
    };
  }, [pdfContinuous, pdfDoc, sectionCount]);

  useEffect(() => {
    if (!pdfContinuous || !pdfDoc) return;
    const root = zoomContainerRef.current;
    const el = pdfContPagesRef.current.get(chapterRef.current);
    if (!root || !el || contInitRef.current) return;
    contInitRef.current = true;
    contPageRef.current = chapterRef.current;
    root.scrollTop = Math.max(0, el.offsetTop - 12);
  }, [pdfContinuous, pdfDoc]);

  useEffect(() => {
    if (!pdfContinuous) return;
    if (chapter === contPageRef.current) return;
    const root = zoomContainerRef.current;
    const el = pdfContPagesRef.current.get(chapter);
    if (root && el) {
      contPageRef.current = chapter;
      root.scrollTo({ top: Math.max(0, el.offsetTop - 12), behavior: "smooth" });
    }
  }, [chapter, pdfContinuous]);


  /* PDFs open light (metadata only); pull full text on demand for text mode. */
  const pdfTextRequestedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isPdfBook || settings.pdfRender !== "text" || !book.blob || !onReplaceParsed) return;
    if (pdfTextRequestedRef.current === book.id) return;
    const needsText =
      parsed.sections.length > 0 &&
      parsed.sections.every((sec) => !(sec.text && sec.text.trim()));
    if (!needsText) return;
    pdfTextRequestedRef.current = book.id;
    let cancelled = false;
    (async () => {
      try {
        const { parsePdfText } = await import("../lib/parsers");
        const full = await parsePdfText(book.blob as Blob);
        if (!cancelled) onReplaceParsed(full);
      } catch {
        /* light sections stay; original-page mode still works */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isPdfBook, settings.pdfRender, parsed, book.id, book.blob, onReplaceParsed]);

  /* Auto night-warmth: applied once when enabled/opened, never fights manual tweaks after. */
  const autoWarmthAppliedRef = useRef(false);
  useEffect(() => {
    if (!settings.autoWarmth) {
      autoWarmthAppliedRef.current = false;
      return;
    }
    if (autoWarmthAppliedRef.current) return;
    autoWarmthAppliedRef.current = true;
    const hour = new Date().getHours();
    const target = hour >= 19 || hour < 6 ? 75 : 30;
    if (Math.abs(settings.warmth - target) > 4) updateSettings({ warmth: target });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.autoWarmth]);

  /* Fullscreen when a book opens (best effort). */
  useEffect(() => {
    if (!settings.openFullscreen) return;
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Orientation lock while reading (best effort — Chrome needs fullscreen for lock()). */
  useEffect(() => {
    const orient = settings.orientation ?? "auto";
    try {
      const o = screen.orientation as ScreenOrientation & { lock?: (value: string) => Promise<void> };
      if (orient === "auto") o.unlock?.();
      else if (o.lock) void o.lock(orient).catch(() => undefined);
    } catch {
      /* unsupported here */
    }
    return () => {
      try {
        screen.orientation.unlock?.();
      } catch {
        /* ignore */
      }
    };
  }, [settings.orientation, isFullscreen]);

  /* Keep-screen-awake while reading (best effort). */
  useEffect(() => {
    if (!settings.wakeLock) return;
    let sentinel: any = null;
    let cancelled = false;
    const acquire = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: "screen") => Promise<any> };
        };
        if (!nav.wakeLock || cancelled) return;
        sentinel = await nav.wakeLock.request("screen");
      } catch {
        /* unsupported or denied — reading still works */
      }
    };
    void acquire();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void sentinel?.release?.()?.catch?.(() => undefined);
    };
  }, [settings.wakeLock]);


  /* Custom fonts: register stored faces once, allow adding/removing .woff/.ttf/.otf files. */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const fonts = await dbAllFonts();
        if (cancelled) return;
        setCustomFonts(fonts);
        for (const f of fonts) {
          try {
            const face = new FontFace(f.family, f.buffer);
            await face.load();
            document.fonts.add(face);
            fontFacesRef.current.set(f.id, face);
          } catch {
            /* unreadable font file — skip it */
          }
        }
      } catch {
        /* storage unavailable */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function addCustomFont(file: File): Promise<void> {
    try {
      const buffer = await file.arrayBuffer();
      const id = uid("font");
      const family = `pefont-${id.replace(/[^a-z0-9]/gi, "")}`;
      const face = new FontFace(family, buffer);
      await face.load();
      document.fonts.add(face);
      fontFacesRef.current.set(id, face);
      const label = file.name.replace(/\.(woff2?|ttf|otf)$/i, "");
      const stored: StoredFont = { id, label, family, buffer };
      await dbPutFont(stored);
      setCustomFonts((prev) => [...prev, stored]);
      updateSettings({ fontFamily: `'${family}'` });
    } catch {
      /* not a valid font file */
    }
  }

  async function removeCustomFont(font: StoredFont): Promise<void> {
    try {
      await dbDeleteFont(font.id);
    } catch {
      /* ignore */
    }
    const face = fontFacesRef.current.get(font.id);
    if (face) {
      try {
        document.fonts.delete(face);
      } catch {
        /* ignore */
      }
      fontFacesRef.current.delete(font.id);
    }
    setCustomFonts((prev) => prev.filter((f) => f.id !== font.id));
    if (settings.fontFamily === `'${font.family}'`) {
      updateSettings({ fontFamily: FONT_OPTIONS[0].value });
    }
  }

  /* Sleep timer: stops read-aloud and hands-free scrolling when it ends. */
  useEffect(() => {
    if (sleepMins <= 0) return;
    const t = window.setTimeout(() => {
      stopTts();
      setAutoPlaying(false);
    }, sleepMins * 60000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sleepMins]);

  /* Dictionary lookup for the selected word (free dictionaryapi.dev, graceful offline). */
  async function lookupWord(raw: string, anchor: { x: number; y: number }): Promise<void> {
    const match = /^[A-Za-z][A-Za-z'-]*/.exec(raw.trim());
    const word = (match?.[0] ?? "").toLowerCase();
    if (!word) return;
    setDict({ word, anchor, status: "loading" });
    try {
      const ctl = new AbortController();
      const timer = window.setTimeout(() => ctl.abort(), 6000);
      const res = await fetch(
        `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`,
        { signal: ctl.signal },
      );
      window.clearTimeout(timer);
      if (!res.ok) throw new Error("not found");
      const data: any = await res.json();
      const entry = Array.isArray(data) ? data[0] : null;
      const meanings = ((entry?.meanings ?? []) as any[])
        .slice(0, 3)
        .map((m: any) => ({
          pos: String(m.partOfSpeech ?? ""),
          defs: ((m.definitions ?? []) as any[])
            .slice(0, 2)
            .map((d: any) => String(d.definition ?? ""))
            .filter(Boolean),
        }))
        .filter((m) => m.defs.length > 0);
      setDict({ word, anchor, status: "done", phonetic: entry?.phonetic, meanings });
    } catch {
      setDict({ word, anchor, status: "error" });
    }
  }

  function handleScroll(): void {
    setSelBar(null);
    savePosition();
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = window.setTimeout(() => savePosition(true), 900);
  }

  /* ------------------------------ selection ----------------------------- */
  function captureSelection(): void {
    const sel = window.getSelection();
    const host = articleRef.current;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !host) {
      setSelBar(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer)) {
      setSelBar(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelBar(null);
      return;
    }
    const start = charOffsetOf(host, range.startContainer, range.startOffset);
    const end = charOffsetOf(host, range.endContainer, range.endOffset);
    const rect = range.getBoundingClientRect();
    setSelBar({
      x: Math.min(Math.max(12, rect.left + rect.width / 2 - 160), Math.max(12, window.innerWidth - 332)),
      y: Math.max(76, rect.top - 66),
      text,
      start: Math.min(start, end),
      end: Math.max(start, end),
    });
    setNoteMode(false);
    setNoteDraft("");
    pokeChrome();
  }

  function addHighlight(color: string, kind: "highlight" | "note" = "highlight", note?: string): void {
    if (!selBar || !section) return;
    onAddAnnotation({
      bookId: book.id,
      kind,
      sectionIndex: chapter,
      sectionTitle: section.title,
      start: selBar.start,
      end: selBar.end,
      text: selBar.text,
      color,
      note,
    });
    window.getSelection()?.removeAllRanges();
    setSelBar(null);
    setNoteMode(false);
  }

  function toggleBookmark(): void {
    const cur = isImages ? 0 : domCharOffset();
    const tolerance = Math.max(28, (section?.text?.length ?? 0) * 0.03);
    const existing = annotations.find(
      (a) => a.kind === "bookmark" && a.sectionIndex === chapter && Math.abs(a.start - cur) <= tolerance,
    );
    if (existing) {
      onDeleteAnnotation(existing.id);
      return;
    }
    const hostText = articleRef.current?.textContent ?? section?.text ?? "";
    onAddAnnotation({
      bookId: book.id,
      kind: "bookmark",
      sectionIndex: chapter,
      sectionTitle: section?.title ?? "",
      start: cur,
      end: cur,
      text: hostText.slice(cur, cur + 90),
      color: theme.accent,
      ...(pageLike ? { pageLabel: `Page ${chapter + 1}` } : {}),
    });
  }

  function handleArticleClick(event: ReactMouseEvent<HTMLDivElement>): void {
    const target = event.target as HTMLElement;
    const mark = target.closest<HTMLElement>("mark[data-ann-id]");
    if (mark?.dataset.annId) {
      const ann = annotations.find((a) => a.id === mark.dataset.annId);
      if (ann) {
        setActiveAnnId(ann.id);
        setAnnNoteDraft(ann.note ?? "");
        pokeChrome();
      }
      return;
    }
    const link = target.closest<HTMLElement>("a[data-link]");
    if (link?.dataset.link) {
      event.preventDefault();
      const idx = hrefToSection.get(link.dataset.link);
      if (idx !== undefined) gotoChapter(idx, 0);
    }
  }

  /* -------------------------------- search ------------------------------ */
  const deferredQuery = useDeferredValue(query);
  const searchResults = useMemo<SearchResult[]>(() => {
    const q = deferredQuery.trim().toLowerCase();
    if (q.length < 2 || isImages) return [];
    const results: SearchResult[] = [];
    const from = searchScope === "chapter" ? chapter : 0;
    const to = searchScope === "chapter" ? chapter + 1 : parsed.sections.length;
    for (let sectionIndex = from; sectionIndex < to && results.length < 120; sectionIndex++) {
      const sec = parsed.sections[sectionIndex];
      if (!sec) continue;
      const text = sec.text ?? "";
      if (!text) continue;
      const lower = text.toLowerCase();
      let idxFrom = 0;
      let guard = 0;
      while (guard < 8) {
        const idx = lower.indexOf(q, idxFrom);
        if (idx < 0) break;
        const start = Math.max(0, idx - 45);
        const end = Math.min(text.length, idx + q.length + 45);
        results.push({
          sectionIndex,
          charIndex: idx,
          snippet: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
          sectionTitle: sec.title,
        });
        idxFrom = idx + q.length;
        guard += 1;
        if (results.length >= 120) break;
      }
    }
    return results;
  }, [deferredQuery, parsed, isImages, searchScope, chapter]);

  function jumpToSearchResult(result: SearchResult): void {
    const len = parsed.sections[result.sectionIndex]?.text?.length ?? 0;
    gotoChapter(result.sectionIndex, len > 0 ? result.charIndex / len : 0, {
      searchText: query.trim(),
    });
    setShowSearch(false);
  }

  function openSearch(): void {
    setShowSearch(true);
    pokeChrome();
    window.setTimeout(() => searchInputRef.current?.focus(), 60);
  }

  /* ------------------------------ auto-scroll --------------------------- */
  useEffect(() => {
    if (!autoPlaying) return;
    let raf = 0;
    let last = performance.now();
    const startedAt = performance.now();
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      const el = pdfContinuous ? zoomContainerRef.current : scrollRef.current;
      if (el) {
        el.scrollTop += settings.autoSpeed * dt;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) {
          if (chapter < sectionCount - 1) {
            /* Dwell briefly on short pages so auto-turn doesn't machine-gun
               through a chapter whose content fits the screen. */
            if (now - startedAt > 1400) {
              gotoChapter(chapter + (isDouble ? 2 : 1), 0);
              return;
            }
          } else {
            setAutoPlaying(false);
            return;
          }
        }
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPlaying, chapter, settings.autoSpeed, isImages, isDouble, sectionCount]);

  /* --------------------------------- TTS -------------------------------- */
  useEffect(() => {
    if (!("speechSynthesis" in window)) return;
    const load = () => setVoices(window.speechSynthesis.getVoices());
    load();
    window.speechSynthesis.addEventListener("voiceschanged", load);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", load);
  }, []);

  function splitSentences(text: string): string[] {
    return (
      text
        .replace(/\s+/g, " ")
        .match(/[^.!?…]+[.!?…]+["”)]?\s*|[^.!?…]+$/g)
        ?.map((s) => s.trim())
        .filter(Boolean) ?? []
    );
  }

  function pickVoice(): SpeechSynthesisVoice | undefined {
    if (!("speechSynthesis" in window)) return undefined;
    return (
      voices.find((v) => v.voiceURI === voiceURI) ??
      window.speechSynthesis.getVoices().find((v) => v.default) ??
      window.speechSynthesis.getVoices()[0]
    );
  }

  function speakSection(sectionIndex: number, fromFraction: number): void {
    if (!("speechSynthesis" in window)) return;
    const token = ++ttsTokenRef.current;
    window.speechSynthesis.cancel();
    const sentences = splitSentences(parsed.sections[sectionIndex]?.text ?? "");
    if (sentences.length === 0) return;
    const startAt = Math.min(sentences.length - 1, Math.floor(fromFraction * sentences.length));
    const speakFrom = (i: number) => {
      if (ttsTokenRef.current !== token) return;
      if (i >= sentences.length) {
        if (ttsContinueRef.current && sectionIndex < sectionCount - 1) {
          gotoChapter(sectionIndex + 1, 0);
          window.setTimeout(() => speakSection(sectionIndex + 1, 0), 350);
        } else {
          setTtsState("idle");
          setSpeakingLine("");
        }
        return;
      }
      const utterance = new SpeechSynthesisUtterance(sentences[i]);
      utterance.rate = settings.ttsRate;
      const voice = pickVoice();
      if (voice) utterance.voice = voice;
      utterance.onend = () => speakFrom(i + 1);
      utterance.onerror = () => {
        if (ttsTokenRef.current === token) setTtsState("idle");
      };
      setSpeakingLine(sentences[i]);
      window.speechSynthesis.speak(utterance);
    };
    ttsContinueRef.current = true;
    setTtsState("playing");
    speakFrom(Math.max(0, startAt));
  }

  function speakTextNow(text: string): void {
    if (!("speechSynthesis" in window)) return;
    const token = ++ttsTokenRef.current;
    ttsContinueRef.current = false;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = settings.ttsRate;
    const voice = pickVoice();
    if (voice) utterance.voice = voice;
    utterance.onend = () => {
      if (ttsTokenRef.current === token) {
        setTtsState("idle");
        setSpeakingLine("");
      }
    };
    setTtsState("playing");
    setSpeakingLine(text);
    window.speechSynthesis.speak(utterance);
  }

  function toggleTts(): void {
    if (!("speechSynthesis" in window)) return;
    if (ttsState === "playing") {
      window.speechSynthesis.pause();
      setTtsState("paused");
    } else if (ttsState === "paused") {
      window.speechSynthesis.resume();
      setTtsState("playing");
    } else if (isImages) {
      speakTextNow(section?.text ?? "");
    } else {
      speakSection(chapter, currentFraction());
    }
  }

  function stopTts(): void {
    ttsTokenRef.current += 1;
    ttsContinueRef.current = false;
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    setTtsState("idle");
    setSpeakingLine("");
  }

  /* ------------------------------ fullscreen ---------------------------- */
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  function toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void document.documentElement.requestFullscreen().catch(() => undefined);
    }
  }

  /* -------------------------------- ruler ------------------------------- */
  function handleRulerDown(event: ReactPointerEvent<HTMLElement>): void {
    event.preventDefault();
    setRulerDragging(true);
  }

  useEffect(() => {
    if (!rulerDragging) return;
    const move = (event: globalThis.PointerEvent) => {
      const el = scrollRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const y = ((event.clientY - rect.top) / rect.height) * 100;
      updateSettings({ rulerY: Math.min(92, Math.max(8, y)) });
    };
    const up = () => setRulerDragging(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rulerDragging]);

  /* ------------------------------ keyboard ------------------------------ */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName ?? "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if (event.key === "Escape") {
        if (showShortcuts) setShowShortcuts(false);
        else if (selBar) setSelBar(null);
        else if (activeAnn) setActiveAnnId(null);
        else if (showSearch) setShowSearch(false);
        else if (showToc) setShowToc(false);
        else if (showSettings) setShowSettings(false);
        else handleClose();
        return;
      }
      if (typing) return;
      switch (event.key) {
        case "ArrowRight":
        case "PageDown":
        case " ":
          event.preventDefault();
          setAutoPlaying(false);
          nextPageOrChapter();
          break;
        case "ArrowLeft":
        case "PageUp":
          event.preventDefault();
          prevPageOrChapter();
          break;
        case "AudioVolumeUp":
        case "VolumeUp":
        case "MediaTrackNext":
          if (settings.volumeKeys === false) break;
          event.preventDefault();
          nextPageOrChapter();
          break;
        case "AudioVolumeDown":
        case "VolumeDown":
        case "MediaTrackPrevious":
          if (settings.volumeKeys === false) break;
          event.preventDefault();
          prevPageOrChapter();
          break;
        case "ArrowDown":
          scrollRef.current?.scrollBy({ top: 180, behavior: "smooth" });
          pokeChrome();
          break;
        case "ArrowUp":
          scrollRef.current?.scrollBy({ top: -180, behavior: "smooth" });
          pokeChrome();
          break;
        case "t":
        case "T": {
          const idx = THEMES.findIndex((t) => t.id === settings.themeId);
          const next = THEMES[(idx + 1) % THEMES.length];
          updateSettings({ themeId: next.id, warmth: next.warmthDefault });
          break;
        }
        case "f":
        case "F":
          toggleFullscreen();
          break;
        case "s":
        case "S":
        case "/":
          if (isImages) break;
          event.preventDefault();
          if (showSearch) setShowSearch(false);
          else openSearch();
          break;
        case "b":
        case "B":
          toggleBookmark();
          break;
        case "c":
        case "C":
          setShowToc((v) => !v);
          pokeChrome();
          break;
        case "a":
        case "A":
          setShowSettings((v) => !v);
          pokeChrome();
          break;
        case "?":
          setShowShortcuts((v) => !v);
          break;
        case "+":
        case "=":
          updateSettings({ fontSize: Math.min(30, settings.fontSize + 1) });
          break;
        case "-":
        case "_":
          updateSettings({ fontSize: Math.max(12, settings.fontSize - 1) });
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function handleClose(): void {
    closedRef.current = true;
    const finalState = computeState();
    const readChars = Math.max(
      0,
      charsBefore + charNow - (startTotalRef.current ?? 0),
    );
    if (readChars > 0) finalState.sessionChars = readChars;
    if (pagesTurnedRef.current > 0) finalState.sessionPages = pagesTurnedRef.current;
    stopTts();
    setAutoPlaying(false);
    onClose(Math.round((Date.now() - startTimeRef.current) / 1000), finalState, settings);
  }

  const startTotalRef = useRef<number | null>(null);
  if (startTotalRef.current === null && parsed.sections.length > 0) {
    startTotalRef.current =
      parsed.sections
        .slice(0, initialChapter)
        .reduce((sum, sec) => sum + (sec.text?.length ?? 0), 0) +
      (jumpTo?.charOffset ?? book.state?.charOffset ?? 0);
  }
  const learnedPace =
    paceCharsPerSecProp && paceCharsPerSecProp > 0 ? paceCharsPerSecProp : 1200 / 60;
  const fmtEta = (mins: number): string =>
    mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`;
  const etaChapterMins = Math.round(
    Math.max(0, (section?.text?.length ?? 0) - charNow) / learnedPace / 60,
  );
  const etaBookMins = Math.round(
    Math.max(0, totalChars - charsBefore - charNow) / learnedPace / 60,
  );
  const etaText =
    totalChars > 0
      ? `≈${fmtEta(etaChapterMins)} in chapter · ≈${fmtEta(etaBookMins)} left in book`
      : "";

  function jumpToProgress(value: number): void {
    if (pageLike) {
      gotoChapter(Math.round((value / 1000) * (sectionCount - 1)), 0);
      return;
    }
    const targetChar = (value / 1000) * totalChars;
    let acc = 0;
    for (let i = 0; i < parsed.sections.length; i++) {
      const len = parsed.sections[i].text?.length ?? 0;
      if (acc + len >= targetChar) {
        gotoChapter(i, len > 0 ? (targetChar - acc) / len : 0);
        return;
      }
      acc += len;
    }
    gotoChapter(sectionCount - 1, 1);
  }

  const readerVars = {
    "--rbg": theme.bg,
    "--rsurface": theme.surface,
    "--rtext": theme.text,
    "--rmuted": theme.muted,
    "--raccent": theme.accent,
    "--rborder": theme.border,
  } as CSSProperties;

  const tocItems: TocItem[] =
    parsed.toc.length > 0
      ? parsed.toc
      : parsed.sections.map((s, i) => ({ id: s.id, label: s.title, sectionIndex: i, depth: 0 }));

  const tocPercents = useMemo(() => {
    const lens = parsed.sections.map((sec) => sec.text?.length ?? 0);
    const total = lens.reduce((a, b) => a + b, 0);
    let acc = 0;
    return lens.map((len) => {
      const pct = total > 0 ? Math.round((acc / total) * 100) : 0;
      acc += len;
      return pct;
    });
  }, [parsed]);

  const chapterBookmarks = annotations.filter((a) => a.kind === "bookmark");
  const chromeClass = chromeVisible ? "" : " chrome-hidden";
  const pct = Math.round(progressNow * 100);


  return (
    <div
      ref={readerRootRef}
      className="reader-root"
      style={readerVars}
      role="dialog"
      aria-label={`Reading ${book.title}`}
      onPointerMove={pokeChrome}
      onTouchStart={pokeChrome}
    >
      {/* Top bar: title left, one icon-only tool bar right */}
      <header className={`r-topbar${chromeClass}`}>
        <div className="r-titleblock">
          <strong>{book.title}</strong>
          <span>
            {section?.title ?? ""} · Ch {chapter + 1}/{sectionCount}
            {isImages ? "" : ` · ${pct}%`}
            {!isImages && etaText ? ` · ${etaText}` : ""}
          </span>
        </div>
        <nav className="r-iconbar" aria-label="Reader tools">
          <button
            type="button"
            className="r-icon-btn"
            onClick={handleClose}
            aria-label="Back to library"
            title="Back to library (Esc)"
          >
            <ArrowLeft size={18} />
          </button>
          <button
            type="button"
            className={`r-icon-btn${showToc ? " active" : ""}`}
            onClick={() => { setShowToc(!showToc); pokeChrome(); }}
            aria-label="Table of contents"
            title="Contents (C)"
          >
            <ListTree size={18} />
          </button>
          <button
            type="button"
            className={`r-icon-btn${bookmarkHere ? " active" : ""}`}
            onClick={() => { toggleBookmark(); pokeChrome(); }}
            aria-label={bookmarkHere ? "Remove bookmark here" : "Bookmark this page"}
            title="Bookmark this page (B)"
          >
            {bookmarkHere ? <BookmarkCheck size={18} /> : <Bookmark size={18} />}
          </button>
          {pageLike && (
            <span className="r-zoombar" role="group" aria-label="Page zoom">
              <button
                type="button"
                className="r-icon-btn"
                onClick={() => { zoomStep(0.8); pokeChrome(); }}
                aria-label="Zoom out"
                title="Zoom out (Ctrl+-)"
                disabled={zoom.scale <= 0.26}
              >
                <ZoomOut size={18} />
              </button>
              <button
                type="button"
                className="r-zoom-pct"
                onClick={() => { setZoom({ scale: 1, x: 0, y: 0 }); pokeChrome(); }}
                aria-label="Reset zoom to fit page"
                title="Reset zoom (Ctrl+0)"
              >
                {Math.round(zoom.scale * 100)}%
              </button>
              <button
                type="button"
                className="r-icon-btn"
                onClick={() => { zoomStep(1.25); pokeChrome(); }}
                aria-label="Zoom in"
                title="Zoom in (Ctrl+= or Ctrl+wheel)"
                disabled={zoom.scale >= 3.99}
              >
                <ZoomIn size={18} />
              </button>
            </span>
          )}
          {!isImages && (
            <button
              type="button"
              className={`r-icon-btn${showSearch ? " active" : ""}`}
              onClick={() => (showSearch ? setShowSearch(false) : openSearch())}
              aria-label="Search in book"
              title="Search in book (S)"
            >
              <Search size={18} />
            </button>
          )}
          <button
            type="button"
            className={`r-icon-btn${showSettings ? " active" : ""}`}
            onClick={() => { setShowSettings((v) => !v); pokeChrome(); }}
            aria-label="Reading settings"
            title="Reading settings — theme, text, page view, tools (A)"
          >
            <span className="r-aa-glyph" aria-hidden="true">Aa</span>
          </button>
        </nav>
      </header>

      {/* Search panel */}
      {showSearch && !isImages && (
        <div className="r-searchpanel" role="search">
          <div className="r-searchrow">
            <Search size={16} />
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search this book…"
              aria-label="Search this book"
            />
            <span className="r-muted small">{query.trim().length >= 2 ? `${searchResults.length} matches` : ""}</span>
            <button type="button" className="r-icon-btn small" onClick={() => setShowSearch(false)} aria-label="Close search">
              <X size={16} />
            </button>
          </div>
          <div className="r-searchscope" role="group" aria-label="Search scope">
            <button type="button" className={searchScope === "book" ? "active" : ""} aria-pressed={searchScope === "book"} onClick={() => setSearchScope("book")}>
              Whole book
            </button>
            <button type="button" className={searchScope === "chapter" ? "active" : ""} aria-pressed={searchScope === "chapter"} onClick={() => setSearchScope("chapter")}>
              This chapter
            </button>
          </div>
          {query.trim().length >= 2 && (
            <div className="r-searchresults">
              {searchResults.length === 0 && <p className="r-muted">No matches in this book.</p>}
              {searchResults.map((result, i) => (
                <button
                  key={`${result.sectionIndex}-${result.charIndex}-${i}`}
                  type="button"
                  className="r-searchresult"
                  onClick={() => jumpToSearchResult(result)}
                >
                  <strong>{result.sectionTitle}</strong>
                  <span>{result.snippet}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {speakingLine && ttsState !== "idle" && (
        <div className="r-ttsnow" aria-live="polite">
          <span className="r-tts-pulse" aria-hidden="true" />
          <span>{speakingLine}</span>
          <button type="button" className="r-tts-stop" onClick={stopTts} aria-label="Stop read-aloud">
            <Square size={13} />
          </button>
        </div>
      )}

      {/* Reading area */}
      <div className="reader-body">
        {pdfContinuous ? (
          <div
            ref={zoomContainerRef}
            className="pdf-cont"
            onPointerDown={onZoomPointerDown}
            onPointerMove={(e) => {
              pokeChrome();
              onZoomPointerMove(e);
            }}
            onPointerUp={onZoomPointerEnd}
            onPointerCancel={onZoomPointerEnd}
            onClickCapture={handlePageAnnCapture}
            onMouseUp={handlePdfTextMouseUp}
          >
            <div className="pdf-cont-inner" style={{ width: contW ? `${contColW}px` : "100%" }}>
              {Array.from({ length: sectionCount }, (_, pi) => (
                <div
                  key={pi}
                  data-index={pi}
                  ref={(el) => {
                    if (el) pdfContPagesRef.current.set(pi, el);
                    else pdfContPagesRef.current.delete(pi);
                  }}
                  className="pdf-cont-page pdf-page-wrap"
                  style={{ aspectRatio: `1 / ${(contRatios.get(pi) ?? 1.414).toFixed(4)}` }}
                >
                  <span className="pdf-cont-label">Page {pi + 1}</span>
                </div>
              ))}
            </div>
            <p className="r-muted pdf-cont-caption">
              Page {chapter + 1} of {sectionCount} — scroll to read · Ctrl+wheel widens the column
            </p>
          </div>
        ) : (
        <div
          className="reader-scroll"
          ref={scrollRef}
          onScroll={handleScroll}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setChromeVisible((v) => !v);
              pokeChrome();
            }
          }}
        >
          {pdfOriginal ? (
            <div
              ref={zoomContainerRef}
              className="comic-page pdf-view zoomable"
              style={{ touchAction: zoom.scale > 1 ? "none" : "pan-y" }}
              onPointerDown={onZoomPointerDown}
              onPointerMove={onZoomPointerMove}
              onPointerUp={onZoomPointerEnd}
              onPointerCancel={onZoomPointerEnd}
              onDoubleClick={(e) => toggleZoomAt(e, e.currentTarget)}
              onMouseUp={handlePdfTextMouseUp}
              onClick={(e) => {
                if (zoom.scale > 1.05) return;
                if (Date.now() - justSelectedRef.current < 900) return;
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                if (e.clientX < rect.left + rect.width / 3) tapSide("left");
                else if (e.clientX > rect.left + (rect.width * 2) / 3) tapSide("right");
                else setChromeVisible((v) => !v);
              }}
            >
              <div
                ref={pdfHostRef}
                className={`pdf-canvas-host${isDouble ? " spread" : ""}`}
                onClickCapture={handlePageAnnCapture}
                style={{ filter: `brightness(${settings.brightness / 100})`, ...zoomStyle }}
              />
              {(!pdfDoc || !pdfHasPage) && (
                <div className="pdf-loading" role="status">
                  <span className="pdf-loading-chip">
                    {!pdfDoc ? "Opening PDF…" : "Rendering page…"}
                  </span>
                </div>
              )}
              <p className="r-muted comic-caption">
                {isDouble
                  ? `${chapter + 1}–${Math.min(sectionCount, chapter + 2)} of ${sectionCount} pages — tap sides to turn`
                  : `Page ${chapter + 1} of ${sectionCount} — tap sides to turn · pinch to zoom · drag page to highlight`}
              </p>
            </div>
          ) : isImages ? (
            <div
              ref={zoomContainerRef}
              className={`comic-page zoomable${settings.view === "fit" ? " fit" : ""}`}
              onClickCapture={handlePageAnnCapture}
              style={{ touchAction: zoom.scale > 1 ? "none" : "pan-y" }}
              onPointerDown={onZoomPointerDown}
              onPointerMove={onZoomPointerMove}
              onPointerUp={onZoomPointerEnd}
              onPointerCancel={onZoomPointerEnd}
              onDoubleClick={(e) => toggleZoomAt(e, e.currentTarget)}
              onClick={(e) => {
                if (zoom.scale > 1.05) return;
                if (Date.now() - justSelectedRef.current < 900) return;
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                if (e.clientX < rect.left + rect.width / 3) tapSide("left");
                else if (e.clientX > rect.left + (rect.width * 2) / 3) tapSide("right");
                else setChromeVisible((v) => !v);
              }}
            >
              {isDouble ? (
                <div className="comic-spread" style={zoomStyle}>
                  {section?.imageUrl && (
                    <div className="pdf-page-wrap" data-index={chapter}>
                      <img
                        src={section.imageUrl}
                        alt={section.title}
                        style={{ filter: `brightness(${settings.brightness / 100})` }}
                        draggable={false}
                      />
                    </div>
                  )}
                  {parsed.sections[chapter + 1]?.imageUrl && (
                    <div className="pdf-page-wrap" data-index={chapter + 1}>
                      <img
                        src={parsed.sections[chapter + 1].imageUrl}
                        alt={parsed.sections[chapter + 1].title}
                        style={{ filter: `brightness(${settings.brightness / 100})` }}
                        draggable={false}
                      />
                    </div>
                  )}
                </div>
              ) : (
                section?.imageUrl && (
                  <div className="zoom-wrap" style={zoomStyle}>
                    <div className="pdf-page-wrap" data-index={chapter}>
                      <img
                        src={section.imageUrl}
                        alt={section.title}
                        style={{ filter: `brightness(${settings.brightness / 100})` }}
                        draggable={false}
                      />
                    </div>
                  </div>
                )
              )}
              <p className="r-muted comic-caption">
                {isDouble
                  ? `${chapter + 1}–${Math.min(sectionCount, chapter + 2)} / ${sectionCount} — tap sides to turn`
                  : `${chapter + 1} / ${sectionCount} — tap sides to turn · pinch to zoom · drag page to highlight`}
              </p>
            </div>
          ) : (
            <div
              className={`reader-page anim-${settings.pageAnim ?? "slide"}${isDouble ? " two-col" : ""}${settings.view === "fit" ? " fit-screen" : ""}${settings.texture !== "none" ? ` tex-${settings.texture}` : ""}`}
              key={chapter}
              ref={readerPageRef}
              onPointerDown={onTextGestureDown}
              onPointerMove={onTextGestureMove}
              onPointerUp={onTextGestureEnd}
              onPointerCancel={onTextGestureEnd}
              style={{
                touchAction: "pan-y",
                maxWidth:
                  settings.view === "fit"
                    ? "100%"
                    : isDouble
                      ? "min(1180px, 97vw)"
                      : settings.pageWidth,
                padding: `${settings.margin + 26}px ${settings.margin}px ${settings.margin + 40}px`,
                background: theme.page,
                color: theme.pageText,
                fontFamily: settings.fontFamily,
                fontSize: settings.fontSize,
                lineHeight: settings.lineHeight,
                ["--para-spacing"]: settings.paraSpacing ?? 1,
                fontWeight: settings.boldText
                  ? Math.min(800, (settings.fontWeight ?? 400) + 250)
                  : (settings.fontWeight ?? 400),
                letterSpacing: `${settings.letterSpacing}px`,
                textAlign: settings.justify ? "justify" : "left",
                hyphens: settings.hyphenate ? "auto" : "manual",
                filter: `brightness(${settings.brightness / 100})`,
              } as CSSProperties}
            >
              <div
                ref={articleRef}
                className="reader-article"
                onMouseUp={captureSelection}
                onTouchEnd={captureSelection}
                onClick={handleArticleClick}
              />
            </div>
          )}
        </div>
        )}

        <button type="button" className="turn-zone left" style={pdfContinuous || settings.tapLeft === "none" ? { display: "none" } : undefined} onClick={() => tapSide("left")} aria-label="Previous page">
          <span><ChevronLeft size={22} /></span>
        </button>
        <button type="button" className="turn-zone right" style={pdfContinuous || settings.tapRight === "none" ? { display: "none" } : undefined} onClick={() => tapSide("right")} aria-label="Next page">
          <span><ChevronRight size={22} /></span>
        </button>

        {settings.rulerOn && (
          <div className="ruler" style={{ top: `${settings.rulerY}%` }}>
            <button
              type="button"
              className="ruler-handle"
              onPointerDown={handleRulerDown}
              aria-label="Drag reading ruler"
              title="Drag to move the ruler"
            >
              <Ruler size={14} />
            </button>
          </div>
        )}

        {settings.warmth > 0 && (
          <div className="warmth-overlay" style={{ opacity: (settings.warmth / 95) * 0.8 }} aria-hidden="true" />
        )}
      </div>

      {/* Slim progress edge — drag (or tap) anywhere along the bottom to jump */}
      <div
        className="r-scrub"
        role="slider"
        tabIndex={0}
        aria-label="Reading progress. Use arrow keys, or drag to jump."
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        title="Drag to jump through the book"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const rect = e.currentTarget.getBoundingClientRect();
          const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          setScrub(Math.round(frac * 1000));
          pokeChrome();
        }}
        onPointerMove={(e) => {
          if (e.buttons !== 1) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          setScrub(Math.round(frac * 1000));
        }}
        onPointerUp={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          const value = Math.round(frac * 1000);
          setScrub(null);
          if (lastCommitRef.current !== value) {
            lastCommitRef.current = value;
            jumpToProgress(value);
          }
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const delta = e.key === "ArrowRight" ? 10 : -10;
          const value = Math.min(1000, Math.max(0, Math.round(progressNow * 1000) + delta));
          if (lastCommitRef.current !== value) {
            lastCommitRef.current = value;
            jumpToProgress(value);
          }
        }}
      >
        <span
          className="r-scrub-fill"
          style={{ width: `${scrub !== null ? scrub / 10 : pct}%` }}
        />
      </div>

      {/* Selection toolbar */}
      {selBar && (
        <div className="sel-toolbar" style={{ left: selBar.x, top: selBar.y }} role="toolbar" aria-label="Selection actions">
          {!noteMode ? (
            <>
              <span className="sel-label">
                <Highlighter size={14} />
              </span>
              {HIGHLIGHT_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className="sel-color"
                  style={{ background: color }}
                  onClick={() => addHighlight(color)}
                  aria-label="Highlight selection"
                />
              ))}
              <span className="sel-sep" />
              <button type="button" className="sel-action" onClick={() => setNoteMode(true)}>
                <StickyNote size={15} /> Note
              </button>
              <button
                type="button"
                className="sel-action"
                onClick={() => void navigator.clipboard?.writeText(selBar.text).catch(() => undefined)}
              >
                <Copy size={15} /> Copy
              </button>
              <button
                type="button"
                className="sel-action"
                onClick={() => {
                  if (selBar) void lookupWord(selBar.text, { x: selBar.x, y: selBar.y });
                }}
              >
                <BookOpen size={15} /> Define
              </button>
              <button
                type="button"
                className="sel-action"
                onClick={() => {
                  const text = selBar.text;
                  setSelBar(null);
                  window.getSelection()?.removeAllRanges();
                  speakTextNow(text);
                }}
              >
                <Play size={15} /> Read
              </button>
              <button type="button" className="sel-action icon-only" onClick={() => setSelBar(null)} aria-label="Dismiss">
                <X size={15} />
              </button>
            </>
          ) : (
            <form
              className="sel-note-form"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                addHighlight(HIGHLIGHT_COLORS[0], "note", noteDraft.trim() || undefined);
              }}
            >
              <input
                autoFocus
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder="Note for this passage…"
                aria-label="Note for this passage"
              />
              <button type="submit" className="sel-action strong">
                <Check size={15} /> Save
              </button>
              <button type="button" className="sel-action" onClick={() => setNoteMode(false)}>
                Back
              </button>
            </form>
          )}
        </div>
      )}

      {/* Dictionary popover */}
      {dict && (
        <div
          className="dict-pop"
          role="dialog"
          aria-label={`Dictionary definition of ${dict.word}`}
          style={{
            left: Math.min(Math.max(12, dict.anchor.x - 160), Math.max(12, window.innerWidth - 352)),
            top: Math.min(dict.anchor.y + 64, Math.max(70, window.innerHeight - 340)),
          }}
        >
          <div className="dict-head">
            <strong>{dict.word}</strong>
            {dict.status === "done" && dict.phonetic && (
              <span className="r-muted small">{dict.phonetic}</span>
            )}
            <button type="button" className="r-icon-btn small" onClick={() => setDict(null)} aria-label="Close dictionary">
              <X size={14} />
            </button>
          </div>
          {dict.status === "loading" && <p className="r-muted small">Looking up…</p>}
          {dict.status === "error" && (
            <p className="r-muted small">No definition found — check the spelling or your connection.</p>
          )}
          {dict.status === "done" &&
            (dict.meanings ?? []).map((m, i) => (
              <div key={i} className="dict-meaning">
                <em>{m.pos}</em>
                {m.defs.map((d, j) => (
                  <p key={j}>{d}</p>
                ))}
              </div>
            ))}
          <p className="r-muted dict-src">via dictionaryapi.dev</p>
        </div>
      )}

      {/* Annotation popover */}
      {pagePop && (
        <div
          className="ann-pop page-ann-pop"
          style={{ left: pagePop.x, top: pagePop.y }}
          role="dialog"
          aria-label="Page annotation"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ann-pop-head">
            <span
              className="ann-pop-dot"
              style={{ background: pagePop.mode === "view" ? pagePop.ann.color : popColor }}
            />
            <strong>
              {pagePop.mode === "new" ? `Highlight · page ${pagePop.index + 1}` : "Page highlight"}
            </strong>
            <button
              type="button"
              className="r-icon-btn small"
              onClick={closePagePop}
              aria-label="Close annotation"
            >
              <X size={15} />
            </button>
          </div>
          {pagePop.mode === "new" ? (
            <>
              {pagePop.text && <p className="ann-pop-text page-pop-text">{pagePop.text}</p>}
              <div className="ann-pop-colors">
                {HIGHLIGHT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={`sel-color${popColor === color ? " chosen" : ""}`}
                    style={{ background: color }}
                    onClick={() => setPopColor(color)}
                    aria-label="Highlight colour"
                  />
                ))}
              </div>
              <textarea
                value={popNote}
                onChange={(e) => setPopNote(e.target.value)}
                placeholder="Add a note (optional)…"
                rows={2}
                autoFocus
                aria-label="Annotation note"
              />
              <div className="ann-pop-actions">
                <button type="button" className="sel-action" onClick={closePagePop}>
                  Cancel
                </button>
                <button type="button" className="sel-action strong" onClick={savePagePopNew}>
                  <Check size={15} /> Save highlight
                </button>
              </div>
            </>
          ) : popEditing ? (
            <>
              <textarea
                value={popNote}
                onChange={(e) => setPopNote(e.target.value)}
                placeholder="Add a note…"
                rows={2}
                autoFocus
                aria-label="Annotation note"
              />
              <div className="ann-pop-actions">
                <button
                  type="button"
                  className="sel-action"
                  onClick={() => {
                    setPopNote(pagePop.ann.note ?? "");
                    setPopEditing(false);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="sel-action strong"
                  onClick={() => {
                    const ann = pagePop.ann;
                    const note = popNote.trim();
                    onUpdateAnnotation(ann.id, { note: note || undefined });
                    setPagePop({ ...pagePop, ann: { ...ann, note: note || undefined } });
                    setPopEditing(false);
                  }}
                >
                  <Check size={15} /> Save note
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="ann-pop-text">{pagePop.ann.note ?? "No note yet."}</p>
              <div className="ann-pop-colors">
                {HIGHLIGHT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={`sel-color${pagePop.ann.color === color ? " chosen" : ""}`}
                    style={{ background: color }}
                    onClick={() => {
                      const ann = pagePop.ann;
                      onUpdateAnnotation(ann.id, { color });
                      setPagePop({ ...pagePop, ann: { ...ann, color } });
                    }}
                    aria-label="Change highlight colour"
                  />
                ))}
              </div>
              <div className="ann-pop-actions">
                <button type="button" className="sel-action" onClick={() => setPopEditing(true)}>
                  <StickyNote size={15} /> {pagePop.ann.note ? "Edit note" : "Add note"}
                </button>
                <button
                  type="button"
                  className="sel-action danger"
                  onClick={() => {
                    onDeleteAnnotation(pagePop.ann.id);
                    setPagePop(null);
                  }}
                >
                  <Trash2 size={15} /> Delete
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {activeAnn && (
        <div className="ann-pop" role="dialog" aria-label="Annotation">
          <div className="ann-pop-head">
            <span className="ann-pop-dot" style={{ background: activeAnn.color }} />
            <strong>{activeAnn.kind === "note" ? "Note" : activeAnn.kind === "bookmark" ? "Bookmark" : "Highlight"}</strong>
            <span className="r-muted small">{activeAnn.sectionTitle}</span>
            <button type="button" className="r-icon-btn small" onClick={() => setActiveAnnId(null)} aria-label="Close annotation">
              <X size={15} />
            </button>
          </div>
          <p className="ann-pop-text">“{activeAnn.text}”</p>
          <textarea
            value={annNoteDraft}
            onChange={(e) => setAnnNoteDraft(e.target.value)}
            placeholder="Add a note…"
            rows={2}
            aria-label="Annotation note"
          />
          {activeAnn.kind === "highlight" && (
            <div className="ann-pop-colors">
              {HIGHLIGHT_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={`sel-color${activeAnn.color === color ? " chosen" : ""}`}
                  style={{ background: color }}
                  onClick={() => onUpdateAnnotation(activeAnn.id, { color })}
                  aria-label="Change highlight colour"
                />
              ))}
            </div>
          )}
          <div className="ann-pop-actions">
            <button
              type="button"
              className="sel-action strong"
              onClick={() => {
                onUpdateAnnotation(activeAnn.id, { note: annNoteDraft.trim() || undefined });
                setActiveAnnId(null);
              }}
            >
              <Check size={15} /> Save note
            </button>
            {activeAnn.kind === "highlight" && (
              <button
                type="button"
                className="sel-action"
                onClick={() => {
                  onUpdateAnnotation(activeAnn.id, {
                    kind: "note",
                    note: annNoteDraft.trim() || activeAnn.note,
                  });
                  setActiveAnnId(null);
                }}
              >
                <StickyNote size={15} /> Turn into note
              </button>
            )}
            <button
              type="button"
              className="sel-action danger"
              onClick={() => {
                onDeleteAnnotation(activeAnn.id);
                setActiveAnnId(null);
              }}
            >
              <Trash2 size={15} /> Delete
            </button>
          </div>
        </div>
      )}

      {/* Contents drawer */}
      <div className={`drawer left${showToc ? " open" : ""}`} aria-hidden={!showToc}>
        <div className="drawer-head">
          <div>
            <h3>Contents</h3>
            <span className="r-muted small">{parsed.toc.length > 0 ? parsed.toc.length : sectionCount} sections</span>
          </div>
          <button type="button" className="r-icon-btn" onClick={() => setShowToc(false)} aria-label="Close contents">
            <X size={17} />
          </button>
        </div>
        <div className="drawer-body">
          {chapterBookmarks.length > 0 && (
            <>
              <h4 className="drawer-sub">Bookmarks</h4>
              {chapterBookmarks.map((bm) => (
                <div key={bm.id} className="toc-row">
                  <button
                    type="button"
                    className="toc-item bookmark"
                    onClick={() => {
                      gotoChapter(bm.sectionIndex, 0, { charOffset: bm.start });
                      setShowToc(false);
                    }}
                  >
                    <Bookmark size={13} className="toc-bm-icon" />
                    <span className="toc-bm-text">
                      <strong>
                        {bm.pageLabel && !bm.sectionTitle.startsWith(bm.pageLabel)
                          ? `${bm.pageLabel} · ${bm.sectionTitle}`
                          : bm.sectionTitle || bm.pageLabel || "Bookmark"}
                      </strong>
                      <span className="r-muted small">{bm.text.slice(0, 52)}{bm.text.length > 52 ? "…" : ""}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="r-icon-btn small danger-hover"
                    onClick={() => onDeleteAnnotation(bm.id)}
                    aria-label="Delete bookmark"
                    title="Remove bookmark"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </>
          )}
          {tocItems.map(
            (item) => (
              <button
                key={item.id}
                type="button"
                className={`toc-item${item.sectionIndex === chapter ? " current" : ""}`}
                style={{ paddingLeft: 14 + item.depth * 16 }}
                onClick={() => {
                  gotoChapter(item.sectionIndex, 0);
                  setShowToc(false);
                  const anchorId = item.anchorId;
                  if (anchorId) {
                    window.setTimeout(() => {
                      document.getElementById(anchorId)?.scrollIntoView({ behavior: "smooth", block: "start" });
                    }, 160);
                  }
                }}
              >
                <span className="toc-label">{item.label}</span>
                {bookmarkedSections.has(item.sectionIndex) && (
                  <Bookmark size={12} className="toc-bm-sign" fill="currentColor" aria-label="Bookmarked section" />
                )}
                {totalChars > 0 && !isImages && (
                  <span className="toc-pct">{tocPercents[item.sectionIndex] ?? 0}%</span>
                )}
              </button>
            ),
          )}

        </div>
      </div>
      {showToc && <button type="button" className="drawer-backdrop" onClick={() => setShowToc(false)} aria-label="Close contents" />}

      {/* Reading settings panel — every control, section by section, one scroll */}
      <div className={`drawer right${showSettings ? " open" : ""}`} aria-hidden={!showSettings}>
        <div className="drawer-head">
          <div>
            <h3>Reading settings</h3>
            <span className="r-muted small">{theme.label} · remembered for this book</span>
          </div>
          <button type="button" className="r-icon-btn" onClick={() => setShowSettings(false)} aria-label="Close reading settings">
            <X size={17} />
          </button>
        </div>
        <div className="drawer-body settings-body">
          <section className="panel-section">
            <h4>Appearance</h4>
            <div className="theme-grid">
              {THEMES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`theme-choice${t.id === settings.themeId ? " active" : ""}`}
                  onClick={() => updateSettings({ themeId: t.id, warmth: t.warmthDefault })}
                >
                  <span className="theme-swatch" style={{ background: t.page, borderColor: t.border }}>
                    <span style={{ background: t.pageText }} />
                  </span>
                  {t.label}
                </button>
              ))}
            </div>
            <label className="set-row">
              <span>Warmth / blue-light balance · <strong>{settings.warmth}%</strong></span>
              <input type="range" min={0} max={95} value={settings.warmth} onChange={(e) => updateSettings({ warmth: Number(e.target.value) })} />
              <small className="r-muted">0% neutral daylight → 95% deep amber for late nights. Shortcut: T cycles themes.</small>
            </label>
            <label className="set-row">
              <span>Brightness · <strong>{settings.brightness}%</strong></span>
              <input type="range" min={50} max={120} value={settings.brightness} onChange={(e) => updateSettings({ brightness: Number(e.target.value) })} />
            </label>
            <div className="set-row inline">
              <span>Auto warmth by clock</span>
              <input type="checkbox" checked={settings.autoWarmth} onChange={(e) => updateSettings({ autoWarmth: e.target.checked })} />
            </div>
            <p className="r-muted small set-sub">Evenings (19:00–06:00) warm to 75%, daytime relaxes to 30%.</p>
            <label className="set-row">
              <span>Page texture</span>
              <select
                value={settings.texture}
                onChange={(e) => updateSettings({ texture: e.target.value as ReaderSettings["texture"] })}
              >
                <option value="none">None — clean</option>
                <option value="paper">Paper grain</option>
                <option value="linen">Linen</option>
                <option value="dots">Soft dots</option>
              </select>
            </label>
          </section>

          {!pageLike && (
            <section className="panel-section">
              <h4>Text</h4>
              <label className="set-row">
                <span>Font</span>
                <select value={settings.fontFamily} onChange={(e) => updateSettings({ fontFamily: e.target.value })}>
                  {FONT_OPTIONS.map((f) => (
                    <option key={f.value} value={f.value}>{f.label}</option>
                  ))}
                  {customFonts.map((f) => (
                    <option key={f.id} value={`'${f.family}'`}>
                      {f.label} (custom)
                    </option>
                  ))}
                </select>
              </label>
              <div className="set-row custom-font-row">
                <input
                  ref={fontInputRef}
                  type="file"
                  accept=".woff,.woff2,.ttf,.otf"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void addCustomFont(file);
                  }}
                />
                <button type="button" className="sel-action" onClick={() => fontInputRef.current?.click()}>
                  Add font file…
                </button>
                {customFonts.map((f) => (
                  <span key={f.id} className="custom-font-item">
                    <span style={{ fontFamily: `'${f.family}'` }}>{f.label}</span>
                    <button
                      type="button"
                      className="r-icon-btn small"
                      onClick={() => void removeCustomFont(f)}
                      aria-label={`Remove font ${f.label}`}
                      title="Remove font"
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
              </div>
              <label className="set-row">
                <span>Font size · <strong>{settings.fontSize}px</strong></span>
                <input type="range" min={13} max={30} value={settings.fontSize} onChange={(e) => updateSettings({ fontSize: Number(e.target.value) })} />
              </label>
              <label className="set-row">
                <span>Line height · <strong>{settings.lineHeight.toFixed(2)}</strong></span>
                <input type="range" min={1.3} max={2.3} step={0.05} value={settings.lineHeight} onChange={(e) => updateSettings({ lineHeight: Number(e.target.value) })} />
                <span>Paragraph spacing · <strong>{(settings.paraSpacing ?? 1).toFixed(1)}×</strong></span>
                <input type="range" min={0.5} max={2.5} step={0.1} value={settings.paraSpacing ?? 1} onChange={(e) => updateSettings({ paraSpacing: Number(e.target.value) })} aria-label="Paragraph spacing" />
                <span>Text weight · <strong>{settings.fontWeight ?? 400}</strong></span>
                <input type="range" min={300} max={800} step={50} value={settings.fontWeight ?? 400} onChange={(e) => updateSettings({ fontWeight: Number(e.target.value) })} aria-label="Text weight" />
              </label>
              <label className="set-row">
                <span>Column width · <strong>{settings.pageWidth}px</strong></span>
                <input type="range" min={480} max={960} step={10} value={settings.pageWidth} onChange={(e) => updateSettings({ pageWidth: Number(e.target.value) })} />
              </label>
              <label className="set-row">
                <span>Page margins · <strong>{settings.margin}px</strong></span>
                <input type="range" min={12} max={72} value={settings.margin} onChange={(e) => updateSettings({ margin: Number(e.target.value) })} />
              </label>
              <label className="set-row">
                <span>Letter spacing · <strong>{settings.letterSpacing.toFixed(1)}px</strong></span>
                <input type="range" min={0} max={3} step={0.1} value={settings.letterSpacing} onChange={(e) => updateSettings({ letterSpacing: Number(e.target.value) })} />
              </label>
              <label className="set-row inline">
                <span>Bold text</span>
                <input type="checkbox" checked={settings.boldText} onChange={(e) => updateSettings({ boldText: e.target.checked })} />
              </label>
              <label className="set-row inline">
                <span>Justify text</span>
                <input type="checkbox" checked={settings.justify} onChange={(e) => updateSettings({ justify: e.target.checked })} />
              </label>
              <label className="set-row inline">
                <span>Hyphenate words</span>
                <input type="checkbox" checked={settings.hyphenate} onChange={(e) => updateSettings({ hyphenate: e.target.checked })} />
              </label>
            </section>
          )}

          <section className="panel-section">
            <h4>Page & view</h4>
            <label className="set-row">
              <span>Page animation</span>
              <select value={settings.pageAnim ?? "slide"} onChange={(e) => updateSettings({ pageAnim: e.target.value as ReaderSettings["pageAnim"] })} aria-label="Page animation">
                <option value="slide">Slide</option>
                <option value="fade">Fade</option>
                <option value="none">None</option>
              </select>
            </label>
            <label className="set-row">
              <span>Tap left edge</span>
              <select value={settings.tapLeft ?? "prev"} onChange={(e) => updateSettings({ tapLeft: e.target.value as ReaderSettings["tapLeft"] })} aria-label="Left tap action">
                <option value="prev">Previous page</option>
                <option value="next">Next page</option>
                <option value="chrome">Toggle menus</option>
                <option value="none">Do nothing</option>
              </select>
            </label>
            <label className="set-row">
              <span>Tap right edge</span>
              <select value={settings.tapRight ?? "next"} onChange={(e) => updateSettings({ tapRight: e.target.value as ReaderSettings["tapRight"] })} aria-label="Right tap action">
                <option value="prev">Previous page</option>
                <option value="next">Next page</option>
                <option value="chrome">Toggle menus</option>
                <option value="none">Do nothing</option>
              </select>
            </label>
            <label className="set-row">
              <span>Screen orientation</span>
              <select value={settings.orientation ?? "auto"} onChange={(e) => updateSettings({ orientation: e.target.value as ReaderSettings["orientation"] })} aria-label="Screen orientation">
                <option value="auto">Auto</option>
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
              <small className="r-muted">Locks while reading (needs fullscreen on some devices).</small>
            </label>
            <div className="set-row">
              <span>Layout</span>
              <div className="segmented wide" role="group" aria-label="Page layout">
                {(
                  [
                    ["single", "Single"],
                    ["double", "Double page"],
                    ["fit", "Fit screen"],
                  ] as Array<[ReaderSettings["view"], string]>
                ).map(([view, label]) => (
                  <button
                    key={view}
                    type="button"
                    className={settings.view === view ? "active" : ""}
                    aria-pressed={settings.view === view}
                    onClick={() => updateSettings({ view })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <small className="r-muted">
                {isImages || pdfOriginal
                  ? "Double page shows two pages side by side, like an open book."
                  : settings.view === "double"
                    ? "Two text columns, like a printed spread."
                    : settings.view === "fit"
                      ? "The text column stretches to fill your screen."
                      : "One comfortable column, as usual."}
              </small>
            </div>
            {!pageLike && (
              <div className="set-row inline">
                <span>Page movement</span>
                <div className="segmented">
                  {(["scroll", "page"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={settings.mode === mode ? "active" : ""}
                      onClick={() => updateSettings({ mode })}
                    >
                      {mode === "scroll" ? "Scroll" : "Page turn"}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {isPdfBook && (
              <div className="set-row">
                <span>PDF quality</span>
                <div className="segmented wide" role="group" aria-label="PDF rendering quality">
                  <button
                    type="button"
                    className={settings.pdfRender === "original" ? "active" : ""}
                    aria-pressed={settings.pdfRender === "original"}
                    disabled={!book.blob}
                    onClick={() => updateSettings({ pdfRender: "original" })}
                  >
                    Original pages
                  </button>
                  <button
                    type="button"
                    className={settings.pdfRender === "text" ? "active" : ""}
                    aria-pressed={settings.pdfRender === "text"}
                    onClick={() => updateSettings({ pdfRender: "text" })}
                  >
                    Reflow text
                  </button>
                </div>
                <small className="r-muted">
                  {book.blob
                    ? "Original renders every page exactly as published — layout, images, sharpness untouched. Reflow switches to extracted text (used for search, highlights and read-aloud)."
                    : "The original file isn't stored for this book, so only reflow text is available."}
                </small>
              </div>
            )}
            {isPdfBook && settings.pdfRender === "original" && (
              <label className="set-row inline">
                <span>Continuous scrolling</span>
                <input
                  type="checkbox"
                  checked={!!settings.pdfScroll}
                  onChange={(e) => updateSettings({ pdfScroll: e.target.checked })}
                />
                <small className="r-muted">
                  Scroll through pages vertically — pages render as they approach, and your place is saved as you go.
                  Zoom widens the column instead of transforming.
                </small>
              </label>
            )}
          </section>

          <section className="panel-section">
            <h4>Tools</h4>
            <label className="set-row inline">
              <span>Volume buttons turn pages</span>
              <input type="checkbox" checked={settings.volumeKeys ?? true} onChange={(e) => updateSettings({ volumeKeys: e.target.checked })} />
            </label>
            <label className="set-row inline">
              <span>Fullscreen when book opens</span>
              <input type="checkbox" checked={settings.openFullscreen ?? false} onChange={(e) => updateSettings({ openFullscreen: e.target.checked })} />
            </label>
            <>
                <label className="set-row inline">
                  <span>Reading ruler</span>
                  <input type="checkbox" checked={settings.rulerOn} onChange={(e) => updateSettings({ rulerOn: e.target.checked })} />
                </label>
                {settings.rulerOn && (
                  <label className="set-row">
                    <span>Ruler height · <strong>{Math.round(settings.rulerY)}%</strong></span>
                    <input type="range" min={8} max={92} value={settings.rulerY} onChange={(e) => updateSettings({ rulerY: Number(e.target.value) })} />
                    <small className="r-muted">Tip: drag the ruler handle on the page itself.</small>
                  </label>
                )}
                <label className="set-row">
                  <span>Auto-scroll speed · <strong>{settings.autoSpeed}px/s</strong></span>
                  <input type="range" min={8} max={160} value={settings.autoSpeed} onChange={(e) => updateSettings({ autoSpeed: Number(e.target.value) })} />
                </label>
                <div className="set-row inline">
                  <span>Hands-free scrolling</span>
                  <button
                    type="button"
                    className={`sel-action${autoPlaying ? " strong" : ""}`}
                    onClick={() => setAutoPlaying((v) => !v)}
                  >
                    <ChevronsDown size={15} /> {autoPlaying ? "Stop auto-scroll" : "Start auto-scroll"}
                  </button>
                </div>
              </>
            <div className="set-row inline">
              <span>Fullscreen</span>
              <button type="button" className="sel-action" onClick={toggleFullscreen}>
                {isFullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
                {isFullscreen ? " Exit" : " Enter"}
              </button>
            </div>
            <label className="set-row inline">
              <span>Keep screen awake</span>
              <input type="checkbox" checked={settings.wakeLock} onChange={(e) => updateSettings({ wakeLock: e.target.checked })} />
            </label>
            <div className="set-row inline">
              <span>Keyboard shortcuts</span>
              <button type="button" className="sel-action" onClick={() => setShowShortcuts(true)}>
                View <kbd>?</kbd>
              </button>
            </div>
          </section>

          <section className="panel-section">
            <h4>Read aloud</h4>
            <label className="set-row">
              <span>Voice</span>
              <select value={voiceURI} onChange={(e) => setVoiceURI(e.target.value)}>
                <option value="">System default</option>
                {voices.map((v) => (
                  <option key={v.voiceURI} value={v.voiceURI}>
                    {v.name} ({v.lang})
                  </option>
                ))}
              </select>
            </label>
            <label className="set-row">
              <span>Speed · <strong>{settings.ttsRate.toFixed(2)}×</strong></span>
              <input type="range" min={0.5} max={2} step={0.1} value={settings.ttsRate} onChange={(e) => updateSettings({ ttsRate: Number(e.target.value) })} />
            </label>
            <label className="set-row">
              <span>Sleep timer · <strong>{sleepMins === 0 ? "off" : `${sleepMins} min`}</strong></span>
              <select value={sleepMins} onChange={(e) => setSleepMins(Number(e.target.value))}>
                <option value={0}>Off</option>
                <option value={10}>10 minutes</option>
                <option value={20}>20 minutes</option>
                <option value={30}>30 minutes</option>
                <option value={45}>45 minutes</option>
              </select>
              <small className="r-muted">Stops read-aloud and auto-scroll when the timer ends. Falling asleep? 🌙</small>
            </label>
            <div className="voice-controls">
              <button type="button" className="sel-action strong" onClick={toggleTts}>
                {ttsState === "playing" ? <Pause size={15} /> : <Play size={15} />}
                {ttsState === "playing" ? "Pause" : ttsState === "paused" ? "Resume" : "Read from here"}
              </button>
              {ttsState !== "idle" && (
                <button type="button" className="sel-action" onClick={stopTts}>
                  <Square size={14} /> Stop
                </button>
              )}
            </div>
            {speakingLine && ttsState !== "idle" && <p className="r-muted small voice-now">“{speakingLine}”</p>}
            <p className="r-muted small">
              Uses your operating system's voices. “Read from here” continues into the next
              chapter automatically.
            </p>
          </section>

          <p className="r-muted set-note">
            Position, display profile and settings are saved for <strong>this book</strong> and your
            last-used profile becomes the default for new books — everything stays in sync locally,
            and optionally via WebDAV sync in Settings.
          </p>
        </div>
      </div>
      {showSettings && <button type="button" className="drawer-backdrop" onClick={() => setShowSettings(false)} aria-label="Close display settings" />}

      {showShortcuts && (
        <>
          <button type="button" className="r-shortcuts-backdrop" onClick={() => setShowShortcuts(false)} aria-label="Close shortcuts guide" />
          <div className="r-shortcuts" role="dialog" aria-label="Keyboard shortcuts">
            <div className="r-shortcuts-head">
              <h3>Keyboard shortcuts</h3>
              <button type="button" className="r-icon-btn small" onClick={() => setShowShortcuts(false)} aria-label="Close shortcuts guide">
                <X size={16} />
              </button>
            </div>
            <div className="sc-list">
              {(
                [
                  ["← → · Space · PgDn/PgUp", "Turn page (page-turn mode: page by page)"],
                  ["↑ ↓", "Scroll a little"],
                  ["C", "Contents"],
                  ["B", "Bookmark this page"],
                  ["S or /", "Search in book"],
                  ["A", "Reading settings"],
                  ["T", "Next theme"],
                  ["+ / −", "Text size up / down"],
                  ["F", "Fullscreen"],
                  ["Esc", "Close panel, or back to library"],
                  ["?", "This guide"],
                ] as Array<[string, string]>
              ).map(([keys, action]) => (
                <div key={keys} className="sc-row">
                  <kbd>{keys}</kbd>
                  <span>{action}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
