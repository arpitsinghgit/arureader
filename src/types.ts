export type BookKind = "reflow" | "images" | "unsupported";
export type EffectiveStatus = "Reading" | "Unread" | "Finished";

export interface Section {
  id: string;
  title: string;
  html?: string;
  text?: string;
  imageUrl?: string;
  /** EPUB source path (for internal link routing). */
  href?: string;
}

export interface TocItem {
  id: string;
  label: string;
  sectionIndex: number;
  depth: number;
  anchorId?: string;
}

export interface ParsedBook {
  sections: Section[];
  toc: TocItem[];
  kind: Exclude<BookKind, "unsupported">;
  title?: string;
  author?: string;
  coverBlob?: Blob | null;
  pageCount?: number;
}

export interface ReadingState {
  sectionIndex: number;
  /** 0..1 fraction scrolled through the current section */
  fraction: number;
  /** character offset inside the current section (robust across reflow) */
  charOffset: number;
  /** 0..1 whole-book progress */
  progress: number;
  updatedAt: number;
  sessionChars?: number; // transient: chars read since this session began
  sessionPages?: number; // transient: pages turned since this session began
}

export interface ReaderSettings {
  themeId: string;
  warmth: number; // blue-light balance 0..95
  brightness: number; // 50..120 (%)
  fontFamily: string;
  fontSize: number; // px
  lineHeight: number;
  paraSpacing: number; // paragraph gap multiplier (0.5–2.5)
  pageWidth: number; // px max column width
  margin: number; // px horizontal page padding
  mode: "scroll" | "page";
  view: "single" | "double" | "fit"; // page layout: one page, two-page spread, fit-to-screen
  pdfRender: "original" | "text"; // PDF: true rendered pages vs extracted text
  pdfScroll?: boolean; // continuous vertical scrolling for original-render PDFs
  rulerOn: boolean;
  rulerY: number; // 5..95 (% of viewport height)
  ttsRate: number; // 0.5..2
  autoSpeed: number; // px per second
  boldText: boolean;
  letterSpacing: number; // px 0..3
  justify: boolean;
  hyphenate: boolean;
  autoWarmth: boolean; // warmth follows the clock (evening = warmer)
  wakeLock: boolean; // keep the screen awake while reading
  texture: "none" | "paper" | "linen" | "dots";
  fontWeight: number; // 300..800 base text weight
  pageAnim: "slide" | "fade" | "none";
  tapLeft: "prev" | "next" | "chrome" | "none";
  tapRight: "prev" | "next" | "chrome" | "none";
  volumeKeys: boolean; // volume buttons turn pages (Android/WebView)
  orientation: "auto" | "portrait" | "landscape";
  openFullscreen: boolean; // enter fullscreen when a book opens
}

export interface BookRecord {
  id: string;
  title: string;
  author: string;
  format: string;
  size: number;
  addedAt: number;
  lastOpenedAt: number;
  kind: BookKind;
  needsConversion?: boolean;
  favorite?: boolean;
  rating?: number; // 1..5 stars, user rating
  shelf?: string; // user shelf / folder name
  deletedAt?: number; // trash timestamp (soft delete); unset = in library
  hash?: string; // SHA-256 of file bytes — true duplicate detection
  coverBlob?: Blob | null;
  gradient: string;
  tags: string[];
  series?: string;
  pageCount?: number;
  manualStatus?: "Unread" | "Finished";
  state?: ReadingState;
  settings?: ReaderSettings;
  /** original filename (drives format detection on open) */
  fileName?: string;
  /** original file (browser build) */
  blob?: Blob;
  /** built-in demo books carry their sections directly */
  demoSections?: Section[];
  demoToc?: TocItem[];
}

export type AnnotationKind = "highlight" | "note" | "bookmark";

export interface Annotation {
  id: string;
  bookId: string;
  kind: AnnotationKind;
  sectionIndex: number;
  sectionTitle: string;
  start: number; // char offsets within section text
  end: number;
  text: string;
  color: string;
  note?: string;
  pageRect?: { x: number; y: number; w: number; h: number }; // fraction-of-page rect (PDF/image pages)
  wordRects?: { x: number; y: number; w: number; h: number }[]; // per-word rects from PDF text selection
  /** true when pageRect/wordRects are fractions of the FULL page, not the margin-cropped canvas */
  pageFull?: boolean;
  /** display label for page bookmarks, e.g. "Page 45" */
  pageLabel?: string;
  createdAt: number;
}

export interface Session {
  id: string;
  bookId: string;
  start: number;
  end: number;
  seconds: number;
  chars?: number; // characters read during this session (reading-pace learning)
  pages?: number; // pages/chapters turned during this session
}

export interface BookMetadata {
  title?: string;
  author?: string;
  coverBlob?: Blob | null;
  pageCount?: number;
  series?: string;
  kind?: BookKind;
}

export interface StoredFont {
  id: string;
  label: string;
  family: string;
  buffer: ArrayBuffer;
}
