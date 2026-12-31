import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Bookmark,
  Check,
  ChevronDown,
  Clock,
  Command,
  Copy,
  Compass,
  Download,
  Flame,
  Eye,
  EyeOff,
  ExternalLink,
  FolderOpen,
  Globe,
  Highlighter,
  LayoutGrid,
  Library,
  Link2,
  Lock,
  List,
  MoreVertical,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Star,
  StickyNote,
  Target,
  Trash2,
  Unlock,
  Upload,
  X,
} from "lucide-react";
import type {
  Annotation,
  BookRecord,
  EffectiveStatus,
  ParsedBook,
  ReaderSettings,
  ReadingState,
  Session,
} from "./types";
import {
  dbAddSession,
  dbAllAnnotations,
  dbAllBooks,
  dbAllSessions,
  dbClearAll,
  dbDeleteAnnotation,
  dbDeleteBook,
  dbPutAnnotation,
  dbPutBook,
  uid,
} from "./lib/idb";
import { dbDeleteParsed, dbGetParsed, dbPutParsed } from "./lib/idb";
import { NEEDS_CONVERSION_EXTS, formatOf, titleFromFilename } from "./lib/format";
import { fetchOpdsFeed, type OpdsFeed } from "./lib/opds";
import { DEMO_GUIDE_SECTIONS, DEMO_GUIDE_TOC, DEMO_NOVEL_SECTIONS, DEMO_NOVEL_TOC } from "./lib/demo";
import { THEMES, getTheme, loadGlobalSettings, saveGlobalSettings } from "./lib/themes";
import { buildPayload, loadSyncConfig, parsePayload, saveSyncConfig, webdavPull, webdavPush, type SyncConfig } from "./lib/sync";
import { fetchOpenLibrary } from "./lib/metadata";
import { downloadAnnotatedBook } from "./lib/annotated-export";
import { checkForUpdate, installPendingUpdate, type AvailableUpdate } from "./lib/updater";
import Reader from "./components/Reader";
import "./App.css";

type View = "library" | "annotations" | "stats" | "discover" | "settings";
type StatusFilter = "All" | EffectiveStatus | "Convert" | "Fav" | "Trash";

type DlStatus = "queued" | "downloading" | "processing" | "done" | "error";
interface DlJob {
  id: string;
  url: string;
  title: string;
  status: DlStatus;
  progress: number | null; // 0-100 while downloading, null = unknown size
  error?: string;
  bookTitle?: string;
  createdAt: number;
}

const SMART_SHELF_DEFS = [
  { id: "almost", label: "Almost finished" },
  { id: "stale", label: "Gone stale · 90d" },
  { id: "new", label: "New arrivals · 30d" },
  { id: "big", label: "Big reads" },
] as const;
type SmartShelf = (typeof SMART_SHELF_DEFS)[number]["id"] | null;
type SortKey = "recent" | "title" | "author" | "progress" | "added" | "fav" | "size" | "rated";

const GRADIENTS = [
  "linear-gradient(160deg, #14532d, #0f766e 55%, #134e4a)",
  "linear-gradient(160deg, #1e3a8a, #2563eb 55%, #0ea5e9)",
  "linear-gradient(160deg, #7c2d12, #b45309 55%, #92400e)",
  "linear-gradient(160deg, #581c87, #9333ea 55%, #db2777)",
  "linear-gradient(160deg, #164e63, #0891b2 55%, #22d3ee)",
  "linear-gradient(160deg, #78350f, #d97706 55%, #f59e0b)",
  "linear-gradient(160deg, #111827, #475569 55%, #64748b)",
  "linear-gradient(160deg, #831843, #db2777 55%, #f472b6)",
];

function gradientFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return GRADIENTS[hash % GRADIENTS.length];
}

function progressOf(book: BookRecord): number {
  return book.state?.progress ?? 0;
}

function statusOf(book: BookRecord): EffectiveStatus {
  const p = progressOf(book);
  if (book.manualStatus === "Finished" || p >= 0.985) return "Finished";
  if (p > 0.005) return "Reading";
  return "Unread";
}

function fmtDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${Math.round(totalSeconds)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

function fmtDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function demoBooks(): BookRecord[] {
  const now = Date.now();
  return [
    {
      id: "demo-novel",
      title: "The Cartographer's Daughter",
      author: "Demo Author",
      format: "DEMO",
      fileName: "cartographers-daughter.epub",
      size: 0,
      addedAt: now - 86400000 * 2,
      lastOpenedAt: now - 3600000,
      kind: "reflow",
      gradient: GRADIENTS[0],
      tags: ["demo", "fiction"],
      state: {
        sectionIndex: 1,
        fraction: 0.42,
        charOffset: 0,
        progress: 0.24,
        updatedAt: now - 3600000,
      },
      demoSections: DEMO_NOVEL_SECTIONS,
      demoToc: DEMO_NOVEL_TOC,
      pageCount: DEMO_NOVEL_SECTIONS.length,
    },
    {
      id: "demo-guide",
      title: "AruReader Field Guide",
      author: "AruReader",
      format: "DEMO",
      fileName: "field-guide.md",
      size: 0,
      addedAt: now - 86400000,
      lastOpenedAt: now - 86400000,
      kind: "reflow",
      gradient: GRADIENTS[3],
      tags: ["demo", "guide"],
      demoSections: DEMO_GUIDE_SECTIONS,
      demoToc: DEMO_GUIDE_TOC,
      pageCount: DEMO_GUIDE_SECTIONS.length,
    },
  ];
}

interface OpenReaderState {
  book: BookRecord;
  parsed: ParsedBook;
  initialSettings: ReaderSettings;
  jumpTo: { sectionIndex: number; charOffset?: number; annId?: string } | null;
}

function EditBookModal({
  book,
  onClose,
  onSave,
  timeReadSeconds = 0,
  notesCount = 0,
}: {
  book: BookRecord;
  onClose: () => void;
  onSave: (updated: BookRecord) => void;
  timeReadSeconds?: number;
  notesCount?: number;
}) {
  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author);
  const [series, setSeries] = useState(book.series ?? "");
  const [tags, setTags] = useState(book.tags.join(", "));
  const [shelf, setShelf] = useState(book.shelf ?? "");
  const [status, setStatus] = useState<"auto" | "Unread" | "Finished">(book.manualStatus ?? "auto");
  const [rating, setRating] = useState(book.rating ?? 0);
  const [coverDraft, setCoverDraft] = useState<Blob | null | undefined>(book.coverBlob);
  const [fetching, setFetching] = useState(false);
  const [fetchMsg, setFetchMsg] = useState<string | null>(null);

  const coverUrl = useMemo(
    () => (coverDraft ? URL.createObjectURL(coverDraft) : null),
    [coverDraft],
  );
  useEffect(() => {
    return () => {
      if (coverUrl) URL.revokeObjectURL(coverUrl);
    };
  }, [coverUrl]);

  async function fetchOnline(): Promise<void> {
    setFetching(true);
    setFetchMsg(null);
    try {
      const meta = await fetchOpenLibrary(title, author);
      if (!meta) {
        setFetchMsg("No match on Open Library — try a more exact title/author.");
        return;
      }
      if (meta.title) setTitle(meta.title);
      if (meta.author) setAuthor(meta.author);
      if (meta.coverBlob) setCoverDraft(meta.coverBlob);
      setFetchMsg(
        meta.coverBlob ? "Found cover and details — review, then Save." : "Found details (no cover) — review, then Save.",
      );
    } catch (err) {
      setFetchMsg(err instanceof Error ? err.message : "Lookup failed (needs internet).");
    } finally {
      setFetching(false);
    }
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    onSave({
      ...book,
      title: title.trim() || book.title,
      author: author.trim() || book.author,
      series: series.trim() || undefined,
      tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
      shelf: shelf.trim() || undefined,
      manualStatus: status === "auto" ? undefined : status,
      rating: rating > 0 ? rating : undefined,
      coverBlob: coverDraft ?? null,
    });
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Edit book">
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h3>Edit book</h3>
          <button type="button" className="mini-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="edit-top">
          <div className="edit-cover" style={{ background: book.gradient }}>
            {coverUrl ? (
              <img src={coverUrl} alt="" />
            ) : (
              <span>{book.title}</span>
            )}
          </div>
          <div className="edit-fetch">
            <p className="muted small">
              Auto-fill cover, title and author from Open Library (free, no key). You can still
              edit anything before saving.
            </p>
            <button type="button" className="ghost-btn" onClick={() => void fetchOnline()} disabled={fetching}>
              <Globe size={15} /> {fetching ? "Searching…" : "Fetch cover & details"}
            </button>
            {fetchMsg && <p className="small fetch-msg">{fetchMsg}</p>}
          </div>
        </div>

        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Author
          <input value={author} onChange={(e) => setAuthor(e.target.value)} />
        </label>
        <label>
          Series
          <input value={series} onChange={(e) => setSeries(e.target.value)} placeholder="Optional" />
        </label>
        <label>
          Tags (comma separated)
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="fiction, favorites" />
        </label>
        <label>
          Shelf / folder (optional)
          <input value={shelf} onChange={(e) => setShelf(e.target.value)} placeholder="e.g. Sci-fi corner, Work, Kids" />
        </label>
        <label>
          Reading status
          <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
            <option value="auto">Auto (from progress)</option>
            <option value="Unread">Unread</option>
            <option value="Finished">Finished</option>
          </select>
        </label>
        <div className="set-field inline modal-rating">
          <span>Your rating</span>
          <span className="rating-stars" role="radiogroup" aria-label="Your rating">
            {[1, 2, 3, 4, 5].map((n) => (
              <button
                key={n}
                type="button"
                role="radio"
                aria-checked={rating === n}
                aria-label={`${n} star${n > 1 ? "s" : ""}`}
                className={n <= rating ? "on" : ""}
                onClick={() => setRating(rating === n ? 0 : n)}
              >
                <Star size={20} fill={n <= rating ? "currentColor" : "none"} />
              </button>
            ))}
            {rating > 0 && <span className="muted small">{rating}/5</span>}
          </span>
        </div>
        <p className="muted small">
          {book.format} · {(book.size / 1024).toFixed(0)} KB · added {fmtDate(book.addedAt)}
          {book.state ? ` · last read ${fmtDate(book.state.updatedAt)}` : ""}
          {timeReadSeconds >= 60 ? ` · ${fmtDuration(timeReadSeconds)} read` : ""}
          {notesCount > 0 ? ` · ${notesCount} note${notesCount === 1 ? "" : "s"}` : ""}
          {book.needsConversion ? " · conversion needed" : ""}
        </p>
        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary-btn">
            <Check size={15} /> Save changes
          </button>
        </div>
      </form>
    </div>
  );
}

interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  run: () => void;
}

interface DiscoverSource {
  id: string;
  name: string;
  url: string;
  category: string;
  description: string;
  custom?: boolean;
}

const DISCOVER_CATEGORIES = ["Classics", "Comics & Manga", "Research & Study", "Free Deals", "Audiobooks", "General"];

const DEFAULT_SOURCES: DiscoverSource[] = [
  { id: "gutenberg", name: "Project Gutenberg", url: "https://www.gutenberg.org", category: "Classics", description: "70,000+ free eBooks in EPUB, Kindle & HTML — the gold standard for public-domain classics." },
  { id: "standard-ebooks", name: "Standard Ebooks", url: "https://standardebooks.org", category: "Classics", description: "Beautifully typeset, meticulously proofread public-domain classics, free in EPUB." },
  { id: "openlibrary", name: "Open Library", url: "https://openlibrary.org", category: "General", description: "Search millions of books — read or borrow free eBooks from the Internet Archive." },
  { id: "archiveorg", name: "Internet Archive", url: "https://archive.org", category: "General", description: "Books, texts, comics and magazines — a nonprofit digital library of everything." },
  { id: "manybooks", name: "ManyBooks", url: "https://manybooks.net", category: "General", description: "Thousands of free EPUB downloads across every genre, reader-ready." },
  { id: "wikisource", name: "Wikisource", url: "https://wikisource.org", category: "Classics", description: "A free library of source texts — literature, history and law in 70+ languages." },
  { id: "bookbub", name: "BookBub Free", url: "https://www.bookbub.com/free", category: "Free Deals", description: "Daily hand-picked free and bargain ebooks for Kindle, Kobo, Apple Books and more." },
  { id: "googlebooks", name: "Google Books", url: "https://books.google.com", category: "General", description: "Use the 'Free' filter to unlock millions of free public-domain titles." },
  { id: "doab", name: "Directory of Open Access Books", url: "https://www.doabooks.org", category: "Research & Study", description: "Peer-reviewed academic books from university presses — free to read, worldwide." },
  { id: "librivox", name: "LibriVox", url: "https://librivox.org", category: "Audiobooks", description: "Free public-domain audiobooks narrated by volunteers across the globe." },
  { id: "comicbookplus", name: "Comic Book Plus", url: "https://comicbookplus.com", category: "Comics & Manga", description: "Golden & silver age comics — free to read online and download as CBZ." },
  { id: "digitalcomicsmuseum", name: "Digital Comics Museum", url: "https://digitalcomicsmuseum.com", category: "Comics & Manga", description: "Preserved pre-1957 comics from the golden age, free CBZ downloads." },
];

