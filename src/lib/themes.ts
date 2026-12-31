import type { ReaderSettings } from "../types";

export interface ThemeProfile {
  id: string;
  label: string;
  bg: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  border: string;
  page: string;
  pageText: string;
  warmthDefault: number;
}

export const THEMES: ThemeProfile[] = [
  {
    id: "paper",
    label: "Paper",
    bg: "#f2eee5",
    surface: "#ffffff",
    text: "#26221b",
    muted: "#7d7666",
    accent: "#8a5a2b",
    border: "#e2dbca",
    page: "#fdfbf5",
    pageText: "#2c2721",
    warmthDefault: 10,
  },
  {
    id: "sepia",
    label: "Sepia",
    bg: "#eadfc6",
    surface: "#f7efdb",
    text: "#45341f",
    muted: "#8a7355",
    accent: "#9a6a35",
    border: "#dccdaa",
    page: "#f4ead1",
    pageText: "#4b3a23",
    warmthDefault: 35,
  },
  {
    id: "warm-night",
    label: "Warm Night",
    bg: "#16171b",
    surface: "#20222a",
    text: "#e9e3d3",
    muted: "#9b968b",
    accent: "#e2a458",
    border: "#323642",
    page: "#22232a",
    pageText: "#ede5d4",
    warmthDefault: 45,
  },
  {
    id: "oled",
    label: "OLED Black",
    bg: "#000000",
    surface: "#0c0c0e",
    text: "#d9d9d9",
    muted: "#8d8d8d",
    accent: "#7fb0e5",
    border: "#26262b",
    page: "#000000",
    pageText: "#e7e7e7",
    warmthDefault: 20,
  },
  {
    id: "slate",
    label: "Slate",
    bg: "#1d232b",
    surface: "#262f3a",
    text: "#dde5ec",
    muted: "#93a2b1",
    accent: "#6fc3df",
    border: "#38434f",
    page: "#232c36",
    pageText: "#e3ebf2",
    warmthDefault: 25,
  },
  {
    id: "forest",
    label: "Forest",
    bg: "#14201a",
    surface: "#1c2c23",
    text: "#dcead9",
    muted: "#8fae97",
    accent: "#7bc47f",
    border: "#2c4436",
    page: "#182620",
    pageText: "#e2efdd",
    warmthDefault: 25,
  },
  {
    id: "ocean",
    label: "Ocean",
    bg: "#0d1d29",
    surface: "#132a3a",
    text: "#d7e9f5",
    muted: "#84a5ba",
    accent: "#4db8e8",
    border: "#26465c",
    page: "#102330",
    pageText: "#ddefa9",
    warmthDefault: 20,
  },
  {
    id: "solarized",
    label: "Solarized Dark",
    bg: "#00212b",
    surface: "#073642",
    text: "#93a1a1",
    muted: "#657b83",
    accent: "#2aa198",
    border: "#0f4a5c",
    page: "#002b36",
    pageText: "#a8b8b8",
    warmthDefault: 20,
  },
  {
    id: "pure-white",
    label: "Pure White",
    bg: "#ffffff",
    surface: "#ffffff",
    text: "#141414",
    muted: "#6f6f6f",
    accent: "#8a5a2b",
    border: "#e8e8e8",
    page: "#ffffff",
    pageText: "#1a1a1a",
    warmthDefault: 0,
  },
  {
    id: "contrast",
    label: "High Contrast",
    bg: "#ffffff",
    surface: "#ffffff",
    text: "#000000",
    muted: "#333333",
    accent: "#0000cc",
    border: "#000000",
    page: "#ffffff",
    pageText: "#000000",
    warmthDefault: 0,
  },
];

export function getTheme(id: string): ThemeProfile {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

export const FONT_OPTIONS: Array<{ label: string; value: string }> = [
  { label: "Georgia — classic serif", value: "Georgia, 'Times New Roman', serif" },
  { label: "Palatino — soft serif", value: "'Palatino Linotype', Palatino, Georgia, serif" },
  { label: "Charter — book serif", value: "Charter, 'Bitstream Charter', Georgia, serif" },
  { label: "System sans", value: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" },
  { label: "Monospace", value: "ui-monospace, 'SF Mono', Consolas, monospace" },
  { label: "Dyslexia-friendly", value: "'OpenDyslexic', Verdana, 'Segoe UI', system-ui, sans-serif" },
];

export const DEFAULT_SETTINGS: ReaderSettings = {
  themeId: "paper",
  warmth: 15,
  brightness: 100,
  fontFamily: FONT_OPTIONS[0].value,
  fontSize: 18,
  lineHeight: 1.75,
  paraSpacing: 1,
  pageWidth: 720,
  margin: 28,
  mode: "scroll",
  view: "single",
  pdfRender: "original",
  pdfScroll: false,
  rulerOn: false,
  rulerY: 38,
  ttsRate: 1,
  autoSpeed: 35,
  boldText: false,
  letterSpacing: 0,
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
};

const STORAGE_KEY = "pe-global-settings-v1";

export function loadGlobalSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ReaderSettings>) };
    if (!THEMES.some((t) => t.id === parsed.themeId)) parsed.themeId = "paper";
    if (parsed.view !== "single" && parsed.view !== "double" && parsed.view !== "fit") parsed.view = "single";
    if (parsed.pdfRender !== "original" && parsed.pdfRender !== "text") parsed.pdfRender = "original";
    parsed.pdfScroll = parsed.pdfScroll === true;
    parsed.letterSpacing = Math.min(3, Math.max(0, Number(parsed.letterSpacing) || 0));
    parsed.paraSpacing = Math.min(2.5, Math.max(0.5, Number(parsed.paraSpacing) || 1));
    parsed.fontWeight = Math.min(800, Math.max(300, Number(parsed.fontWeight) || 400));
    if (!["slide", "fade", "none"].includes(parsed.pageAnim)) parsed.pageAnim = "slide";
    if (!["prev", "next", "chrome", "none"].includes(parsed.tapLeft)) parsed.tapLeft = "prev";
    if (!["prev", "next", "chrome", "none"].includes(parsed.tapRight)) parsed.tapRight = "next";
    if (!["auto", "portrait", "landscape"].includes(parsed.orientation)) parsed.orientation = "auto";
    parsed.volumeKeys = parsed.volumeKeys !== false;
    parsed.openFullscreen = parsed.openFullscreen === true;
    if (!["none", "paper", "linen", "dots"].includes(parsed.texture)) parsed.texture = "none";
    return parsed;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveGlobalSettings(settings: ReaderSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable — settings simply won't persist */
  }
}
