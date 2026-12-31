import type { Annotation, BookRecord, ReaderSettings, ReadingState } from "../types";

export interface SyncBookEntry {
  state?: ReadingState;
  settings?: ReaderSettings;
}

export interface SyncPayload {
  app: "AruReader";
  version: 1;
  exportedAt: string;
  books: Record<string, SyncBookEntry>;
  annotations: Annotation[];
}

export interface SyncConfig {
  url: string;
  user: string;
  pass: string;
}

const CONFIG_KEY = "pe-sync-config-v1";

export function loadSyncConfig(): SyncConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { url: "", user: "", pass: "" };
    const parsed = JSON.parse(raw) as Partial<SyncConfig>;
    return { url: parsed.url ?? "", user: parsed.user ?? "", pass: parsed.pass ?? "" };
  } catch {
    return { url: "", user: "", pass: "" };
  }
}

export function saveSyncConfig(config: SyncConfig): void {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    /* ignore */
  }
}

export function buildPayload(books: BookRecord[], annotations: Annotation[]): SyncPayload {
  const entries: Record<string, SyncBookEntry> = {};
  for (const book of books) {
    if (book.state || book.settings) {
      entries[book.id] = { state: book.state, settings: book.settings };
    }
  }
  return {
    app: "AruReader",
    version: 1,
    exportedAt: new Date().toISOString(),
    books: entries,
    annotations,
  };
}

export function parsePayload(data: unknown): SyncPayload {
  if (typeof data !== "object" || data === null) {
    throw new Error("That file is not an AruReader sync payload.");
  }
  const record = data as Record<string, unknown>;
  const books =
    typeof record.books === "object" && record.books !== null
      ? (record.books as Record<string, SyncBookEntry>)
      : {};
  const annotations = Array.isArray(record.annotations)
    ? (record.annotations as Annotation[])
    : [];
  return {
    app: "AruReader",
    version: 1,
    exportedAt: typeof record.exportedAt === "string" ? record.exportedAt : new Date().toISOString(),
    books,
    annotations,
  };
}

function syncUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) throw new Error("Enter your WebDAV sync file URL first.");
  return trimmed.endsWith("/") ? `${trimmed}arureader-sync.json` : trimmed;
}

function authHeader(config: SyncConfig): string {
  const bytes = new TextEncoder().encode(`${config.user}:${config.pass}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

const baseHeaders = (config: SyncConfig): HeadersInit => ({
  Authorization: authHeader(config),
  "Content-Type": "application/json",
});

export async function webdavPush(config: SyncConfig, payload: SyncPayload): Promise<void> {
  const response = await fetch(syncUrl(config.url), {
    method: "PUT",
    headers: baseHeaders(config),
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(
      response.status === 405 || response.status === 501
        ? "This WebDAV server refused a direct PUT. Use a flat-file WebDAV path (e.g. Nextcloud: …/remote.php/dav/files/<user>/arureader-sync.json)."
        : `Sync server returned ${response.status} ${response.statusText}`,
    );
  }
}

export async function webdavPull(config: SyncConfig): Promise<SyncPayload> {
  const response = await fetch(syncUrl(config.url), {
    method: "GET",
    headers: { Authorization: authHeader(config) },
  });
  if (response.status === 404) {
    throw new Error("No sync file on the server yet — push once from this device first.");
  }
  if (!response.ok) {
    throw new Error(`Sync server returned ${response.status} ${response.statusText}`);
  }
  return parsePayload((await response.json()) as unknown);
}