export default function App() {
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [globalSettings, setGlobalSettings] = useState<ReaderSettings>(() => loadGlobalSettings());
  const [view, setView] = useState<View>("library");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("All");
  const [formatFilter, setFormatFilter] = useState("All");
  const [sort, setSort] = useState<SortKey>("recent");
  const [listView, setListView] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [busyText, setBusyText] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [editing, setEditing] = useState<BookRecord | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<BookRecord | null>(null);
  const [unsupported, setUnsupported] = useState<BookRecord | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [reader, setReader] = useState<OpenReaderState | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [cardMenuId, setCardMenuId] = useState<string | null>(null);
  const [cardMenuPos, setCardMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [smartShelf, setSmartShelf] = useState<SmartShelf>(null);
  const [dlJobs, setDlJobs] = useState<DlJob[]>(() => {
    try {
      const raw = localStorage.getItem("pe-dl-jobs-v1");
      const parsed = raw ? (JSON.parse(raw) as DlJob[]) : [];
      /* Jobs that were mid-flight at reload cannot resume (bytes weren't
         saved) — surface them as interrupted with a Retry button. */
      return parsed.map((j) =>
        j.status === "downloading" || j.status === "processing" || j.status === "queued"
          ? { ...j, status: "error" as const, error: "Interrupted by reload — tap Retry", progress: null }
          : j,
      );
    } catch {
      return [];
    }
  });
  const dlJobsRef = useRef<DlJob[]>([]);
  const dlRunningRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    dlJobsRef.current = dlJobs;
    try {
      localStorage.setItem("pe-dl-jobs-v1", JSON.stringify(dlJobs.slice(0, 30)));
    } catch {
      /* ignore */
    }
  }, [dlJobs]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteActive, setPaletteActive] = useState(0);
  const [syncCfg, setSyncCfg] = useState<SyncConfig>(() => loadSyncConfig());
  const [tagFilter, setTagFilter] = useState("All");
  const [seriesFilter, setSeriesFilter] = useState("All");
  const [authorFilter, setAuthorFilter] = useState("All");
  const [shelfFilter, setShelfFilter] = useState("All");
  const [favPinHash, setFavPinHash] = useState<string>(() => {
    try {
      return localStorage.getItem("pe-fav-pin") ?? "";
    } catch {
      return "";
    }
  });
  const [favRecoveryHash, setFavRecoveryHash] = useState<string>(() => {
    try {
      return localStorage.getItem("pe-fav-recovery") ?? "";
    } catch {
      return "";
    }
  });
  const [favUnlocked, setFavUnlocked] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const [pinMode, setPinMode] = useState<"unlock" | "setup" | "change" | "remove" | "manage" | "recover" | "recChange">("unlock");
  const [pinInput, setPinInput] = useState("");
  const [pinStep, setPinStep] = useState<"current" | "new" | "confirm" | "recovery">("new");
  const [pinDraft, setPinDraft] = useState("");
  const [showPin, setShowPin] = useState(false);
  const [pinFails, setPinFails] = useState(0);
  const [pinLockUntil, setPinLockUntil] = useState(0);
  const [pinNow, setPinNow] = useState(() => Date.now());
  const [updateInfo, setUpdateInfo] = useState<AvailableUpdate | null>(null);
  const [updatePct, setUpdatePct] = useState<number | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  useEffect(() => {
    void checkForUpdate().then((u) => {
      if (u) setUpdateInfo(u);
    });
  }, []);
  useEffect(() => {
    if (!pinOpen) return;
    const iv = window.setInterval(() => setPinNow(Date.now()), 500);
    return () => window.clearInterval(iv);
  }, [pinOpen]);
  const [pinError, setPinError] = useState("");
  const [pendingBookId, setPendingBookId] = useState<string | null>(null);
  const favUnlockedRef = useRef(false);
  useEffect(() => {
    favUnlockedRef.current = favUnlocked;
  }, [favUnlocked]);
  const [importUrl, setImportUrl] = useState("");
  const [discoverQuery, setDiscoverQuery] = useState("");
  const [discoverCategory, setDiscoverCategory] = useState("All");
  const [customSources, setCustomSources] = useState<DiscoverSource[]>(() => {
    try {
      const raw = localStorage.getItem("pe-discover-sources-v1");
      const parsed = raw ? (JSON.parse(raw) as DiscoverSource[]) : [];
      return Array.isArray(parsed)
        ? parsed.filter((x) => x && typeof x.name === "string" && typeof x.url === "string")
        : [];
    } catch {
      return [];
    }
  });
  const [srcName, setSrcName] = useState("");
  const [srcUrl, setSrcUrl] = useState("");
  const [srcCategory, setSrcCategory] = useState("General");
  const [srcDesc, setSrcDesc] = useState("");
  const [freeUrl, setFreeUrl] = useState("");
  const [freeTitle, setFreeTitle] = useState("");
  const [opdsCatalogs, setOpdsCatalogs] = useState<
    Array<{ id: string; name: string; url: string; custom?: boolean }>
  >(() => {
    try {
      const raw = localStorage.getItem("pe-opds-catalogs-v1");
      const parsed = raw ? (JSON.parse(raw) as Array<{ id: string; name: string; url: string; custom?: boolean }>) : null;
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch {
      /* fall through to defaults */
    }
    return [
      { id: "se", name: "Standard Ebooks", url: "https://standardebooks.org/feeds/opds" },
      { id: "gb", name: "Project Gutenberg", url: "https://www.gutenberg.org/ebooks.opds/" },
    ];
  });
  const [opdsFeed, setOpdsFeed] = useState<OpdsFeed | null>(null);
  const [opdsHistory, setOpdsHistory] = useState<string[]>([]);
  const [opdsBusy, setOpdsBusy] = useState(false);
  const [opdsError, setOpdsError] = useState("");
  const [opdsQuery, setOpdsQuery] = useState("");
  const [opdsNewName, setOpdsNewName] = useState("");
  const [opdsNewUrl, setOpdsNewUrl] = useState("");
  const [uiScale, setUiScale] = useState<number>(() => {
    try {
      return Number(localStorage.getItem("pe-ui-scale")) || 1;
    } catch {
      return 1;
    }
  });
  const [reduceMotion, setReduceMotion] = useState<boolean>(() => {
    try {
      return localStorage.getItem("pe-reduce-motion") === "1";
    } catch {
      return false;
    }
  });
  const [goalMinutes, setGoalMinutes] = useState<number>(() => {
    try {
      return Math.max(1, Number(localStorage.getItem("pe-daily-goal")) || 20);
    } catch {
      return 20;
    }
  });
  const [syncBusy, setSyncBusy] = useState<"push" | "pull" | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const dragCounterRef = useRef(0);
  const persistTimerRef = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.style.fontSize = `${16 * uiScale}px`;
    try {
      localStorage.setItem("pe-ui-scale", String(uiScale));
    } catch {
      /* ignore */
    }
  }, [uiScale]);

  useEffect(() => {
    try {
      localStorage.setItem("pe-reduce-motion", reduceMotion ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [reduceMotion]);

  const [pagesGoal, setPagesGoalState] = useState<number>(() => {
    try {
      return Math.min(1000, Math.max(0, Number(localStorage.getItem("pe-pages-goal-v1")) || 0));
    } catch {
      return 0;
    }
  });
  function setPagesGoal(n: number): void {
    const v = Math.min(1000, Math.max(0, Math.round(Number(n) || 0)));
    setPagesGoalState(v);
    try {
      localStorage.setItem("pe-pages-goal-v1", String(v));
    } catch {
      /* ignore */
    }
  }
  function setGoal(minutes: number): void {
    const value = Math.min(600, Math.max(1, Math.round(minutes) || 1));
    setGoalMinutes(value);
    try {
      localStorage.setItem("pe-daily-goal", String(value));
    } catch {
      /* ignore */
    }
  }
  const readerBookRef = useRef<BookRecord | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  const theme = getTheme(globalSettings.themeId);

  /* ------------------------------- loading ------------------------------ */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        let all = await dbAllBooks();
        if (all.length === 0) {
          const demos = demoBooks();
          for (const demo of demos) await dbPutBook(demo);
          all = demos;
        }
        const [anns, sess] = await Promise.all([dbAllAnnotations(), dbAllSessions()]);
        if (cancelled) return;
        setBooks(all);
        setAnnotations(anns);
        setSessions(sess);
      } catch {
        if (!cancelled) showToast("Storage is unavailable in this browser context.");
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showToast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName ?? "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        setPaletteQuery("");
        setPaletteActive(0);
        return;
      }
      if (e.key === "/" && !typing && !reader && !paletteOpen) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reader, paletteOpen]);

  /* Close floating menus on outside pointerdown */
  useEffect(() => {
    if (!importOpen && !cardMenuId) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (importOpen && !target.closest("[data-import-menu]")) setImportOpen(false);
      if (cardMenuId && !target.closest("[data-card-menu]")) setCardMenuId(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [importOpen, cardMenuId]);

  /* The card menu is portalled with fixed positioning, so close it if the
     page scrolls/resizes (its anchor button would move away from it). */
  useEffect(() => {
    if (!cardMenuId) return;
    const close = () => setCardMenuId(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("scroll", close, { capture: true, passive: true });
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, { capture: true });
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [cardMenuId]);

  const booksRef = useRef<BookRecord[]>([]);
  useEffect(() => {
    booksRef.current = books;
  }, [books]);

  const coverCacheRef = useRef<Map<string, { blob: Blob; url: string }>>(new Map());
  const [coverVersion, setCoverVersion] = useState(0);
  useEffect(() => {
    const cache = coverCacheRef.current;
    const wanted = new Map<string, Blob>();
    for (const b of books) {
      if (b.coverBlob) wanted.set(b.id, b.coverBlob);
    }
    let changed = false;
    for (const [id, entry] of Array.from(cache.entries())) {
      if (wanted.get(id) !== entry.blob) {
        URL.revokeObjectURL(entry.url);
        cache.delete(id);
        changed = true;
      }
    }
    for (const [id, blob] of wanted) {
      if (!cache.has(id)) {
        cache.set(id, { blob, url: URL.createObjectURL(blob) });
        changed = true;
      }
    }
    if (changed) setCoverVersion((v) => v + 1);
  }, [books]);
  useEffect(
    () => () => {
      coverCacheRef.current.forEach((entry) => URL.revokeObjectURL(entry.url));
      coverCacheRef.current.clear();
    },
    [],
  );
  const coverUrls = useMemo(() => {
    void coverVersion;
    const map: Record<string, string> = {};
    coverCacheRef.current.forEach((entry, id) => {
      map[id] = entry.url;
    });
    return map;
  }, [coverVersion]);

  /* Backfill missing covers (books imported before cover support, PDFs). */
  const coverBackfillTriedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const targets = books.filter(
      (b) =>
        b.blob &&
        !b.coverBlob &&
        !b.needsConversion &&
        !coverBackfillTriedRef.current.has(b.id),
    );
    if (targets.length === 0) return;
    let cancelled = false;
    const completed = new Set<string>();
    (async () => {
      const { extractMetadata, pdfCoverBlob } = await import("./lib/parsers");
      let cursor = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const i = cursor++;
          if (cancelled || i >= targets.length) return;
          const book = targets[i];
          coverBackfillTriedRef.current.add(book.id);
          try {
            let cover: Blob | null = null;
            if (book.format.toUpperCase() === "PDF") {
              cover = await pdfCoverBlob(book.blob as Blob);
            } else {
              const meta = await extractMetadata(
                book.blob as Blob,
                book.fileName ?? `${book.title}.${book.format.toLowerCase()}`,
              );
              cover = meta.coverBlob ?? null;
            }
            if (cover && !cancelled) {
              const current = booksRef.current.find((b) => b.id === book.id);
              if (current && !current.coverBlob) {
                const updated = { ...current, coverBlob: cover };
                await dbPutBook(updated).catch(() => undefined);
                setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
              }
            }
          } catch {
            /* gradient placeholder stays */
          }
          completed.add(book.id);
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, targets.length) }, () => worker()));
    })();
    return () => {
      cancelled = true;
      for (const t of targets) {
        if (!completed.has(t.id)) coverBackfillTriedRef.current.delete(t.id);
      }
    };
  }, [books]);

  /* One-time cleanup of garbled filename-derived titles already in the library. */
  const titleFixDoneRef = useRef(false);
  useEffect(() => {
    if (titleFixDoneRef.current || books.length === 0) return;
    titleFixDoneRef.current = true;
    const fixes = books.filter((b) => {
      if (!b.fileName || b.demoSections) return false;
      const cleaned = titleFromFilename(b.fileName);
      if (!cleaned || cleaned === b.title) return false;
      return (
        /[%+]/.test(b.title) ||
        /\.(epub|pdf|mobi|azw3?|txt|fb2|docx|cb[rz])$/i.test(b.title) ||
        /z[- ]?lib|annas[- ]?archive/i.test(b.title)
      );
    });
    for (const b of fixes) {
      const updated = { ...b, title: titleFromFilename(b.fileName as string) };
      void dbPutBook(updated).catch(() => undefined);
      setBooks((prev) => prev.map((x) => (x.id === b.id ? updated : x)));
    }
  }, [books]);

  const shelfLocked = Boolean(favPinHash) && !favUnlocked;
  const libraryBooks = useMemo(
    () => books.filter((b) => !b.deletedAt && (!shelfLocked || !b.favorite)),
    [books, shelfLocked],
  );
  const trashedBooks = useMemo(
    () => books.filter((b) => b.deletedAt && !(shelfLocked && b.favorite)),
    [books, shelfLocked],
  );
  const visibleAnnotations = useMemo(
    () =>
      annotations.filter((a) => {
        const b = books.find((x) => x.id === a.bookId);
        return (!shelfLocked || !b?.favorite) && !b?.deletedAt;
      }),
    [annotations, books, shelfLocked],
  );

  const allTags = useMemo(
    () => Array.from(new Set(libraryBooks.flatMap((b) => b.tags))).sort(),
    [libraryBooks],
  );

  const allSeries = useMemo(
    () =>
      Array.from(new Set(libraryBooks.map((b) => b.series?.trim()).filter(Boolean) as string[])).sort(),
    [libraryBooks],
  );

  const newBooks = useMemo(
    () =>
      [...libraryBooks]
        .filter((b) => !b.needsConversion)
        .sort((a, b) => b.addedAt - a.addedAt)
        .slice(0, 8),
    [libraryBooks],
  );

  const formats = useMemo(() => {
    const set = new Set(libraryBooks.map((b) => b.format));
    return ["All", ...Array.from(set).sort()];
  }, [libraryBooks]);

  const allAuthors = useMemo(() => {
    const set = new Set(
      libraryBooks.map((b) => b.author).filter((a) => a && a !== "Unknown author"),
    );
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [libraryBooks]);

  const allShelves = useMemo(
    () =>
      Array.from(
        new Set(libraryBooks.map((b) => b.shelf?.trim()).filter(Boolean) as string[]),
      ).sort((a, b) => a.localeCompare(b)),
    [libraryBooks],
  );

  function smartMatches(id: Exclude<SmartShelf, null>, book: BookRecord, status: string, progress: number): boolean {
    const now = Date.now();
    switch (id) {
      case "almost":
        return !book.needsConversion && status !== "Finished" && progress >= 0.8 && progress < 0.995;
      case "stale": {
        if (status === "Finished") return false;
        const last = Math.max(book.lastOpenedAt || 0, book.state?.updatedAt ?? 0);
        const untouchedSince = last > 0 ? last : book.addedAt;
        return untouchedSince < now - 90 * 86400000;
      }
      case "new":
        return book.addedAt >= now - 30 * 86400000;
      case "big":
        return (book.pageCount ?? 0) >= 400;
    }
  }

  const smartCounts = useMemo(() => {
    const counts = { almost: 0, stale: 0, new: 0, big: 0 } as Record<Exclude<SmartShelf, null>, number>;
    for (const b of libraryBooks) {
      const st = statusOf(b);
      const pr = progressOf(b);
      for (const def of SMART_SHELF_DEFS) {
        if (smartMatches(def.id, b, st, pr)) counts[def.id] += 1;
      }
    }
    return counts;
  }, [libraryBooks]);

  const visibleBooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = (statusFilter === "Trash" ? trashedBooks : libraryBooks).filter((book) => {
      const status = statusOf(book);
      const smartOk = smartShelf === null || smartMatches(smartShelf, book, status, progressOf(book));
      const statusOk =
        smartShelf !== null ||
        statusFilter === "All" ||
        statusFilter === "Trash" ||
        (statusFilter === "Convert"
          ? book.needsConversion === true
          : statusFilter === "Fav"
            ? book.favorite === true
            : status === statusFilter);
      const formatOk = formatFilter === "All" || book.format === formatFilter;
      const tagOk = tagFilter === "All" || book.tags.includes(tagFilter);
      const seriesOk = seriesFilter === "All" || book.series === seriesFilter;
      const authorOk = authorFilter === "All" || book.author === authorFilter;
      const shelfOk = shelfFilter === "All" || book.shelf === shelfFilter;
      const queryOk =
        !q ||
        book.title.toLowerCase().includes(q) ||
        book.author.toLowerCase().includes(q) ||
        book.format.toLowerCase().includes(q) ||
        book.tags.some((t) => t.toLowerCase().includes(q));
      return smartOk && statusOk && formatOk && tagOk && seriesOk && authorOk && shelfOk && queryOk;
    });
    const sorted = [...filtered];
    switch (sort) {
      case "title":
        sorted.sort((a, b) => a.title.localeCompare(b.title));
        break;
      case "author":
        sorted.sort((a, b) => a.author.localeCompare(b.author) || a.title.localeCompare(b.title));
        break;
      case "progress":
        sorted.sort((a, b) => progressOf(b) - progressOf(a));
        break;
      case "added":
        sorted.sort((a, b) => a.addedAt - b.addedAt);
        break;
      case "rated":
        sorted.sort(
          (a, b) => (b.rating ?? 0) - (a.rating ?? 0) || b.addedAt - a.addedAt,
        );
        break;
      case "size":
        sorted.sort((a, b) => (b.size || 0) - (a.size || 0));
        break;
      case "fav":
        sorted.sort(
          (a, b) =>
            Number(b.favorite ?? false) - Number(a.favorite ?? false) ||
            (b.state?.updatedAt ?? b.lastOpenedAt) - (a.state?.updatedAt ?? a.lastOpenedAt),
        );
        break;
      default:
        sorted.sort(
          (a, b) => (b.state?.updatedAt ?? b.lastOpenedAt) - (a.state?.updatedAt ?? a.lastOpenedAt),
        );
    }
    return sorted;
  }, [libraryBooks, trashedBooks, query, statusFilter, smartShelf, formatFilter, tagFilter, seriesFilter, authorFilter, shelfFilter, sort]);

  /* Grid virtualization: with big libraries only the visible rows (+overscan)
     are mounted; spacer heights stand in for the rest. Row height is measured
     from a real card instead of guessed, and re-measured on scroll. */
  const booksSectionRef = useRef<HTMLElement | null>(null);
  const [gridWin, setGridWin] = useState({ start: 0, end: 96 });
  const gridRowHRef = useRef<number | null>(null);

  function gridColsFor(w: number): number {
    return Math.max(1, Math.floor((w + 18) / 190));
  }

  const gridBooksInfo = useMemo(() => {
    if (statusFilter === "Trash") return { books: [] as BookRecord[], topPad: 0, bottomPad: 0 };
    const all = visibleBooks;
    if (listView || all.length <= 96) return { books: all, topPad: 0, bottomPad: 0 };
    const w = booksSectionRef.current?.clientWidth || 1200;
    const cols = gridColsFor(w);
    const colW = (w - (cols - 1) * 18) / cols;
    const rowH = gridRowHRef.current ?? colW * 1.5 + 168;
    const start = Math.min(gridWin.start, all.length);
    const end = Math.min(all.length, Math.max(gridWin.end, start + cols * 4));
    return {
      books: all.slice(start, end),
      topPad: Math.floor(start / cols) * rowH,
      bottomPad: Math.ceil((all.length - end) / cols) * rowH,
    };
  }, [visibleBooks, listView, statusFilter, gridWin]);

  useEffect(() => {
    if (listView || statusFilter === "Trash" || visibleBooks.length <= 96) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const section = booksSectionRef.current;
      if (!section) return;
      const first = section.querySelector<HTMLElement>(".book-card");
      if (first) gridRowHRef.current = first.offsetHeight + 18;
      const w = section.clientWidth;
      const cols = gridColsFor(w);
      const rowH = gridRowHRef.current ?? (w / cols) * 1.5 + 168;
      const scrolled = -section.getBoundingClientRect().top;
      const startRow = Math.max(0, Math.floor(scrolled / rowH) - 2);
      const rowsVisible = Math.ceil(window.innerHeight / rowH) + 4;
      const start = startRow * cols;
      const end = Math.min(visibleBooks.length, start + Math.max(cols * 6, rowsVisible * cols));
      setGridWin((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [listView, statusFilter, visibleBooks.length]);

  const continueBooks = useMemo(
    () =>
      libraryBooks
        .filter((b) => progressOf(b) > 0.005 && progressOf(b) < 0.985 && !b.needsConversion)
        .sort((a, b) => (b.state?.updatedAt ?? 0) - (a.state?.updatedAt ?? 0))
        .slice(0, 8),
    [libraryBooks],
  );

  const paceCharsPerSec = useMemo(() => {
    let chars = 0;
    let secs = 0;
    for (const sess of sessions) {
      if (sess.chars && sess.chars > 0) {
        chars += sess.chars;
        secs += sess.seconds;
      }
    }
    return secs >= 60 && chars > 0 ? chars / secs : 0;
  }, [sessions]);

  const totalSeconds = useMemo(() => sessions.reduce((sum, s) => sum + s.seconds, 0), [sessions]);
  const librarySize = useMemo(() => books.reduce((sum, b) => sum + (b.size || 0), 0), [books]);

  async function sha256Hex(blob: Blob): Promise<string> {
    try {
      const buf = await blob.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      return ""; // non-secure context etc. — filename+size guard still applies
    }
  }

  /* ------------------------------- importing ---------------------------- */
  const handleFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList).filter((f) => !f.name.startsWith("."));
      if (files.length === 0) return;
      setBusyText(`Importing ${files.length} file${files.length > 1 ? "s" : ""}…`);
      let added = 0;
      let needsConvert = 0;
      let skipped = 0;
      const newBooks: BookRecord[] = [];
      try {
        const { extractMetadata } = await import("./lib/parsers");
        /* True duplicate detection: SHA-256 every file once, sequentially
           (hashes a huge PDF's bytes one at a time to bound memory). */
        const fileHashes = new Map<File, string>();
        for (const f of files) {
          if (f.size > 0) fileHashes.set(f, await sha256Hex(f));
        }
        let cursor = 0;
        const importOne = async (file: File): Promise<void> => {
          const ext = formatOf(file.name);
          if (["PNG", "JPG", "JPEG", "WEBP", "GIF", "BMP", "AVIF", "SVG"].includes(ext)) {
            skipped += 1;
            return;
          }
          const fileHash = fileHashes.get(file) ?? "";
          const isDuplicate =
            (fileHash !== "" &&
              (booksRef.current.some((b) => b.hash === fileHash) ||
                newBooks.some((b) => b.hash === fileHash))) ||
            booksRef.current.some((b) => b.fileName === file.name && b.size === file.size);
          if (isDuplicate) {
            skipped += 1;
            showToast(`“${file.name}” is already in your library`);
            return;
          }
          try {
            const needs = NEEDS_CONVERSION_EXTS.has(ext);
            const meta = needs ? {} : await extractMetadata(file, file.name);
            const title = meta.title?.trim() || titleFromFilename(file.name);
            const record: BookRecord = {
              id: uid("book"),
              title,
              author: meta.author?.trim() || "Unknown author",
              series: meta.series,
              format: ext,
              fileName: file.name,
              size: file.size,
              addedAt: Date.now(),
              lastOpenedAt: 0,
              kind: needs ? "unsupported" : (meta.kind ?? "reflow"),
              needsConversion: needs,
              coverBlob: meta.coverBlob ?? null,
              gradient: gradientFor(title),
              tags: [],
              pageCount: meta.pageCount,
              blob: file,
              hash: fileHash || undefined,
            };
            await dbPutBook(record);
            newBooks.push(record);
            added += 1;
            if (needs) needsConvert += 1;
          } catch {
            skipped += 1;
          }
        };
        const worker = async (): Promise<void> => {
          for (;;) {
            const i = cursor++;
            if (i >= files.length) return;
            await importOne(files[i]);
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, files.length) }, () => worker()));
      } finally {
        newBooks.sort((a, b) => b.addedAt - a.addedAt);
        setBooks((prev) => [...newBooks, ...prev]);
        setBusyText(null);
      }
      const parts: string[] = [];
      if (added) parts.push(`${added} book${added > 1 ? "s" : ""} added`);
      if (needsConvert) parts.push(`${needsConvert} awaiting conversion`);
      if (skipped) parts.push(`${skipped} skipped`);
      showToast(parts.join(" · ") || "Nothing imported");
      return { added, skipped, needsConvert };
    },
    [showToast],
  );

  async function restoreDemos(): Promise<void> {
    const demos = demoBooks().filter((d) => !books.some((b) => b.id === d.id));
    if (demos.length === 0) {
      showToast("Demo books are already in your library");
      return;
    }
    for (const demo of demos) await dbPutBook(demo);
    setBooks((prev) => [...demos, ...prev]);
    showToast("Demo books restored");
  }

  /* --------------------------- synced persistence ------------------------ */
  function enqueueWrite(book: BookRecord): Promise<void> {
    writeChainRef.current = writeChainRef.current
      .catch(() => undefined)
      .then(() => dbPutBook(book));
    return writeChainRef.current;
  }

  function schedulePersist(): void {
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(() => {
      const latest = readerBookRef.current;
      if (latest) void enqueueWrite(latest);
    }, 500);
  }

  function applyReaderBook(updated: BookRecord): void {
    readerBookRef.current = updated;
    setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    setReader((prev) => (prev && prev.book.id === updated.id ? { ...prev, book: updated } : prev));
  }

  function handleSaveState(state: ReadingState): void {
    const base = readerBookRef.current;
    if (!base) return;
    applyReaderBook({ ...base, state });
    schedulePersist();
  }

  function handleReaderSettings(settings: ReaderSettings): void {
    const base = readerBookRef.current;
    if (!base) return;
    applyReaderBook({ ...base, settings });
    // Last-used profile becomes the default everywhere (library + new books).
    setGlobalSettings(settings);
    saveGlobalSettings(settings);
    schedulePersist();
  }

  /* -------------------------------- opening ----------------------------- */
  async function openBook(
    book: BookRecord,
    jumpTo?: { sectionIndex: number; charOffset?: number; annId?: string } | null,
  ): Promise<void> {
    setCardMenuId(null);
    if (book.favorite && favPinHash && !favUnlockedRef.current) {
      setPendingBookId(book.id);
      openPin("unlock");
      showToast("🔒 This book is on your locked shelf — enter your PIN");
      return;
    }
    if (book.needsConversion || book.kind === "unsupported") {
      setUnsupported(book);
      return;
    }
    setBusyText(`Opening “${book.title}”…`);
    try {
      let parsed: ParsedBook;
      if (book.demoSections) {
        parsed = {
          sections: book.demoSections,
          toc: book.demoToc ?? [],
          kind: "reflow",
          title: book.title,
          author: book.author,
        };
      } else if (book.blob) {
        const filename = book.fileName ?? `${book.title}.${book.format.toLowerCase()}`;
        const cached = await dbGetParsed(book.id).catch(() => null);
        if (cached) {
          parsed = cached;
        } else {
          const { parseBook } = await import("./lib/parsers");
          parsed = await parseBook(book.blob, filename);
          void dbPutParsed(book.id, parsed).catch(() => undefined);
          for (const sec of parsed.sections) {
            if (sec.imageUrl && !sec.html && !sec.text) {
              // image books can't be cached (object URLs die) — drop to avoid a stale hit
              void dbDeleteParsed(book.id).catch(() => undefined);
              break;
            }
          }
        }
      } else {
        throw new Error("This book's file is no longer available in storage.");
      }
      const touched: BookRecord = { ...book, lastOpenedAt: Date.now() };
      readerBookRef.current = touched;
      setBooks((prev) => prev.map((b) => (b.id === book.id ? touched : b)));
      setBusyText(null);
      setReader({
        book: touched,
        parsed,
        initialSettings: touched.settings ?? globalSettings,
        jumpTo: jumpTo ?? null,
      });
    } catch (err) {
      setBusyText(null);
      if (err instanceof Error && err.name === "UnsupportedFormatError") {
        setUnsupported(book);
      } else {
        showToast(err instanceof Error ? err.message : "Could not open this book.");
      }
    }
  }

  async function handleAddAnnotation(ann: Omit<Annotation, "id" | "createdAt">): Promise<void> {
    const record: Annotation = { ...ann, id: uid("ann"), createdAt: Date.now() };
    await dbPutAnnotation(record);
    setAnnotations((prev) => [...prev, record]);
  }

  async function handleUpdateAnnotation(id: string, patch: Partial<Annotation>): Promise<void> {
    const target = annotations.find((a) => a.id === id);
    if (!target) return;
    const updated = { ...target, ...patch };
    await dbPutAnnotation(updated);
    setAnnotations((prev) => prev.map((a) => (a.id === id ? updated : a)));
  }

  async function handleDeleteAnnotation(id: string): Promise<void> {
    await dbDeleteAnnotation(id);
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
  }

  function handleReplaceParsed(next: ParsedBook): void {
    const current = readerBookRef.current;
    if (!current) return;
    void dbPutParsed(current.id, next).catch(() => undefined);
    setReader((prev) => (prev && prev.book.id === current.id ? { ...prev, parsed: next } : prev));
  }

  async function handleCloseReader(
    elapsedSeconds: number,
    finalState: ReadingState,
    finalSettings: ReaderSettings,
  ): Promise<void> {
    const base = readerBookRef.current ?? reader?.book;
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    if (base) {
      const finalBook: BookRecord = { ...base, state: finalState, settings: finalSettings };
      readerBookRef.current = finalBook;
      setBooks((prev) => prev.map((b) => (b.id === finalBook.id ? finalBook : b)));
      await enqueueWrite(finalBook).catch(() => undefined);
      if (elapsedSeconds >= 15) {
        const session: Session = {
          id: uid("sess"),
          bookId: finalBook.id,
          start: Date.now() - elapsedSeconds * 1000,
          end: Date.now(),
          seconds: elapsedSeconds,
          chars:
            finalState.sessionChars && finalState.sessionChars > 0
              ? Math.round(finalState.sessionChars)
              : undefined,
          pages:
            finalState.sessionPages && finalState.sessionPages > 0
              ? Math.round(finalState.sessionPages)
              : undefined,
        };
        await dbAddSession(session).catch(() => undefined);
        setSessions((prev) => [...prev, session]);
      }
    }
    readerBookRef.current = null;
    setReader(null);
  }

  /* ------------------------------- mutations ---------------------------- */
  async function persistBook(updated: BookRecord): Promise<void> {
    await dbPutBook(updated);
    setBooks((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
  }

  async function handleSaveBook(updated: BookRecord): Promise<void> {
    await persistBook(updated);
    setEditing(null);
    showToast("Book updated");
  }

  async function handleDeleteBook(book: BookRecord): Promise<void> {
    const updated = { ...book, deletedAt: Date.now() };
    await dbPutBook(updated).catch(() => undefined);
    setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
    setConfirmDelete(null);
    setCardMenuId(null);
    showToast(`“${book.title}” moved to Trash — restore it anytime`);
  }

  async function restoreBook(book: BookRecord): Promise<void> {
    const updated = { ...book, deletedAt: undefined };
    await dbPutBook(updated).catch(() => undefined);
    setBooks((prev) => prev.map((b) => (b.id === book.id ? updated : b)));
    showToast(`“${book.title}” restored 📚`);
  }

  async function deleteForever(book: BookRecord): Promise<void> {
    await dbDeleteBook(book.id);
    setBooks((prev) => prev.filter((b) => b.id !== book.id));
    setAnnotations((prev) => prev.filter((a) => a.bookId !== book.id));
    showToast(`Deleted “${book.title}” forever`);
  }

  async function emptyTrash(): Promise<void> {
    const targets = trashedBooks.slice();
    for (const b of targets) await dbDeleteBook(b.id).catch(() => undefined);
    const ids = new Set(targets.map((b) => b.id));
    setBooks((prev) => prev.filter((b) => !ids.has(b.id)));
    setAnnotations((prev) => prev.filter((a) => !ids.has(a.bookId)));
    showToast("Trash emptied 🗑️");
  }

  async function toggleFinished(book: BookRecord): Promise<void> {
    const finished = statusOf(book) === "Finished";
    await persistBook({ ...book, manualStatus: finished ? undefined : "Finished" });
    showToast(finished ? "Marked as unread" : "Marked as finished 🎉");
  }

  async function toggleFavorite(book: BookRecord): Promise<void> {
    const favorite = !book.favorite;
    await persistBook({ ...book, favorite });
    if (favorite && favPinHash) {
      favUnlockedRef.current = false;
      setFavUnlocked(false);
      if (statusFilter === "Fav") setStatusFilter("All");
      showToast(`“${book.title}” moved to your locked shelf 🔒`);
      return;
    }
    showToast(favorite ? `Added “${book.title}” to favourites ⭐` : "Removed from favourites");
  }

  async function fetchDetailsForBook(book: BookRecord): Promise<void> {
    setCardMenuId(null);
    setBusyText("Fetching cover & details from Open Library…");
    try {
      const meta = await fetchOpenLibrary(book.title, book.author);
      if (!meta) {
        showToast("No match found on Open Library for this title/author.");
        return;
      }
      await persistBook({
        ...book,
        title: meta.title || book.title,
        author: meta.author || book.author,
        coverBlob: meta.coverBlob ?? book.coverBlob,
      });
      showToast("Cover & details updated from Open Library");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Lookup failed (needs internet).");
    } finally {
      setBusyText(null);
    }
  }

  async function handleClearAll(): Promise<void> {
    await dbClearAll();
    setBooks([]);
    setAnnotations([]);
    setSessions([]);
    setConfirmClear(false);
    readerBookRef.current = null;
    showToast("Library cleared");
  }

  function updateGlobalSettings(patch: Partial<ReaderSettings>): void {
    const next = { ...globalSettings, ...patch };
    setGlobalSettings(next);
    saveGlobalSettings(next);
  }

  async function hashPin(pin: string): Promise<string> {
    try {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pe-fav:${pin}`));
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      let h = 5381;
      for (const ch of pin) h = ((h << 5) + h + ch.charCodeAt(0)) >>> 0;
      return `djb2-${h.toString(16)}`;
    }
  }

  function openPin(
    mode: "unlock" | "setup" | "change" | "remove" | "manage" | "recover" | "recChange",
  ): void {
    setPinMode(mode);
    setPinStep(mode === "change" || mode === "remove" || mode === "recChange" ? "current" : "new");
    setPinInput("");
    setPinDraft("");
    setPinError("");
    setShowPin(false);
    setPinOpen(true);
  }

  function closePin(): void {
    setPinOpen(false);
    setPendingBookId(null);
    setPinInput("");
    setPinError("");
  }

  function pinPolicyError(pin: string): string {
    if (pin.length < 4) return "Use at least 4 characters.";
    if (/^(\d)\1+$/.test(pin)) return "Too predictable — don't repeat one digit.";
    if (/^\d+$/.test(pin)) {
      let asc = true;
      let desc = true;
      for (let i = 1; i < pin.length; i++) {
        if (Number(pin[i]) !== Number(pin[i - 1]) + 1) asc = false;
        if (Number(pin[i]) !== Number(pin[i - 1]) - 1) desc = false;
      }
      if (asc || desc) return "Too predictable — avoid straight sequences like 1234.";
    }
    return "";
  }

  function registerPinFailure(): void {
    const fails = pinFails + 1;
    if (fails >= 5) {
      setPinLockUntil(Date.now() + 30000);
      setPinFails(0);
      setPinError("Too many wrong PINs — locked for 30 seconds.");
    } else {
      setPinFails(fails);
      setPinError(`That PIN isn't right — ${5 - fails} attempt${5 - fails === 1 ? "" : "s"} left.`);
    }
  }

  function completeUnlock(): void {
    favUnlockedRef.current = true;
    setFavUnlocked(true);
    setPinFails(0);
    setPinLockUntil(0);
    setPinOpen(false);
    setPinInput("");
    if (pendingBookId) {
      const target = books.find((b) => b.id === pendingBookId);
      setPendingBookId(null);
      if (target) {
        showToast("Favourites unlocked 🔓");
        void openBook(target);
        return;
      }
    }
    setStatusFilter("Fav");
    showToast("Favourites unlocked 🔓");
  }

  async function savePin(pinValue: string, recoveryWord?: string): Promise<void> {
    const h = await hashPin(pinValue);
    try {
      localStorage.setItem("pe-fav-pin", h);
    } catch {
      /* storage unavailable */
    }
    setFavPinHash(h);
    if (recoveryWord !== undefined) {
      try {
        if (recoveryWord) {
          const rh = await hashPin(`rec:${recoveryWord}`);
          localStorage.setItem("pe-fav-recovery", rh);
          setFavRecoveryHash(rh);
        } else {
          localStorage.removeItem("pe-fav-recovery");
          setFavRecoveryHash("");
        }
      } catch {
        /* ignore */
      }
    }
    favUnlockedRef.current = true;
    setFavUnlocked(true);
    setPinFails(0);
    setPinLockUntil(0);
    setPinDraft("");
    setPinInput("");
    setPinOpen(false);
    showToast("Private shelf PIN saved 🔒");
  }

  function removePinNow(): void {
    try {
      localStorage.removeItem("pe-fav-pin");
      localStorage.removeItem("pe-fav-recovery");
    } catch {
      /* ignore */
    }
    setFavPinHash("");
    setFavRecoveryHash("");
    favUnlockedRef.current = false;
    setPendingBookId(null);
    setFavUnlocked(false);
    setPinOpen(false);
    setPinInput("");
    if (statusFilter === "Fav") setStatusFilter("All");
    showToast("Shelf PIN removed");
  }

  function lockShelfNow(): void {
    favUnlockedRef.current = false;
    setPendingBookId(null);
    setFavUnlocked(false);
    if (statusFilter === "Fav") setStatusFilter("All");
    setPinOpen(false);
    showToast("Favourites shelf locked 🔒");
  }

  function pinBack(): void {
    setPinInput("");
    setPinError("");
    if (pinStep === "confirm") setPinStep("new");
    else if (pinStep === "new" && (pinMode === "change" || pinMode === "recChange")) setPinStep("current");
  }

  function recoverShelf(): void {
    try {
      localStorage.removeItem("pe-fav-pin");
      localStorage.removeItem("pe-fav-recovery");
    } catch {
      /* ignore */
    }
    setFavPinHash("");
    setFavRecoveryHash("");
    favUnlockedRef.current = true;
    setFavUnlocked(true);
    setPinFails(0);
    setPinLockUntil(0);
    setPinOpen(false);
    setPinInput("");
    if (pendingBookId) {
      const target = books.find((b) => b.id === pendingBookId);
      setPendingBookId(null);
      if (target) {
        showToast("Shelf lock removed — set a new PIN anytime 🔒");
        void openBook(target);
        return;
      }
    }
    showToast("Shelf lock removed — set a new PIN anytime 🔒");
  }

  async function submitPin(): Promise<void> {
    const pin = pinInput.trim();
    const guarded = pinMode === "unlock" || pinMode === "recover" || pinStep === "current";
    if (guarded && pinLockUntil - Date.now() > 0) {
      setPinError(`Locked for ${Math.ceil((pinLockUntil - Date.now()) / 1000)} more seconds.`);
      return;
    }
    if (pinMode === "recover") {
      if (!pin) return;
      if (favRecoveryHash) {
        if ((await hashPin(`rec:${pin}`)) === favRecoveryHash) recoverShelf();
        else registerPinFailure();
      } else if (pin.toUpperCase() === "RESET") {
        recoverShelf();
      } else {
        setPinError("No recovery word is set — type RESET to remove the lock (books stay safe).");
      }
      return;
    }
    if (pinMode === "unlock") {
      if (!pin) return;
      if ((await hashPin(pin)) === favPinHash) completeUnlock();
      else registerPinFailure();
      return;
    }
    if (pinMode === "remove") {
      if (!pin) return;
      const recOkRemove = favRecoveryHash ? (await hashPin(`rec:${pin}`)) === favRecoveryHash : false;
      if ((await hashPin(pin)) === favPinHash || recOkRemove) removePinNow();
      else registerPinFailure();
      return;
    }
    if ((pinMode === "change" || pinMode === "recChange") && pinStep === "current") {
      if (!pin) return;
      /* Identity check: the PIN always counts. The recovery word also counts
         when changing the PIN (the forgotten-PIN path), and it is THE check
         when changing the recovery word itself. */
      const pinOk = (await hashPin(pin)) === favPinHash;
      const recOk = favRecoveryHash ? (await hashPin(`rec:${pin}`)) === favRecoveryHash : false;
      const identityOk = pinMode === "recChange" ? (favRecoveryHash ? recOk : pinOk) : pinOk || recOk;
      if (identityOk) {
        setPinStep("new");
        setPinInput("");
        setPinError("");
        setPinFails(0);
      } else {
        registerPinFailure();
      }
      return;
    }
    if (pinMode === "recChange") {
      if (pinStep === "new") {
        if (pin.length < 4) {
          setPinError("Use at least 4 characters for the recovery word.");
          return;
        }
        setPinDraft(pin);
        setPinStep("confirm");
        setPinInput("");
        setPinError("");
        return;
      }
      if (pinStep === "confirm") {
        if (pin !== pinDraft) {
          setPinError("That doesn't match — try again.");
          return;
        }
        const rh = await hashPin(`rec:${pin}`);
        try {
          localStorage.setItem("pe-fav-recovery", rh);
        } catch {
          /* ignore */
        }
        setFavRecoveryHash(rh);
        setPinDraft("");
        setPinInput("");
        setPinOpen(false);
        showToast("Recovery word updated ✅");
      }
      return;
    }
    if (pinStep === "new") {
      const problem = pinPolicyError(pin);
      if (problem) {
        setPinError(problem);
        return;
      }
      setPinDraft(pin);
      setPinStep("confirm");
      setPinInput("");
      setPinError("");
      return;
    }
    if (pinMode === "setup" && pinStep === "recovery") {
      await savePin(pinDraft, pin || undefined);
      return;
    }
    if (pinStep === "confirm") {
      if (pin !== pinDraft) {
        setPinError("That doesn't match — try again.");
        return;
      }
      if (pinMode === "setup") {
        setPinStep("recovery");
        setPinInput("");
        setPinError("");
        return;
      }
      await savePin(pin);
    }
  }

  async function copyAllAnnotations(): Promise<void> {
    const byId = new Map(books.map((b) => [b.id, b.title]));
    const lines: string[] = [];
    for (const ann of visibleAnnotations) {
      const book = byId.get(ann.bookId) ?? "Unknown book";
      const kind = ann.kind === "bookmark" ? "Bookmark" : ann.kind === "note" ? "Note" : "Highlight";
      lines.push(
        `- 📖 **${book}** · ${kind} · ${ann.sectionTitle}\n  “${ann.text.slice(0, 240)}”${ann.note ? `\n  📝 ${ann.note}` : ""}`,
      );
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      showToast(`Copied ${visibleAnnotations.length} annotations to clipboard 📋`);
    } catch {
      showToast("Clipboard unavailable in this browser");
    }
  }

  async function startAnnotatedDownload(book: BookRecord): Promise<void> {
    if (!book.blob) {
      showToast("This book's file isn't stored on this device yet.");
      return;
    }
    showToast("Preparing annotated book…");
    try {
      const name = await downloadAnnotatedBook(book, annotations.filter((a) => a.bookId === book.id));
      showToast(`Annotated book downloaded: ${name}`);
    } catch {
      showToast("Could not create the annotated file.");
    }
  }

  /* ------------------------- background downloads ------------------------- */
  function safeDecode(s2: string): string {
    try {
      return decodeURIComponent(s2);
    } catch {
      return s2;
    }
  }

  function patchDlJob(id: string, patch: Partial<DlJob>): void {
    setDlJobs((prev) => prev.map((job) => (job.id === id ? { ...job, ...patch } : job)));
  }

  function enqueueDownload(url: string, title?: string): void {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    const already = dlJobsRef.current.some(
      (job) =>
        job.url === cleanUrl &&
        (job.status === "queued" || job.status === "downloading" || job.status === "processing"),
    );
    if (already) {
      showToast("That download is already in the queue");
      return;
    }
    const fromPath = safeDecode(cleanUrl.split(/[?#]/)[0].split("/").pop() ?? "");
    const fallbackTitle = /\.[a-z0-9]{2,5}$/i.test(fromPath) ? fromPath : "Downloaded book";
    const job: DlJob = {
      id: uid("dl"),
      url: cleanUrl,
      title: title?.trim() || fallbackTitle,
      status: "queued",
      progress: null,
      createdAt: Date.now(),
    };
    setDlJobs((prev) => [job, ...prev].slice(0, 30));
    showToast(`Queued “${job.title}” — downloading in the background`);
    window.setTimeout(() => pumpDlJobs(), 30);
  }

  function pumpDlJobs(): void {
    if (dlRunningRef.current.size >= 2) return;
    const next = dlJobsRef.current.find(
      (job) => job.status === "queued" && !dlRunningRef.current.has(job.id),
    );
    if (!next) return;
    void runDlJob(next);
    if (dlRunningRef.current.size < 2) pumpDlJobs();
  }

  async function runDlJob(job: DlJob): Promise<void> {
    dlRunningRef.current.add(job.id);
    patchDlJob(job.id, { status: "downloading", progress: 0, error: undefined });
    try {
      const res = await fetch(job.url);
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const total = Number(res.headers.get("content-length") ?? 0) || null;
      const chunks: Uint8Array[] = [];
      let received = 0;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          if (total) {
            patchDlJob(job.id, { progress: Math.min(100, Math.round((received / total) * 100)) });
          }
        }
      } else {
        chunks.push(new Uint8Array(await res.arrayBuffer()));
      }
      const blob = new Blob(chunks as unknown as BlobPart[], {
        type: res.headers.get("content-type") ?? undefined,
      });
      const fromPath = safeDecode(job.url.split(/[?#]/)[0].split("/").pop() ?? "");
      const ext =
        fromPath.match(/\.[a-z0-9]{2,5}$/i)?.[0]?.toLowerCase() ??
        (blob.type.includes("pdf") ? ".pdf" : ".epub");
      const cleanTitle = job.title.replace(/[\/:*?"<>|]/g, "").slice(0, 80);
      const name = /\.(epub|pdf|mobi|fb2|cbz|cbr|azw3|docx|txt|md|html|rtf)$/i.test(job.title.trim())
        ? job.title.trim()
        : `${cleanTitle || "downloaded-book"}${ext}`;
      patchDlJob(job.id, { status: "processing", progress: 100 });
      const result = await handleFiles([new File([blob], name)]);
      if (result && result.skipped > 0 && result.added === 0) {
        patchDlJob(job.id, { status: "done", progress: 100, bookTitle: `${name} — already in library` });
      } else {
        patchDlJob(job.id, { status: "done", progress: 100, bookTitle: name });
      }
    } catch (err) {
      patchDlJob(job.id, {
        status: "error",
        progress: null,
        error: err instanceof Error ? err.message : "Download failed",
      });
    } finally {
      dlRunningRef.current.delete(job.id);
      window.setTimeout(() => pumpDlJobs(), 30);
    }
  }

  function retryDlJob(id: string): void {
    patchDlJob(id, { status: "queued", progress: null, error: undefined });
    window.setTimeout(() => pumpDlJobs(), 60);
  }

  /* URL imports (OPDS entries, paste-a-link) queue in the background now. */
  async function importFromUrl(presetUrl?: string, presetTitle?: string): Promise<void> {
    const url = (presetUrl ?? importUrl).trim();
    if (!url) return;
    enqueueDownload(url, presetTitle);
    setImportUrl("");
    setImportOpen(false);
  }

  function persistOpdsCatalogs(
    next: Array<{ id: string; name: string; url: string; custom?: boolean }>,
  ): void {
    setOpdsCatalogs(next);
    try {
      localStorage.setItem("pe-opds-catalogs-v1", JSON.stringify(next));
    } catch {
      /* ignore */
    }
  }

  async function loadOpds(url: string, pushHistory = true): Promise<void> {
    setOpdsBusy(true);
    setOpdsError("");
    try {
      const feed = await fetchOpdsFeed(url);
      if (pushHistory) setOpdsHistory((prev) => [...prev, url]);
      setOpdsFeed(feed);
    } catch (err) {
      setOpdsError(
        err instanceof Error && /Failed to fetch|NetworkError|load failed/i.test(err.message)
          ? "This catalog blocks in-app browsing from browsers (CORS). Open its website card above and download there, or try another catalog."
          : err instanceof Error
            ? err.message
            : "Could not load this catalog.",
      );
      setOpdsFeed(null);
    } finally {
      setOpdsBusy(false);
    }
  }

  async function opdsGoBack(): Promise<void> {
    const prev = opdsHistory[opdsHistory.length - 2];
    setOpdsHistory((h) => h.slice(0, -1));
    if (prev) await loadOpds(prev, false);
    else setOpdsFeed(null);
  }

  async function opdsSearchSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const template = opdsFeed?.searchTemplate;
    const q = opdsQuery.trim();
    if (!template || !q) return;
    const url = template.includes("{searchTerms}")
      ? template.replace("{searchTerms}", encodeURIComponent(q))
      : `${template}${encodeURIComponent(q)}`;
    await loadOpds(url);
  }

  function addOpdsCatalog(e: FormEvent): void {
    e.preventDefault();
    const name = opdsNewName.trim();
    const url = opdsNewUrl.trim();
    if (!name || !url) return;
    persistOpdsCatalogs([
      ...opdsCatalogs,
      {
        id: uid("opds"),
        name,
        url: /^https?:\/\//i.test(url) ? url : `https://${url}`,
        custom: true,
      },
    ]);
    setOpdsNewName("");
    setOpdsNewUrl("");
    showToast(`Catalog “${name}” added 📚`);
  }

  function persistSources(next: DiscoverSource[]): void {
    setCustomSources(next);
    try {
      localStorage.setItem("pe-discover-sources-v1", JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  }

  async function importFreeBook(): Promise<void> {
    const url = freeUrl.trim();
    if (!url) return;
    await importFromUrl(url, freeTitle.trim() || undefined);
    setFreeUrl("");
    setFreeTitle("");
  }

  function addSource(e: FormEvent): void {
    e.preventDefault();
    const name = srcName.trim();
    const url = srcUrl.trim();
    if (!name || !url) return;
    const source: DiscoverSource = {
      id: uid("src"),
      name,
      url: /^https?:\/\//i.test(url) ? url : `https://${url}`,
      category: srcCategory,
      description: srcDesc.trim() || "Added by you.",
      custom: true,
    };
    persistSources([source, ...customSources]);
    setSrcName("");
    setSrcUrl("");
    setSrcDesc("");
    showToast(`“${name}” added to Discover 🌐`);
  }

  function deleteSource(id: string): void {
    persistSources(customSources.filter((x) => x.id !== id));
    showToast("Source removed");
  }

  async function openExternal(url: string): Promise<void> {
    const anyWin = window as unknown as { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown };
    if (anyWin.__TAURI_INTERNALS__ || anyWin.__TAURI__) {
      try {
        /* Desktop: hand the link to the OS browser via the opener plugin. */
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(url);
        return;
      } catch {
        /* fall through to the browser window */
      }
    }
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (!opened) {
      try {
        await navigator.clipboard.writeText(url);
        showToast("Pop-up blocked here — link copied, paste it in a new tab 🔗");
      } catch {
        showToast("Could not open the link automatically");
      }
    }
  }

  async function copyLink(url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      showToast("Link copied 🔗");
    } catch {
      showToast("Clipboard unavailable in this browser");
    }
  }

  async function exportBackup(): Promise<void> {
    setBusyText("Preparing backup…");
    try {
      const exportBooks = await Promise.all(
        books.map(async (b) => {
          let cover: string | undefined;
          if (b.coverBlob) {
            try {
              const buf = new Uint8Array(await b.coverBlob.arrayBuffer());
              let bin = "";
              for (let i = 0; i < buf.length; i += 0x8000) {
                bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
              }
              cover = `data:${b.coverBlob.type || "image/jpeg"};base64,${btoa(bin)}`;
            } catch {
              /* cover optional */
            }
          }
          return {
            id: b.id,
            title: b.title,
            author: b.author,
            format: b.format,
            series: b.series,
            tags: b.tags,
            kind: b.kind,
            pageCount: b.pageCount,
            fileName: b.fileName,
            size: b.size,
            gradient: b.gradient,
            favorite: b.favorite,
            rating: b.rating,
            manualStatus: b.manualStatus,
            state: b.state,
            settings: b.settings,
            addedAt: b.addedAt,
            lastOpenedAt: b.lastOpenedAt,
            needsConversion: b.needsConversion,
            progress: progressOf(b),
            status: statusOf(b),
            cover,
          };
        }),
      );
      const payload = {
        app: "AruReader",
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: globalSettings,
        books: exportBooks,
        annotations,
        sessions,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `arureader-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("Backup exported (library data & covers — book files stay on your disk) ✅");
    } catch {
      showToast("Backup failed");
    } finally {
      setBusyText(null);
    }
  }

  async function importBackupFile(file: File): Promise<void> {
    try {
      const data = JSON.parse(await file.text()) as {
        app?: string;
        settings?: Partial<ReaderSettings>;
        books?: Array<Record<string, unknown>>;
        annotations?: Annotation[];
        sessions?: Session[];
      };
      if (data.app !== "AruReader" && data.app !== "Personal eReader") throw new Error("This is not an AruReader backup.");
      setBusyText("Restoring backup…");
      const existing = new Map(booksRef.current.map((b) => [b.id, b]));
      const updates: BookRecord[] = [];
      let skippedBooks = 0;
      for (const item of data.books ?? []) {
        const id = String(item.id ?? "");
        const local = existing.get(id);
        if (!local) {
          skippedBooks++;
          continue;
        }
        let coverBlob = local.coverBlob ?? null;
        const coverData = typeof item.cover === "string" ? item.cover : "";
        if (!coverBlob && coverData.startsWith("data:")) {
          try {
            const [meta, b64] = coverData.split(",");
            const mime = /data:([^;]+)/.exec(meta)?.[1] ?? "image/jpeg";
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            coverBlob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
          } catch {
            /* ignore bad cover data */
          }
        }
        updates.push({
          ...local,
          title: typeof item.title === "string" ? item.title : local.title,
          author: typeof item.author === "string" ? item.author : local.author,
          series: typeof item.series === "string" ? item.series : local.series,
          tags: Array.isArray(item.tags) ? (item.tags as string[]) : local.tags,
          favorite: typeof item.favorite === "boolean" ? item.favorite : local.favorite,
          rating: typeof item.rating === "number" ? item.rating : local.rating,
          manualStatus: item.manualStatus as BookRecord["manualStatus"],
          state: (item.state as BookRecord["state"]) ?? local.state,
          settings: (item.settings as BookRecord["settings"]) ?? local.settings,
          coverBlob,
        });
      }
      for (const u of updates) await dbPutBook(u).catch(() => undefined);
      if (updates.length) {
        setBooks((prev) => prev.map((b) => updates.find((u) => u.id === b.id) ?? b));
      }
      const existingAnn = new Set(annotations.map((a) => a.id));
      const newAnns = (data.annotations ?? []).filter((a) => a && a.id && !existingAnn.has(a.id));
      for (const a of newAnns) await dbPutAnnotation(a).catch(() => undefined);
      if (newAnns.length) setAnnotations((prev) => [...prev, ...newAnns]);
      const existingSess = new Set(sessions.map((x) => x.id));
      const newSess = (data.sessions ?? []).filter((x) => x && x.id && !existingSess.has(x.id));
      for (const x of newSess) await dbAddSession(x).catch(() => undefined);
      if (newSess.length) setSessions((prev) => [...prev, ...newSess]);
      if (data.settings) updateGlobalSettings(data.settings);
      showToast(
        `Backup restored — ${updates.length} books updated, ${newAnns.length} notes, ${newSess.length} sessions${
          skippedBooks ? ` · ${skippedBooks} books aren't in this library (re-import their files)` : ""
        } ✅`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not read that backup file");
    } finally {
      setBusyText(null);
    }
  }

  /* ------------------------------ WebDAV sync --------------------------- */
  async function pushSync(): Promise<void> {
    saveSyncConfig(syncCfg);
    setSyncBusy("push");
    try {
      await webdavPush(syncCfg, buildPayload(books, annotations));
      showToast(`Synced progress & notes to ${syncCfg.url}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Sync failed.");
    } finally {
      setSyncBusy(null);
    }
  }

  async function pullSync(): Promise<void> {
    saveSyncConfig(syncCfg);
    setSyncBusy("pull");
    try {
      const payload = parsePayload(await webdavPull(syncCfg));
      let booksChanged = 0;
      const mergedBooks = books.map((book) => {
        const entry = payload.books[book.id];
        if (!entry) return book;
        const localTs = book.state?.updatedAt ?? 0;
        const remoteTs = entry.state?.updatedAt ?? 0;
        if (entry.state && remoteTs > localTs) {
          booksChanged += 1;
          return { ...book, state: entry.state, settings: entry.settings ?? book.settings };
        }
        if (!book.settings && entry.settings) {
          booksChanged += 1;
          return { ...book, settings: entry.settings };
        }
        return book;
      });
      for (const book of mergedBooks) {
        if (booksChanged > 0 && payload.books[book.id]) await dbPutBook(book);
      }
      const byId = new Map(annotations.map((a) => [a.id, a]));
      let annsAdded = 0;
      for (const remote of payload.annotations) {
        if (!byId.has(remote.id)) annsAdded += 1;
        byId.set(remote.id, remote);
        await dbPutAnnotation(remote);
      }
      setBooks(mergedBooks);
      setAnnotations(Array.from(byId.values()));
      showToast(`Merged from server: ${booksChanged} reading positions, ${annsAdded} new notes/highlights.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Sync failed.");
    } finally {
      setSyncBusy(null);
    }
  }

  /* --------------------------------- stats ------------------------------ */
  const weekly = useMemo(() => {
    const days: Array<{ label: string; seconds: number }> = [];
    const names = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
    for (let i = 6; i >= 0; i--) {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      day.setDate(day.getDate() - i);
      const next = day.getTime() + 86400000;
      const seconds = sessions
        .filter((s) => s.start >= day.getTime() && s.start < next)
        .reduce((sum, s) => sum + s.seconds, 0);
      days.push({ label: names[day.getDay()], seconds });
    }
    return days;
  }, [sessions]);
  const weeklyMax = Math.max(60, ...weekly.map((d) => d.seconds));

  const todaySeconds = useMemo(() => {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const start = day.getTime();
    return sessions.filter((s) => s.start >= start).reduce((sum, s) => sum + s.seconds, 0);
  }, [sessions]);

  const todayPages = useMemo(() => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    return sessions
      .filter((sess) => sess.start >= startOfDay.getTime())
      .reduce((sum, sess) => sum + (sess.pages ?? 0), 0);
  }, [sessions]);

  const heatmap = useMemo(() => {
    const byDay = new Map<number, number>();
    for (const sess of sessions) {
      const d = new Date(sess.start);
      d.setHours(0, 0, 0, 0);
      byDay.set(d.getTime(), (byDay.get(d.getTime()) ?? 0) + sess.seconds);
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const firstDay = new Date(today);
    firstDay.setDate(firstDay.getDate() - 83);
    firstDay.setDate(firstDay.getDate() - firstDay.getDay()); // back to Sunday => 12 full week columns
    const cells: Array<{ date: Date; minutes: number; future: boolean }> = [];
    for (let dnum = 0; dnum < 84; dnum++) {
      const d = new Date(firstDay);
      d.setDate(firstDay.getDate() + dnum);
      cells.push({ date: d, minutes: (byDay.get(d.getTime()) ?? 0) / 60, future: d.getTime() > today.getTime() });
    }
    return cells;
  }, [sessions]);

  const streak = useMemo(() => {
    const days = new Set(
      sessions.map((s) => {
        const d = new Date(s.start);
        d.setHours(0, 0, 0, 0);
        return d.getTime();
      }),
    );
    let count = 0;
    const cursor = new Date();
    cursor.setHours(0, 0, 0, 0);
    if (!days.has(cursor.getTime())) cursor.setDate(cursor.getDate() - 1);
    while (days.has(cursor.getTime())) {
      count += 1;
      cursor.setDate(cursor.getDate() - 1);
    }
    return count;
  }, [sessions]);

  /* ---------------------------- command palette ------------------------- */
  const paletteItems = useMemo<PaletteItem[]>(() => {
    const q = paletteQuery.trim().toLowerCase();
    const bookItems: PaletteItem[] = libraryBooks
      .filter(
        (b) =>
          !q ||
          b.title.toLowerCase().includes(q) ||
          b.author.toLowerCase().includes(q),
      )
      .slice(0, q ? 8 : 5)
      .map((book) => ({
        id: `book-${book.id}`,
        label: book.title,
        hint: `${book.author} · ${Math.round(progressOf(book) * 100)}%`,
        icon: <BookOpen size={16} />,
        run: () => void openBook(book),
      }));
    const actions: PaletteItem[] = [
      { id: "add-files", label: "Add book files…", hint: "Import", icon: <Plus size={16} />, run: () => fileInputRef.current?.click() },
      { id: "add-folder", label: "Add a folder of books…", hint: "Import", icon: <FolderOpen size={16} />, run: () => folderInputRef.current?.click() },
      { id: "go-library", label: "Go to Library", icon: <Library size={16} />, run: () => setView("library") },
      { id: "go-annotations", label: "Go to Annotations", icon: <Highlighter size={16} />, run: () => setView("annotations") },
      { id: "go-stats", label: "Go to Statistics", icon: <Activity size={16} />, run: () => setView("stats") },
      { id: "go-fav", label: "Show favourites", icon: <Star size={16} />, run: () => { if (favPinHash && !favUnlockedRef.current) { openPin("unlock"); return; } setView("library"); setStatusFilter("Fav"); } },
      { id: "go-settings", label: "Go to Settings & sync", icon: <Settings size={16} />, run: () => setView("settings") },
      { id: "export", label: "Export backup JSON", hint: "Data", icon: <Download size={16} />, run: exportBackup },
      { id: "demos", label: "Restore demo books", hint: "Data", icon: <RotateCcw size={16} />, run: () => void restoreDemos() },
    ].filter((a) => !q || a.label.toLowerCase().includes(q));
    return q ? [...bookItems, ...actions] : [...actions, ...bookItems];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paletteQuery, libraryBooks, globalSettings, annotations, sessions, favPinHash]);

  useEffect(() => {
    setPaletteActive(0);
  }, [paletteQuery, paletteOpen]);

  function runPaletteItem(item: PaletteItem): void {
    setPaletteOpen(false);
    item.run();
  }

  const pinLockRemaining = Math.max(0, pinLockUntil - pinNow);
  const pinDots =
    pinMode === "setup"
      ? ["PIN", "Confirm", "Recovery"]
      : pinMode === "change" || pinMode === "recChange"
        ? ["Current", "New", "Confirm"]
        : [];
  const pinDotIndex =
    pinMode === "setup"
      ? pinStep === "confirm"
        ? 1
        : pinStep === "recovery"
          ? 2
          : 0
      : pinStep === "current"
        ? 0
        : pinStep === "new"
          ? 1
          : 2;
  const pinTitle =
    pinMode === "unlock"
      ? "Unlock Favourites"
      : pinMode === "recover"
        ? "Forgot your PIN?"
        : pinMode === "manage"
          ? "Private shelf"
          : pinMode === "remove"
            ? "Remove PIN"
            : pinMode === "recChange"
              ? pinStep === "current"
                ? "Verify it's you"
                : pinStep === "new"
                  ? "New recovery word"
                  : "Confirm recovery word"
              : pinMode === "change"
                ? pinStep === "current"
                  ? "Verify it's you"
                  : pinStep === "new"
                    ? "Choose a new PIN"
                    : "Confirm new PIN"
                : pinStep === "confirm"
                  ? "Confirm your PIN"
                  : pinStep === "recovery"
                    ? "Add a recovery word"
                    : "Create a PIN";
  const pinSubtitle =
    pinMode === "unlock"
      ? "Enter your PIN to open your private shelf."
      : pinMode === "recover"
        ? favRecoveryHash
          ? "Enter the recovery word you chose when setting up the PIN."
          : "No recovery word is set. This lock is local to this device and never encrypts your books — type RESET to remove it; your library stays intact."
        : pinMode === "manage"
          ? "Favourites stay hidden until unlocked."
          : pinMode === "remove"
            ? "Enter your current PIN (or your recovery word) to remove protection."
            : pinMode === "recChange"
              ? pinStep === "current"
                ? favRecoveryHash
                  ? "Enter your current recovery word."
                  : "No recovery word yet — enter your PIN to set one."
                : pinStep === "new"
                  ? "A word or short phrase only you would know."
                  : "Enter it once more to be sure."
              : pinMode === "change"
                ? pinStep === "current"
                  ? "Enter your current PIN — or your recovery word if you've forgotten it."
                  : pinStep === "new"
                    ? "Memorable is good — obvious is not."
                    : "Enter the new PIN once more."
                : pinStep === "confirm"
                  ? "Enter it once more to be sure."
                  : pinStep === "recovery"
                    ? "Optional — if you ever forget the PIN, this word brings the shelf back. Leave empty to skip."
                    : "4+ characters keeps this shelf private.";
  const pinPrimaryLabel =
    pinMode === "unlock"
      ? "Unlock"
      : pinMode === "recover"
        ? favRecoveryHash
          ? "Unlock with recovery word"
          : "Remove lock"
        : pinMode === "remove"
          ? "Remove protection"
          : pinMode === "setup" && pinStep === "recovery"
            ? "Save PIN"
            : pinStep === "confirm"
              ? pinMode === "recChange"
                ? "Save recovery word"
                : "Save PIN"
              : "Continue";

  const discoverCategories = useMemo(
    () => [
      "All",
      ...Array.from(new Set([...DEFAULT_SOURCES, ...customSources].map((x) => x.category))),
    ],
    [customSources],
  );
  const visibleSources = useMemo(() => {
    const q = discoverQuery.trim().toLowerCase();
    return [...customSources, ...DEFAULT_SOURCES].filter((x) => {
      const catOk = discoverCategory === "All" || x.category === discoverCategory;
      const qOk =
        !q ||
        x.name.toLowerCase().includes(q) ||
        x.description.toLowerCase().includes(q) ||
        x.url.toLowerCase().includes(q);
      return catOk && qOk;
    });
  }, [customSources, discoverQuery, discoverCategory]);

  /* -------------------------------- render ------------------------------ */
  const appVars = {
    "--bg": theme.bg,
    "--surface": theme.surface,
    "--text": theme.text,
    "--muted": theme.muted,
    "--accent": theme.accent,
    "--border": theme.border,
  } as React.CSSProperties;

  const readerBookId = reader?.book.id ?? null;
  const readerAnnotations = useMemo(
    () => (readerBookId ? annotations.filter((a) => a.bookId === readerBookId) : []),
    [annotations, readerBookId],
  );

  const viewTitle =
    view === "library" ? "Library" : view === "annotations" ? "Annotations" : view === "stats" ? "Statistics" : view === "discover" ? "Discover" : "Settings";

  /* Open the book menu in a portal at a viewport-clamped fixed position.
     Rendering it inside .cover (overflow:hidden) clipped its left side
     whenever the 248px menu was wider than the card — hence the sliced menu. */
  const openCardMenu = (bookId: string, el: HTMLButtonElement) => {
    const rect = el.getBoundingClientRect();
    const menuW = 248;
    const menuH = 266;
    const left = Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8));
    let top = rect.bottom + 6;
    if (top + menuH > window.innerHeight - 8) top = Math.max(8, rect.top - menuH - 6);
    setCardMenuPos({ top, left });
    setCardMenuId(bookId);
  };

  const renderBookMenu = (book: BookRecord) =>
    createPortal(
    <div
      className="card-menu"
      role="menu"
      data-card-menu="1"
      style={{
        ...(appVars as CSSProperties),
        position: "fixed",
        top: cardMenuPos?.top ?? 80,
        left: cardMenuPos?.left ?? 80,
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <button type="button" className="card-menu-item" onClick={() => void openBook(book)}>
        <BookOpen size={15} /> Open book
      </button>
      <button
        type="button"
        className="card-menu-item"
        onClick={() => {
          setCardMenuId(null);
          setEditing(book);
        }}
      >
        <Pencil size={15} /> Edit details & cover
      </button>
      <button type="button" className="card-menu-item" onClick={() => void fetchDetailsForBook(book)}>
        <Globe size={15} /> Fetch cover & details
      </button>
      <button type="button" className="card-menu-item" onClick={() => void toggleFinished(book)}>
        <Check size={15} /> {statusOf(book) === "Finished" ? "Mark as unread" : "Mark as finished"}
      </button>
      <button
        type="button"
        className="card-menu-item"
        onClick={() => {
          setCardMenuId(null);
          void toggleFavorite(book);
        }}
      >
        <Star size={15} fill={book.favorite ? "currentColor" : "none"} /> {book.favorite ? "Remove from favourites" : "Add to favourites"}
      </button>
      <div className="card-menu-sep" />
      <button
        type="button"
        className="card-menu-item danger"
        onClick={() => {
          setCardMenuId(null);
          setConfirmDelete(book);
        }}
      >
        <Trash2 size={15} /> Remove from library
      </button>
    </div>,
      document.body,
    );

  return (
    <div
      className={`app${reduceMotion ? " rm" : ""}`}
      style={appVars}
      onDragEnter={(e) => {
        e.preventDefault();
        dragCounterRef.current += 1;
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        dragCounterRef.current -= 1;
        if (dragCounterRef.current <= 0) setDragOver(false);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        dragCounterRef.current = 0;
        setDragOver(false);
        void handleFiles(e.dataTransfer.files);
      }}
    >
      <input
        ref={fileInputRef}
        hidden
        type="file"
        multiple
        accept=".epub,.kepub,.pdf,.fb2,.fbz,.cbz,.docx,.txt,.md,.markdown,.html,.htm,.mht,.mhtml,.rtf,.mobi,.azw,.azw3,.kf8,.azw4,.prc,.chm,.djvu,.cbr,.zip"
        onChange={(e) => {
          if (e.target.files) void handleFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={(el) => {
          folderInputRef.current = el;
          el?.setAttribute("webkitdirectory", "");
        }}
        hidden
        type="file"
        multiple
        aria-label="Add a folder of books"
        onChange={(e) => {
          if (e.target.files) void handleFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <BookOpen size={19} />
          </span>
          <span>
            <strong>AruReader</strong>
            <small>local-first reading studio</small>
          </span>
        </div>

        <nav className="nav" aria-label="Primary">
          <button type="button" className={`nav-item${view === "library" ? " active" : ""}`} onClick={() => setView("library")}>
            <Library size={17} /> Library
            <span className="nav-count">{books.length}</span>
          </button>
          <button type="button" className={`nav-item${view === "annotations" ? " active" : ""}`} onClick={() => setView("annotations")}>
            <Highlighter size={17} /> Annotations
            <span className="nav-count">{visibleAnnotations.length}</span>
          </button>
          <button type="button" className={`nav-item${view === "stats" ? " active" : ""}`} onClick={() => setView("stats")}>
            <Activity size={17} /> Statistics
          </button>
          <button type="button" className={`nav-item${view === "discover" ? " active" : ""}`} onClick={() => setView("discover")}>
            <Compass size={17} /> Discover
          </button>
          <button type="button" className={`nav-item${view === "settings" ? " active" : ""}`} onClick={() => setView("settings")}>
            <Settings size={17} /> Settings & sync
          </button>
        </nav>

        <button
          type="button"
          className="palette-hint"
          onClick={() => {
            setPaletteOpen(true);
            setPaletteQuery("");
            setPaletteActive(0);
          }}
        >
          <Command size={15} />
          <span>Quick actions</span>
          <kbd>Ctrl K</kbd>
        </button>

        <div className="sidebar-card">
          <p className="sidebar-card-title">On this device</p>
          <p className="small muted">
            {books.length} books · {(librarySize / 1048576).toFixed(1)} MB
            <br />
            {fmtDuration(totalSeconds)} read · {visibleAnnotations.length} annotations
          </p>
          <p className="small muted sidebar-goal">
            <Flame size={13} className="sidebar-flame" /> {streak} day streak · today {Math.round(todaySeconds / 60)}/{goalMinutes}m
            {pagesGoal > 0 ? ` · ${todayPages}/${pagesGoal} pages` : ""}
          </p>
          <div className="goal-bar sidebar-goalbar" aria-hidden="true">
            <span style={{ width: `${Math.min(100, (todaySeconds / 60 / Math.max(1, goalMinutes)) * 100)}%` }} />
          </div>
          <p className="small muted sidebar-theme">{theme.label} theme · no account, no server</p>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{viewTitle}</h1>
            <p className="muted">
              {view === "library"
                ? `${books.length} books · drop files anywhere to import`
                : view === "annotations"
                  ? "Every highlight, note and bookmark — click to jump back to the passage"
                  : view === "stats"
                    ? "Your reading time, streaks and finished books"
                    : "Display defaults, WebDAV sync and library data"}
            </p>
          </div>

          <div className="topbar-actions">
            {view === "library" && (
              <div className="search-wrap">
                <Search size={16} className="search-icon" />
                <input
                  ref={searchRef}
                  className="search"
                  type="search"
                  placeholder="Search books, authors, tags…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Search library"
                />
                <kbd className="search-kbd">/</kbd>
              </div>
            )}

            <div className="import-wrap" data-import-menu="1">
              <button
                type="button"
                className="primary-btn"
                onClick={() => setImportOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={importOpen}
              >
                <Plus size={16} /> Import
                <ChevronDown size={15} className={`chev${importOpen ? " open" : ""}`} />
              </button>
              {importOpen && (
                <div className="import-menu" role="menu">
                  <button
                    type="button"
                    className="card-menu-item"
                    onClick={() => {
                      setImportOpen(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    <BookOpen size={15} />
                    <span>
                      <strong>Add book files</strong>
                      <small>EPUB, PDF, FB2, CBZ, DOCX, TXT, MD, HTML, RTF…</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="card-menu-item"
                    onClick={() => {
                      setImportOpen(false);
                      folderInputRef.current?.click();
                    }}
                  >
                    <FolderOpen size={15} />
                    <span>
                      <strong>Add a folder</strong>
                      <small>Recursively import a books folder</small>
                    </span>
                  </button>
                  <form
                    className="import-url-row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void importFromUrl();
                    }}
                  >
                    <Link2 size={15} />
                    <input
                      value={importUrl}
                      onChange={(e) => setImportUrl(e.target.value)}
                      placeholder="Paste a book link (https://…)…"
                      aria-label="Book download link"
                      type="url"
                    />
                    <button type="submit" className="primary-btn" disabled={!importUrl.trim()}>
                      Add
                    </button>
                  </form>
                  <div className="card-menu-sep" />
                  <button
                    type="button"
                    className="card-menu-item"
                    onClick={() => {
                      setImportOpen(false);
                      void restoreDemos();
                    }}
                  >
                    <RotateCcw size={15} />
                    <span>
                      <strong>Restore demo books</strong>
                      <small>Two sample books to explore with</small>
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {view === "library" && (
          <>
            {continueBooks.length > 0 && (
              <section aria-labelledby="continue-heading">
                <h2 id="continue-heading" className="section-title">Continue Reading</h2>
                <div className="continue-row">
                  {continueBooks.map((book) => (
                    <button
                      key={book.id}
                      type="button"
                      className="continue-card"
                      onClick={() => void openBook(book)}
                    >
                      <span className="continue-cover" style={{ background: book.gradient }}>
                        {coverUrls[book.id] ? <img src={coverUrls[book.id]} alt="" /> : <BookOpen size={20} />}
                      </span>
                      <span className="continue-meta">
                        <strong>{book.title}</strong>
                        <span className="muted small">{book.author}</span>
                        <span className="continue-progress">
                          <span className="progress thin">
                            <span style={{ width: `${progressOf(book) * 100}%` }} />
                          </span>
                          <span className="muted small">
                            {Math.round(progressOf(book) * 100)}%
                            {book.state
                              ? ` · ${new Date(book.state.updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
                              : ""}
                          </span>
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {newBooks.length > 0 && (
              <section aria-labelledby="new-heading">
                <h2 id="new-heading" className="section-title">New in your library</h2>
                <div className="continue-row">
                  {newBooks.map((book) => (
                    <button
                      key={book.id}
                      type="button"
                      className="continue-card"
                      onClick={() => void openBook(book)}
                    >
                      <span className="continue-cover" style={{ background: book.gradient }}>
                        {coverUrls[book.id] ? <img src={coverUrls[book.id]} alt="" /> : <BookOpen size={20} />}
                      </span>
                      <span className="continue-meta">
                        <strong>{book.title}</strong>
                        <span className="muted small">
                          {book.author} · {book.format}
                          {book.rating ? ` · Rated ${book.rating}/5` : ""}
                        </span>
                        <span className="muted small">
                          Added{" "}
                          {new Date(book.addedAt).toLocaleDateString(undefined, {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            <div className="toolbar">
              <div className="chips" role="group" aria-label="Filter by status">
                {(["All", "Reading", "Unread", "Finished", "Fav", "Convert", "Trash"] as StatusFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`chip${statusFilter === f && smartShelf === null ? " active" : ""}`}
                    aria-pressed={statusFilter === f && smartShelf === null}
                    onClick={() => {
                      if (f === "Fav" && favPinHash && !favUnlocked) {
                        openPin("unlock");
                        return;
                      }
                      setStatusFilter(f);
                      setSmartShelf(null);
                    }}
                  >
                    {f === "Fav" ? (
                      <>
                        <Star size={13} fill={statusFilter === f ? "currentColor" : "none"} /> Favourites
                        {favPinHash &&
                          (favUnlocked ? <Unlock size={11} /> : <Lock size={11} />)}
                      </>
                    ) : f === "Convert" ? (
                      "Needs conversion"
                    ) : f === "Trash" ? (
                      <>Trash{trashedBooks.length > 0 ? ` (${trashedBooks.length})` : ""}</>
                    ) : (
                      f
                    )}
                  </button>
                ))}
              </div>
              {statusFilter !== "Trash" && (
                <div className="chips smart-chips" role="group" aria-label="Smart shelves">
                  <span className="muted small smart-label">Smart shelves</span>
                  {SMART_SHELF_DEFS.map((sh) => (
                    <button
                      key={sh.id}
                      type="button"
                      className={`chip smart${smartShelf === sh.id ? " active" : ""}`}
                      aria-pressed={smartShelf === sh.id}
                      onClick={() => {
                        setSmartShelf(smartShelf === sh.id ? null : sh.id);
                        setStatusFilter("All");
                      }}
                    >
                      {sh.label} <span className="chip-count">{smartCounts[sh.id]}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="toolbar-right">
                <span className="muted small toolbar-count">
                  {visibleBooks.length} of {libraryBooks.length}
                </span>
                <select value={formatFilter} onChange={(e) => setFormatFilter(e.target.value)} aria-label="Filter by format">
                  {formats.map((f) => (
                    <option key={f} value={f}>
                      {f === "All" ? "All formats" : f}
                    </option>
                  ))}
                </select>
                {allTags.length > 0 && (
                  <select value={tagFilter} onChange={(e) => setTagFilter(e.target.value)} aria-label="Filter by tag">
                    <option value="All">All tags</option>
                    {allTags.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                )}
                {allSeries.length > 0 && (
                  <select value={seriesFilter} onChange={(e) => setSeriesFilter(e.target.value)} aria-label="Filter by series">
                    <option value="All">All series</option>
                    {allSeries.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                )}
                {allAuthors.length > 1 && (
                  <select value={authorFilter} onChange={(e) => setAuthorFilter(e.target.value)} aria-label="Filter by author">
                    <option value="All">All authors</option>
                    {allAuthors.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                )}
                {allShelves.length > 0 && (
                  <select value={shelfFilter} onChange={(e) => setShelfFilter(e.target.value)} aria-label="Filter by shelf">
                    <option value="All">All shelves</option>
                    {allShelves.map((sh) => (
                      <option key={sh} value={sh}>
                        {sh}
                      </option>
                    ))}
                  </select>
                )}
                <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort books">
                  <option value="recent">Recently read</option>
                  <option value="fav">Favourites first</option>
                  <option value="title">Title A–Z</option>
                  <option value="author">Author</option>
                  <option value="progress">Progress</option>
                  <option value="added">Date added</option>
                  <option value="size">Largest first</option>
                  <option value="rated">Highest rated</option>
                </select>
                <button
                  type="button"
                  className="ghost-btn small-btn"
                  onClick={() => openPin(favPinHash ? "manage" : "setup")}
                  aria-label={favPinHash ? "Favourites shelf PIN settings" : "Set a PIN for the Favourites shelf"}
                  title={favPinHash ? "Private shelf PIN" : "Protect Favourites with a PIN"}
                >
                  {favPinHash && favUnlocked ? <Unlock size={14} /> : <Lock size={14} />}
                </button>
                <div className="view-toggle" role="group" aria-label="Library view">
                  <button type="button" className={!listView ? "active" : ""} onClick={() => setListView(false)} aria-label="Grid view">
                    <LayoutGrid size={16} />
                  </button>
                  <button type="button" className={listView ? "active" : ""} onClick={() => setListView(true)} aria-label="List view">
                    <List size={16} />
                  </button>
                </div>
              </div>
            </div>

            {loaded && books.length === 0 ? (
              <div className="empty-hero">
                <span className="empty-icon">
                  <Upload size={26} />
                </span>
                <h2>Your library is empty</h2>
                <p className="muted">
                  Drop book files anywhere on this window, or import a whole folder.
                  EPUB, PDF, FB2, CBZ, DOCX, TXT, Markdown, HTML and RTF open instantly —
                  with themes, highlights and exact position memory.
                </p>
                <div className="empty-actions">
                  <button type="button" className="primary-btn" onClick={() => fileInputRef.current?.click()}>
                    <Plus size={16} /> Add books
                  </button>
                  <button type="button" className="ghost-btn" onClick={() => folderInputRef.current?.click()}>
                    <FolderOpen size={15} /> Add folder
                  </button>
                  <button type="button" className="ghost-btn" onClick={() => void restoreDemos()}>
                    <RotateCcw size={15} /> Restore demo books
                  </button>
                </div>
              </div>
            ) : (
              <>
              {statusFilter === "Trash" && (
              <section aria-label="Trash" className="trash-section">
                {trashedBooks.length === 0 ? (
                  <p className="muted empty-note">Trash is empty — deleted books wait here until you remove them forever.</p>
                ) : (
                  <>
                    <div className="ann-toolbar">
                      <span className="muted small">{trashedBooks.length} book{trashedBooks.length === 1 ? "" : "s"} in trash</span>
                      <button type="button" className="ghost-btn small-btn danger-hover" onClick={() => void emptyTrash()}>
                        Empty trash
                      </button>
                    </div>
                    {visibleBooks.map((book) => (
                      <div key={book.id} className="trash-row">
                        <span className="continue-cover mini" style={{ background: book.gradient }}>
                          {coverUrls[book.id] ? <img src={coverUrls[book.id]} alt="" /> : <BookOpen size={15} />}
                        </span>
                        <span className="ann-body grow">
                          <span className="ann-text">{book.title}</span>
                          <span className="muted small">
                            {book.format} · deleted {book.deletedAt ? new Date(book.deletedAt).toLocaleDateString() : ""}
                          </span>
                        </span>
                        <button type="button" className="ghost-btn small-btn" onClick={() => void restoreBook(book)}>
                          Restore
                        </button>
                        <button type="button" className="ghost-btn small-btn danger-hover" onClick={() => void deleteForever(book)}>
                          Delete forever
                        </button>
                      </div>
                    ))}
                  </>
                )}
              </section>
            )}
            <section ref={booksSectionRef} className={`books ${listView ? "list" : "grid"}`} aria-label="Books">
                {gridBooksInfo.topPad > 0 && (
                  <div className="grid-spacer" style={{ height: gridBooksInfo.topPad }} aria-hidden="true" />
                )}
                {gridBooksInfo.books.map((book, i) => {
                  const status = statusOf(book);
                  const progress = progressOf(book);
                  const menuOpen = cardMenuId === book.id;
                  return (
                    <article
                      key={book.id}
                      className={`book-card${menuOpen ? " menu-open" : ""}`}
                      style={{ animationDelay: `${Math.min(i, 12) * 35}ms` }}
                      onClick={() => void openBook(book)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void openBook(book);
                      }}
                      tabIndex={0}
                      role="button"
                      aria-label={`Open ${book.title}`}
                    >
                      <div className="cover" style={{ background: book.gradient }}>
                        {coverUrls[book.id] ? (
                          <img className="cover-img" src={coverUrls[book.id]} alt="" />
                        ) : (
                          <>
                            <span className="cover-title">{book.title}</span>
                            <span className="cover-author">{book.author}</span>
                            <span className="cover-rule" aria-hidden="true" />
                          </>
                        )}
                        <span className="cover-format">{book.format}</span>
                        {book.needsConversion && <span className="cover-badge">Convert needed</span>}
                        <span className={`cover-status status-pill-${status.toLowerCase()}`}>
                          {status === "Finished" ? "Finished" : status === "Reading" ? `${Math.round(progress * 100)}%` : "Unread"}
                        </span>
                        <button
                          type="button"
                          className={`cover-star${book.favorite ? " fav" : ""}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void toggleFavorite(book);
                          }}
                          aria-label={book.favorite ? `Remove ${book.title} from favourites` : `Add ${book.title} to favourites`}
                          aria-pressed={!!book.favorite}
                          title={book.favorite ? "Favourited — tap to remove" : "Add to favourites"}
                        >
                          <Star size={16} fill={book.favorite ? "currentColor" : "none"} />
                        </button>
                        <div className="cover-menu-anchor" data-card-menu="1">
                          <button
                            type="button"
                            className="cover-menu-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (menuOpen) setCardMenuId(null);
                              else openCardMenu(book.id, e.currentTarget);
                            }}
                            aria-label={`Options for ${book.title}`}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                          >
                            <MoreVertical size={17} />
                          </button>
                          {menuOpen && renderBookMenu(book)}
                        </div>
                      </div>
                      <div className="book-meta">
                        <h3>{book.title}</h3>
                        <p className="muted small clamp-1">
                          {book.author}
                          {book.series ? ` · ${book.series}` : ""}
                        </p>
                        {book.rating ? (
                          <p className="card-rating" aria-label={`Rated ${book.rating} of 5`}>
                            {"★".repeat(book.rating)}
                            <span className="card-rating-empty">{"★".repeat(5 - book.rating)}</span>
                          </p>
                        ) : null}
                        <p className="muted small">
                          {book.pageCount
                            ? `${book.format} · ${book.pageCount} ${book.kind === "images" ? "pages" : "sections"}`
                            : book.format}
                        </p>
                        {book.tags.length > 0 && (
                          <div className="tag-row">
                            {book.tags.slice(0, 2).map((tag) => (
                              <span key={tag} className="tag-chip">{tag}</span>
                            ))}
                            {book.tags.length > 2 && <span className="tag-chip">+{book.tags.length - 2}</span>}
                          </div>
                        )}
                      </div>
                      {progress > 0.005 && (
                        <div className="book-progress" aria-hidden="true">
                          <span style={{ width: `${Math.min(100, progress * 100)}%` }} />
                        </div>
                      )}
                    </article>
                  );
                })}
                {gridBooksInfo.bottomPad > 0 && (
                  <div className="grid-spacer" style={{ height: gridBooksInfo.bottomPad }} aria-hidden="true" />
                )}
                {visibleBooks.length === 0 && books.length > 0 && (
                  <p className="muted empty-note">No books match this search and these filters.</p>
                )}
              </section>
              </>
            )}
          </>
        )}

        {view === "annotations" && (
          <section aria-label="All annotations">
            {visibleAnnotations.length > 0 && (
              <div className="ann-toolbar">
                <span className="muted small">{visibleAnnotations.length} saved passages across your library</span>
                <button type="button" className="ghost-btn small-btn" onClick={() => void copyAllAnnotations()}>
                  <Copy size={14} /> Copy all as Markdown
                </button>
              </div>
            )}
            {visibleAnnotations.length === 0 ? (
              <div className="empty-hero">
                <span className="empty-icon">
                  <Highlighter size={24} />
                </span>
                <h2>No highlights yet</h2>
                <p className="muted">
                  Open a book, select any passage, and highlight it, note it, or bookmark it.
                  Everything gathers here — click any item to return to the exact passage.
                </p>
                <button type="button" className="primary-btn" onClick={() => setView("library")}>
                  <BookOpen size={15} /> Go to library
                </button>
              </div>
            ) : (
              Array.from(new Set(visibleAnnotations.map((a) => a.bookId))).map((bookId) => {
                const book = books.find((b) => b.id === bookId);
                const items = annotations
                  .filter((a) => a.bookId === bookId)
                  .sort((a, b) => a.createdAt - b.createdAt);
                if (!book) return null;
                return (
                  <div key={bookId} className="ann-group">
                    <div className="ann-group-head">
                      <span className="continue-cover mini" style={{ background: book.gradient }}>
                        {coverUrls[book.id] ? <img src={coverUrls[book.id]} alt="" /> : <BookOpen size={15} />}
                      </span>
                      <span className="ann-group-titles">
                        <strong>{book.title}</strong>
                        <span className="muted small">{book.author} · {items.length} annotations</span>
                      </span>
                      <button
                        type="button"
                        className="ghost-btn small-btn"
                        disabled={!book.blob}
                        title={book.blob ? "Download this book with your highlights and notes inside it" : "This book's file isn't stored on this device"}
                        onClick={() => void startAnnotatedDownload(book)}
                      >
                        <Download size={13} /> Annotated book
                      </button>
                      <button type="button" className="ghost-btn small-btn" onClick={() => void openBook(book)}>
                        Open book
                      </button>
                    </div>
                    {items.map((ann) => {
                      const where = ann.pageLabel ?? (ann.pageRect ? `Page ${ann.sectionIndex + 1}` : "");
                      const titleLine =
                        where && ann.sectionTitle && !ann.sectionTitle.startsWith(where)
                          ? `${where} · ${ann.sectionTitle}`
                          : ann.sectionTitle || where;
                      return (
                        <div key={ann.id} className="ann-row">
                          <button
                            type="button"
                            className="ann-item"
                            style={{ borderLeftColor: ann.kind === "bookmark" ? "var(--accent)" : ann.color }}
                            onClick={() =>
                              void openBook(book, { sectionIndex: ann.sectionIndex, charOffset: ann.start, annId: ann.id })
                            }
                          >
                            <span className="ann-kind">
                              {ann.kind === "bookmark" ? <Bookmark size={13} /> : ann.kind === "note" ? <StickyNote size={13} /> : <Highlighter size={13} />}
                              {ann.kind}
                            </span>
                            <span className="ann-body">
                              <span className="ann-text">“{ann.text}”</span>
                              {ann.note && <span className="ann-note">“{ann.note}”</span>}
                              <span className="muted small">
                                {titleLine} · {new Date(ann.createdAt).toLocaleDateString()}
                              </span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="ann-del"
                            aria-label={ann.kind === "bookmark" ? "Remove bookmark" : "Delete annotation"}
                            title={ann.kind === "bookmark" ? "Remove bookmark" : "Delete annotation"}
                            onClick={() => void handleDeleteAnnotation(ann.id)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}
          </section>
        )}

        {view === "stats" && (
          <section aria-label="Reading statistics">
            <div className="stat-cards">
              <div className="stat-card">
                <Clock size={20} />
                <strong>{fmtDuration(totalSeconds)}</strong>
                <span>total reading time</span>
              </div>
              <div className="stat-card">
                <BookOpen size={20} />
                <strong>{libraryBooks.filter((b) => statusOf(b) === "Finished").length}</strong>
                <span>books finished</span>
              </div>
              <div className="stat-card">
                <Highlighter size={20} />
                <strong>{visibleAnnotations.length}</strong>
                <span>highlights &amp; notes</span>
              </div>
              <div className="stat-card">
                <Activity size={20} />
                <strong>
                  {streak} day{streak === 1 ? "" : "s"}
                </strong>
                <span>reading streak</span>
              </div>
              <div className="stat-card">
                <Star size={20} />
                <strong>{libraryBooks.filter((b) => b.favorite).length}</strong>
                <span>favourite books</span>
              </div>
              <div className="stat-card">
                <Library size={20} />
                <strong>{books.length}</strong>
                <span>books in library · {(librarySize / 1048576).toFixed(1)} MB</span>
              </div>
              <div className="stat-card">
                <Target size={20} />
                <strong>
                  {Math.round(todaySeconds / 60)}m{" "}
                  <span className="goal-of">of {goalMinutes}m daily goal</span>
                </strong>
                <div className="goal-bar" aria-hidden="true">
                  <span
                    style={{
                      width: `${Math.min(100, (todaySeconds / 60 / Math.max(1, goalMinutes)) * 100)}%`,
                    }}
                  />
                </div>
                <span>
                  {todaySeconds / 60 >= goalMinutes ? "goal reached today 🎉" : "read today after your goal — keep going"}
                </span>
              </div>
            </div>

            <h2 className="section-title">Last 7 days</h2>
            <div className="week-chart" role="img" aria-label="Reading minutes per day for the last seven days">
              {weekly.map((day, i) => (
                <div key={i} className="week-col">
                  <span className="week-value">{day.seconds >= 60 ? fmtDuration(day.seconds) : ""}</span>
                  <div className="week-bar-wrap">
                    <div
                      className="week-bar"
                      style={{ height: `${Math.max(3, (day.seconds / weeklyMax) * 100)}%` }}
                    />
                  </div>
                  <span className="muted small">{day.label}</span>
                </div>
              ))}
            </div>

            <h2 className="section-title">Last 12 weeks</h2>
            <div className="heatmap" role="img" aria-label="Reading heatmap for the last twelve weeks">
              {heatmap.map((cell, idx) => {
                const frac = cell.minutes / Math.max(1, goalMinutes);
                const lvl = cell.future ? -1 : cell.minutes <= 0 ? 0 : frac < 0.25 ? 1 : frac < 0.6 ? 2 : frac < 1 ? 3 : 4;
                return (
                  <span
                    key={idx}
                    className={`heat-cell${lvl < 0 ? " future" : ` lvl-${lvl}`}`}
                    title={`${cell.date.toLocaleDateString()} · ${Math.round(cell.minutes)} min`}
                  />
                );
              })}
            </div>
            <p className="muted small">Darker = closer to (or beyond) your {goalMinutes}m daily goal. Hover a square for that day's total.</p>

            <div className="goal-row">
              <span className="muted small">Daily goal</span>
              <input
                type="number"
                min={1}
                max={600}
                value={goalMinutes}
                onChange={(e) => setGoal(Number(e.target.value))}
                aria-label="Daily reading goal in minutes"
              />
              <span className="muted small">minutes a day ·</span>
              <input
                type="number"
                min={0}
                max={1000}
                value={pagesGoal}
                onChange={(e) => setPagesGoal(Number(e.target.value))}
                aria-label="Daily pages goal (0 means off)"
              />
              <span className="muted small">
                pages a day (0 = off) — small steps, every day 📚
                {pagesGoal > 0 ? ` · today: ${todayPages}/${pagesGoal} pages` : ` · today: ${todayPages} pages turned`}
              </span>
            </div>

            <h2 className="section-title">Currently reading</h2>
            {continueBooks.length === 0 ? (
              <p className="muted">Nothing in progress — open a book to begin.</p>
            ) : (
              continueBooks.map((book) => (
                <button
                  key={book.id}
                  type="button"
                  className="ann-item plain-row"
                  onClick={() => void openBook(book)}
                >
                  <span className="continue-cover mini" style={{ background: book.gradient }}>
                    {coverUrls[book.id] ? <img src={coverUrls[book.id]} alt="" /> : <BookOpen size={15} />}
                  </span>
                  <span className="ann-body grow">
                    <span className="ann-text">{book.title}</span>
                    <span className="muted small">
                      {book.author} · last read{" "}
                      {book.state ? new Date(book.state.updatedAt).toLocaleDateString() : ""}
                    </span>
                  </span>
                  <span className="row-progress">
                    <span className="progress thin">
                      <span style={{ width: `${progressOf(book) * 100}%` }} />
                    </span>
                    <span className="muted small">{Math.round(progressOf(book) * 100)}%</span>
                  </span>
                </button>
              ))
            )}
          </section>
        )}

        {view === "discover" && (
          <section aria-label="Discover free books">
            <div className="discover-head">
              <div>
                <h2 className="section-title">Discover free books</h2>
                <p className="muted small">
                  Trusted sources for free ebooks & comics from around the world. Visit a site to browse
                  and download — or paste a direct file link below to import it straight into your library.
                </p>
              </div>
              <input
                className="discover-search"
                value={discoverQuery}
                onChange={(e) => setDiscoverQuery(e.target.value)}
                placeholder="Search sources…"
                aria-label="Search book sources"
              />
            </div>
            <div className="chips" role="group" aria-label="Filter sources by category">
              {discoverCategories.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`chip${discoverCategory === c ? " active" : ""}`}
                  aria-pressed={discoverCategory === c}
                  onClick={() => setDiscoverCategory(c)}
                >
                  {c}
                </button>
              ))}
            </div>

            <form
              className="discover-addbook"
              onSubmit={(e) => {
                e.preventDefault();
                void importFreeBook();
              }}
            >
              <h3>Add a free book by link</h3>
              <div className="discover-addbook-row">
                <input
                  type="url"
                  value={freeUrl}
                  onChange={(e) => setFreeUrl(e.target.value)}
                  placeholder="Book file link (https://…/book.epub)"
                  aria-label="Book file URL"
                />
                <input
                  value={freeTitle}
                  onChange={(e) => setFreeTitle(e.target.value)}
                  placeholder="Title (optional)"
                  aria-label="Book title (optional)"
                />
                <button type="submit" className="primary-btn" disabled={!freeUrl.trim()}>
                  <Download size={15} /> Download & import
                </button>
              </div>
              <p className="muted small">
                Direct file links work best (EPUB, PDF, MOBI, CBZ…). If a site blocks direct downloads,
                grab the file there and use Import in the library instead.
              </p>
            </form>

            <div className="discover-grid">
              {visibleSources.map((src) => (
                <article key={src.id} className="source-card">
                  <div className="source-top">
                    <h3>{src.name}</h3>
                    {src.custom && <span className="source-mine">Yours</span>}
                  </div>
                  <p className="source-url">{src.url.replace(/^https?:\/\//, "")}</p>
                  <p className="muted small source-desc">{src.description}</p>
                  <div className="source-foot">
                    <span className="tag-chip">{src.category}</span>
                    <span className="source-actions">
                      <button type="button" className="ghost-btn small-btn source-link" onClick={() => void openExternal(src.url)}>
                        Visit site <ExternalLink size={13} />
                      </button>
                      <button type="button" className="ghost-btn small-btn" onClick={() => void copyLink(src.url)}>
                        <Copy size={13} /> Copy link
                      </button>
                      {src.custom && (
                        <button
                          type="button"
                          className="ghost-btn small-btn danger-hover"
                          onClick={() => deleteSource(src.id)}
                          aria-label={`Remove ${src.name}`}
                          title="Remove source"
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </span>
                  </div>
                </article>
              ))}
              {visibleSources.length === 0 && (
                <p className="muted">No sources match — try another search, or add your own below.</p>
              )}
            </div>

            <form className="discover-addsource" onSubmit={addSource}>
              <h3>Add your own source</h3>
              <div className="discover-addsource-row">
                <input
                  value={srcName}
                  onChange={(e) => setSrcName(e.target.value)}
                  placeholder="Site name"
                  aria-label="Source name"
                  required
                />
                <input
                  value={srcUrl}
                  onChange={(e) => setSrcUrl(e.target.value)}
                  placeholder="https://your-library.example.org"
                  aria-label="Source URL"
                  required
                />
                <select value={srcCategory} onChange={(e) => setSrcCategory(e.target.value)} aria-label="Source category">
                  {DISCOVER_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="discover-addsource-row">
                <input
                  value={srcDesc}
                  onChange={(e) => setSrcDesc(e.target.value)}
                  placeholder="Short description (optional)"
                  aria-label="Source description"
                />
                <button type="submit" className="primary-btn" disabled={!srcName.trim() || !srcUrl.trim()}>
                  <Plus size={15} /> Add source
                </button>
              </div>
              <p className="muted small">Your sources are saved on this device and sit right beside the built-in library.</p>
            </form>

            <div className="opds-box">
              <h3>Browse OPDS catalogs in-app</h3>
              <p className="muted small">
                OPDS is the open standard behind most ebook stores. Pick a catalog to browse its shelves
                right here and import books straight into your library. Some catalogs block in-app
                browsing (CORS) — then use their website card above instead.
              </p>
              <div className="opds-catalog-row">
                {opdsCatalogs.map((cat) => (
                  <span key={cat.id} className="opds-cat-chip">
                    <button type="button" className="ghost-btn small-btn" onClick={() => void loadOpds(cat.url)}>
                      {cat.name}
                    </button>
                    {cat.custom && (
                      <button
                        type="button"
                        className="mini-btn"
                        aria-label={`Remove catalog ${cat.name}`}
                        title="Remove catalog"
                        onClick={() => persistOpdsCatalogs(opdsCatalogs.filter((c) => c.id !== cat.id))}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {opdsBusy && <p className="muted small">Loading catalog…</p>}
              {opdsError && <p className="pin-error opds-error">{opdsError}</p>}
              {opdsFeed && !opdsBusy && (
                <div className="opds-feed">
                  <div className="opds-feed-head">
                    <strong>{opdsFeed.title}</strong>
                    <span className="opds-feed-actions">
                      {opdsFeed.searchTemplate && (
                        <form className="opds-search" onSubmit={(e) => void opdsSearchSubmit(e)}>
                          <input
                            value={opdsQuery}
                            onChange={(e) => setOpdsQuery(e.target.value)}
                            placeholder="Search this catalog…"
                            aria-label="Search catalog"
                          />
                          <button type="submit" className="ghost-btn small-btn">
                            Search
                          </button>
                        </form>
                      )}
                      {opdsHistory.length > 1 && (
                        <button type="button" className="ghost-btn small-btn" onClick={() => void opdsGoBack()}>
                          ← Back
                        </button>
                      )}
                      {opdsFeed.nextUrl && (
                        <button
                          type="button"
                          className="ghost-btn small-btn"
                          onClick={() => void loadOpds(opdsFeed.nextUrl as string)}
                        >
                          Next →
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="opds-entries">
                    {opdsFeed.entries.map((entry, i) => (
                      <div key={`${entry.title}-${i}`} className="opds-entry">
                        <div className="ann-body grow">
                          <span className="ann-text">{entry.title}</span>
                          <span className="muted small">
                            {entry.author ? `${entry.author} · ` : ""}
                            {entry.downloadType
                              ? entry.downloadType.replace("application/", "")
                              : entry.catalogUrl
                                ? "Shelf / category"
                                : ""}
                          </span>
                          {entry.summary && <span className="muted small opds-summary">{entry.summary}</span>}
                        </div>
                        {entry.downloadUrl ? (
                          <button
                            type="button"
                            className="ghost-btn small-btn"
                            onClick={() => void importFromUrl(entry.downloadUrl as string, entry.title)}
                          >
                            <Download size={13} /> Download
                          </button>
                        ) : entry.catalogUrl ? (
                          <button
                            type="button"
                            className="ghost-btn small-btn"
                            onClick={() => void loadOpds(entry.catalogUrl as string)}
                          >
                            Browse →
                          </button>
                        ) : null}
                      </div>
                    ))}
                    {opdsFeed.entries.length === 0 && <p className="muted small">This shelf is empty.</p>}
                  </div>
                </div>
              )}
              {dlJobs.length > 0 && (
                <div className="dl-panel" aria-label="Download queue">
                  <div className="dl-panel-head">
                    <strong>Download queue</strong>
                    <span className="muted small">Background downloads — you can keep browsing or reading.</span>
                    <button
                      type="button"
                      className="ghost-btn small-btn"
                      onClick={() =>
                        setDlJobs((prev) =>
                          prev.filter(
                            (job) => job.status === "queued" || job.status === "downloading" || job.status === "processing",
                          ),
                        )
                      }
                    >
                      Clear finished
                    </button>
                  </div>
                  {dlJobs.map((job) => (
                    <div key={job.id} className="dl-job">
                      <span className="dl-job-icon">
                        {job.status === "done" ? (
                          <Check size={15} />
                        ) : job.status === "error" ? (
                          <X size={15} />
                        ) : (
                          <Download size={15} className={job.status === "downloading" ? "dl-spin" : undefined} />
                        )}
                      </span>
                      <span className="ann-body grow">
                        <span className="ann-text">{job.title}</span>
                        <span className="muted small">
                          {job.status === "queued" && "Queued…"}
                          {job.status === "downloading" &&
                            (job.progress !== null ? `Downloading… ${job.progress}%` : "Downloading…")}
                          {job.status === "processing" && "Importing into your library…"}
                          {job.status === "done" && `In your library${job.bookTitle ? ` · ${job.bookTitle}` : ""}`}
                          {job.status === "error" && (job.error ?? "Download failed")}
                        </span>
                        {(job.status === "downloading" || job.status === "processing") && (
                          <span className="dl-bar" aria-hidden="true">
                            <span style={{ width: `${job.status === "processing" ? 100 : job.progress ?? 30}%` }} />
                          </span>
                        )}
                      </span>
                      {job.status === "error" && (
                        <button type="button" className="ghost-btn small-btn" onClick={() => retryDlJob(job.id)}>
                          <RotateCcw size={13} /> Retry
                        </button>
                      )}
                      {(job.status === "done" || job.status === "error") && (
                        <button
                          type="button"
                          className="ghost-btn small-btn dl-remove"
                          aria-label={`Remove ${job.title} from queue`}
                          onClick={() => setDlJobs((prev) => prev.filter((job2) => job2.id !== job.id))}
                        >
                          <X size={14} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <form className="discover-addsource-row opds-add" onSubmit={addOpdsCatalog}>
                <input
                  value={opdsNewName}
                  onChange={(e) => setOpdsNewName(e.target.value)}
                  placeholder="Catalog name"
                  aria-label="OPDS catalog name"
                  required
                />
                <input
                  value={opdsNewUrl}
                  onChange={(e) => setOpdsNewUrl(e.target.value)}
                  placeholder="OPDS feed URL (https://…/opds)"
                  aria-label="OPDS catalog URL"
                  required
                />
                <button type="submit" className="primary-btn" disabled={!opdsNewName.trim() || !opdsNewUrl.trim()}>
                  <Plus size={15} /> Add catalog
                </button>
              </form>
            </div>
          </section>
        )}

        {view === "settings" && (
          <section className="settings-view" aria-label="Settings">
            <div className="settings-card">
              <h2>Default reading profile</h2>
              <p className="muted small">
                Applied on first open of a book. After that, each book remembers its own profile
                and exact position — and your last-used profile stays synced here.
              </p>
              <div className="theme-grid settings-themes">
                {THEMES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`theme-choice${t.id === globalSettings.themeId ? " active" : ""}`}
                    onClick={() => updateGlobalSettings({ themeId: t.id, warmth: t.warmthDefault })}
                  >
                    <span className="theme-swatch" style={{ background: t.page, borderColor: t.border }}>
                      <span style={{ background: t.pageText }} />
                    </span>
                    {t.label}
                  </button>
                ))}
              </div>
              <label className="set-field">
                <span>Warmth / blue-light balance · {globalSettings.warmth}%</span>
                <input
                  type="range"
                  min={0}
                  max={95}
                  value={globalSettings.warmth}
                  onChange={(e) => updateGlobalSettings({ warmth: Number(e.target.value) })}
                />
              </label>
              <label className="set-field">
                <span>Brightness · {globalSettings.brightness}%</span>
                <input
                  type="range"
                  min={50}
                  max={120}
                  value={globalSettings.brightness}
                  onChange={(e) => updateGlobalSettings({ brightness: Number(e.target.value) })}
                />
              </label>
              <label className="set-field">
                <span>Font size · {globalSettings.fontSize}px</span>
                <input
                  type="range"
                  min={13}
                  max={30}
                  value={globalSettings.fontSize}
                  onChange={(e) => updateGlobalSettings({ fontSize: Number(e.target.value) })}
                />
              </label>
              <div className="set-field inline">
                <span>Default page movement</span>
                <div className="segmented small-seg">
                  {(["scroll", "page"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={globalSettings.mode === mode ? "active" : ""}
                      onClick={() => updateGlobalSettings({ mode })}
                    >
                      {mode === "scroll" ? "Scroll" : "Page turn"}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="settings-card">
              <h2>Accessibility</h2>
              <p className="muted small">
                Comfort settings for the whole app — applied instantly and remembered on this device.
                Reading comfort inside books (fonts incl. a dyslexia-friendly option, bold text,
                letter spacing, justification, night warmth, keep-screen-awake) lives in the Aa
                panel while you read.
              </p>
              <div className="set-field inline">
                <span>Interface text size</span>
                <div className="segmented small-seg" role="group" aria-label="Interface text size">
                  {(
                    [
                      [1, "Standard"],
                      [1.15, "Large"],
                      [1.3, "Extra large"],
                    ] as Array<[number, string]>
                  ).map(([value, label]) => (
                    <button
                      key={label}
                      type="button"
                      className={uiScale === value ? "active" : ""}
                      aria-pressed={uiScale === value}
                      onClick={() => setUiScale(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <label className="set-field inline">
                <span>Reduce motion &amp; animations</span>
                <input
                  type="checkbox"
                  checked={reduceMotion}
                  onChange={(e) => setReduceMotion(e.target.checked)}
                />
              </label>
            </div>

            <div className="settings-card">
              <h2>Sync progress &amp; notes (WebDAV)</h2>
              <p className="muted small">
                No account or server from us — point this at any WebDAV file URL you own
                (Nextcloud, ownCloud, a home NAS…). Push sends reading positions, per-book
                display settings, highlights and notes as one small JSON file. Pull merges:
                the newest position per book wins, notes are unioned. Book files themselves
                are never uploaded — keep the same library folder synced by your WebDAV
                provider if you want files on every device too.
              </p>
              <div className="sync-form">
                <label>
                  Sync file URL
                  <input
                    value={syncCfg.url}
                    onChange={(e) => setSyncCfg({ ...syncCfg, url: e.target.value })}
                    placeholder="https://dav.example.com/books/arureader-sync.json"
                  />
                </label>
                <div className="sync-row">
                  <label>
                    Username
                    <input
                      value={syncCfg.user}
                      onChange={(e) => setSyncCfg({ ...syncCfg, user: e.target.value })}
                      autoComplete="username"
                    />
                  </label>
                  <label>
                    Password / app token
                    <input
                      type="password"
                      value={syncCfg.pass}
                      onChange={(e) => setSyncCfg({ ...syncCfg, pass: e.target.value })}
                      autoComplete="current-password"
                    />
                  </label>
                </div>
              </div>
              <div className="settings-actions">
                <button type="button" className="primary-btn" onClick={() => void pushSync()} disabled={syncBusy !== null}>
                  <Upload size={15} /> {syncBusy === "push" ? "Pushing…" : "Push sync now"}
                </button>
                <button type="button" className="ghost-btn" onClick={() => void pullSync()} disabled={syncBusy !== null}>
                  <Download size={15} /> {syncBusy === "pull" ? "Merging…" : "Pull & merge"}
                </button>
              </div>
            </div>

            <div className="settings-card">
              <h2>Library data</h2>
              <p className="muted small">
                {libraryBooks.length} books · {visibleAnnotations.length} annotations · {sessions.length} sessions.
                Everything is stored locally on this device.
              </p>
              <div className="settings-actions">
                <button type="button" className="ghost-btn" onClick={() => void exportBackup()}>
                  <Download size={15} /> Export backup JSON
                </button>
                <label className="ghost-btn backup-import-btn">
                  <Upload size={15} /> Import backup JSON
                  <input
                    type="file"
                    accept="application/json,.json"
                    hidden
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void importBackupFile(f);
                    }}
                  />
                </label>
                <button type="button" className="ghost-btn" onClick={() => void restoreDemos()}>
                  <RotateCcw size={15} /> Restore demo books
                </button>
                <button
                  type="button"
                  className={`ghost-btn danger-btn${confirmClear ? " armed" : ""}`}
                  onClick={() => {
                    if (confirmClear) void handleClearAll();
                    else {
                      setConfirmClear(true);
                      window.setTimeout(() => setConfirmClear(false), 4000);
                    }
                  }}
                >
                  <Trash2 size={15} />
                  {confirmClear ? "Click again to clear everything" : "Clear entire library"}
                </button>
              </div>
            </div>

            <div className="settings-card">
              <h2>Shortcuts</h2>
              <ul className="shortcut-list">
                <li><kbd>Ctrl</kbd>+<kbd>K</kbd> quick actions &amp; jump to any book</li>
                <li><kbd>/</kbd> search the library · in reader: <kbd>S</kbd> search book, <kbd>C</kbd> contents, <kbd>A</kbd> display</li>
                <li><kbd>←</kbd><kbd>→</kbd> / <kbd>Space</kbd> turn pages or chapters</li>
                <li><kbd>T</kbd> cycle theme · <kbd>B</kbd> bookmark · <kbd>F</kbd> fullscreen · <kbd>+</kbd>/<kbd>−</kbd> font size</li>
                <li><kbd>Esc</kbd> close panels, then the book</li>
              </ul>
            </div>
          </section>
        )}
      </main>
      {dlJobs.some((job) => job.status === "queued" || job.status === "downloading" || job.status === "processing") && (
        <button
          type="button"
          className="dl-pill"
          onClick={() => setView("discover")}
          aria-label="View background downloads"
        >
          <Download size={14} className="dl-spin" />
          {dlJobs.filter((job) => job.status === "downloading" || job.status === "processing").length > 0
            ? "Downloading in background…"
            : "Download queued…"}
        </button>
      )}

      {/* Command palette */}
      {paletteOpen && (
        <div className="palette-backdrop" onClick={() => setPaletteOpen(false)}>
          <div className="palette" role="dialog" aria-modal="true" aria-label="Quick actions" onClick={(e) => e.stopPropagation()}>
            <div className="palette-search">
              <Search size={17} />
              <input
                autoFocus
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setPaletteActive((v) => Math.min(paletteItems.length - 1, v + 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setPaletteActive((v) => Math.max(0, v - 1));
                  } else if (e.key === "Enter") {
                    const item = paletteItems[paletteActive];
                    if (item) runPaletteItem(item);
                  } else if (e.key === "Escape") {
                    setPaletteOpen(false);
                  }
                }}
                placeholder="Jump to a book, or type an action…"
                aria-label="Quick actions search"
              />
              <kbd>esc</kbd>
            </div>
            <div className="palette-list" role="listbox">
              {paletteItems.length === 0 && <p className="muted palette-empty">No matches.</p>}
              {paletteItems.map((item, i) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={i === paletteActive}
                  className={`palette-item${i === paletteActive ? " active" : ""}`}
                  onMouseEnter={() => setPaletteActive(i)}
                  onClick={() => runPaletteItem(item)}
                >
                  <span className="palette-icon">{item.icon}</span>
                  <span className="palette-label">{item.label}</span>
                  {item.hint && <span className="muted small palette-hint-text">{item.hint}</span>}
                </button>
              ))}
            </div>
            <div className="palette-foot muted small">
              ↑↓ navigate · ↵ open · esc close
            </div>
          </div>
        </div>
      )}

      {dragOver && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-box">
            <Upload size={30} />
            <strong>Drop to import books</strong>
            <span>EPUB · PDF · FB2 · CBZ · DOCX · TXT · MD · HTML · RTF…</span>
          </div>
        </div>
      )}

      {busyText && (
        <div className="busy-overlay" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{busyText}</span>
        </div>
      )}

      {updateInfo && (
        <div className="update-banner" role="alert">
          <div className="update-banner-text">
            <strong>AruReader {updateInfo.version} is available</strong>
            <span>
              {updateBusy
                ? updatePct === null
                  ? "Updating…"
                  : `Updating… ${updatePct}%`
                : "New version ready — update now, the app restarts itself."}
            </span>
          </div>
          <div className="update-banner-actions">
            <button
              type="button"
              className="primary-btn"
              disabled={updateBusy}
              onClick={() => {
                setUpdateBusy(true);
                void installPendingUpdate((pct) => setUpdatePct(pct)).catch(() => {
                  setUpdateBusy(false);
                  setUpdatePct(null);
                  showToast("Update failed — you can also reinstall from the Releases page.");
                });
              }}
            >
              {updateBusy ? "Updating…" : "Update now"}
            </button>
            <button type="button" className="ghost-btn small-btn" disabled={updateBusy} onClick={() => setUpdateInfo(null)}>
              Later
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          <Check size={16} /> {toast}
        </div>
      )}

      {editing && (
        <EditBookModal
          key={editing.id}
          book={editing}
          timeReadSeconds={sessions
            .filter((s) => s.bookId === editing.id)
            .reduce((sum, s) => sum + s.seconds, 0)}
          notesCount={annotations.filter((a) => a.bookId === editing.id).length}
          onClose={() => setEditing(null)}
          onSave={(updated) => void handleSaveBook(updated)}
        />
      )}

      {confirmDelete && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Confirm removal">
          <div className="modal">
            <div className="modal-head">
              <h3>Remove from library?</h3>
              <button type="button" className="mini-btn" onClick={() => setConfirmDelete(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <p>This book moves to Trash. You can restore it anytime from the Trash filter — nothing is deleted forever until you empty the Trash.</p>
            <div className="modal-actions">
              <button type="button" className="ghost-btn" onClick={() => setConfirmDelete(null)}>
                Keep book
              </button>
              <button type="button" className="primary-btn danger-solid" onClick={() => void handleDeleteBook(confirmDelete)}>
                <Trash2 size={15} /> Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {pinOpen &&
        createPortal(
          <div className="pin-backdrop" style={appVars as CSSProperties} onClick={closePin}>
            <div className="pin-card" onClick={(e) => e.stopPropagation()}>
              <div className="pin-head">
                <span className="pin-icon">
                  {shelfLocked ? <Lock size={22} /> : <Unlock size={22} />}
                </span>
                <div>
                  <h3>{pinTitle}</h3>
                  <p className="muted small">{pinSubtitle}</p>
                </div>
              </div>
              {pinMode === "manage" ? (
                <>
                  <p className="pin-status">
                    {favPinHash
                      ? favUnlocked
                        ? "Your shelf is unlocked — favourites are visible."
                        : "Your shelf is locked — favourites are hidden everywhere."
                      : "No PIN set yet. Add one to keep favourites private."}
                  </p>
                  <div className="pin-actions">
                    {favPinHash && favUnlocked && (
                      <button type="button" className="primary-btn" onClick={lockShelfNow}>
                        <Lock size={15} /> Lock now
                      </button>
                    )}
                    {favPinHash && !favUnlocked && (
                      <button type="button" className="primary-btn" onClick={() => openPin("unlock")}>
                        <Unlock size={15} /> Unlock shelf
                      </button>
                    )}
                    {!favPinHash && (
                      <button type="button" className="primary-btn" onClick={() => openPin("setup")}>
                        <Lock size={15} /> Set a PIN
                      </button>
                    )}
                    {favPinHash && (
                      <button type="button" className="ghost-btn" onClick={() => openPin("change")}>
                        Change PIN
                      </button>
                    )}
                    {favPinHash && (
                      <button type="button" className="ghost-btn" onClick={() => openPin("recChange")}>
                        Recovery word
                      </button>
                    )}
                    {favPinHash && (
                      <button type="button" className="ghost-btn danger-btn" onClick={() => openPin("remove")}>
                        Remove PIN
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <form
                  className="pin-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitPin();
                  }}
                >
                  {(pinMode === "setup" || pinMode === "change" || pinMode === "recChange") && (
                    <div className="pin-dots" aria-hidden="true">
                      {pinDots.map((label, i) => (
                        <span key={label} className={`pin-dot${i === pinDotIndex ? " on" : ""}`} />
                      ))}
                    </div>
                  )}
                  <div className="pin-input-row">
                    <input
                      type={showPin ? "text" : "password"}
                      inputMode="numeric"
                      autoComplete="off"
                      autoFocus
                      value={pinInput}
                      onChange={(e) => setPinInput(e.target.value)}
                      placeholder="••••"
                      disabled={pinLockRemaining > 0 && (pinMode === "unlock" || pinMode === "recover" || pinStep === "current")}
                      aria-label="PIN"
                    />
                    <button
                      type="button"
                      className="pin-eye-btn"
                      onClick={() => setShowPin((v) => !v)}
                      aria-label={showPin ? "Hide PIN" : "Show PIN"}
                    >
                      {showPin ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                  {pinError && <p className="pin-error">{pinError}</p>}
                  {pinLockRemaining > 0 && (pinMode === "unlock" || pinMode === "recover" || pinStep === "current") && (
                    <p className="pin-hint">Try again in {Math.ceil(pinLockRemaining / 1000)}s</p>
                  )}
                  <div className="pin-actions">
                    {pinStep === "confirm" && (
                      <button type="button" className="ghost-btn" onClick={pinBack}>
                        Back
                      </button>
                    )}
                    {(pinMode === "change" || pinMode === "recChange") && pinStep === "new" && (
                      <button type="button" className="ghost-btn" onClick={pinBack}>
                        Back
                      </button>
                    )}
                    <button
                      type="submit"
                      className="primary-btn"
                      disabled={pinLockRemaining > 0 && (pinMode === "unlock" || pinMode === "recover" || pinStep === "current")}
                    >
                      {pinPrimaryLabel}
                    </button>
                    <button type="button" className="ghost-btn" onClick={closePin}>
                      Cancel
                    </button>
                  </div>
                  {pinMode === "unlock" && (
                    <button type="button" className="pin-forgot" onClick={() => openPin("recover")}>
                      Forgot PIN?
                    </button>
                  )}
                  {pinMode === "setup" && pinStep === "recovery" && (
                    <button type="button" className="pin-forgot" onClick={() => void savePin(pinDraft, undefined)}>
                      Skip — save PIN only
                    </button>
                  )}
                  <p className="pin-hint">Your PIN never leaves this device.</p>
                </form>
              )}
              <button type="button" className="modal-close" onClick={closePin} aria-label="Close">
                <X size={16} />
              </button>
            </div>
          </div>,
          document.body,
        )}

      {unsupported && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Format needs conversion">
          <div className="modal">
            <div className="modal-head">
              <span className="warn-icon">
                <AlertTriangle size={18} />
              </span>
              <h3>{unsupported.format} needs the conversion pipeline</h3>
              <button type="button" className="mini-btn" onClick={() => setUnsupported(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <p>
              “{unsupported.title}” is safely stored in your library. Formats like MOBI, AZW3/KFX,
              DjVu and CBR need a decoding/conversion step before they can render in-app — that's
              the Tier-2 pipeline in the framework (Calibre <code>ebook-convert</code> / WASM),
              scheduled next after the desktop core.
            </p>
            <p className="muted">
              For now: convert this book to <strong>EPUB</strong> or <strong>PDF</strong> with Calibre
              (free), then drop the converted file into the library — it opens instantly with full
              themes, highlights and position memory.
            </p>
            <div className="modal-actions">
              <button type="button" className="ghost-btn" onClick={() => setUnsupported(null)}>
                Keep in library
              </button>
              <button
                type="button"
                className="primary-btn danger-solid"
                onClick={() => {
                  const book = unsupported;
                  setUnsupported(null);
                  void handleDeleteBook(book);
                }}
              >
                <Trash2 size={15} /> Remove
              </button>
            </div>
          </div>
        </div>
      )}

      {reader && (
        <Reader
          book={reader.book}
          parsed={reader.parsed}
          initialSettings={reader.initialSettings}
          annotations={readerAnnotations}
          jumpTo={reader.jumpTo}
          onSettings={handleReaderSettings}
          onSaveState={handleSaveState}
          onAddAnnotation={(ann) => void handleAddAnnotation(ann)}
          onUpdateAnnotation={(id, patch) => void handleUpdateAnnotation(id, patch)}
          onDeleteAnnotation={(id) => void handleDeleteAnnotation(id)}
          onClose={(seconds, state, settings) => void handleCloseReader(seconds, state, settings)}
          paceCharsPerSec={paceCharsPerSec}
          onReplaceParsed={handleReplaceParsed}
        />
      )}
    </div>
  );
}
