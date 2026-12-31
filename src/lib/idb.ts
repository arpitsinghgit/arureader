import type { Annotation, BookRecord, ParsedBook, Session, StoredFont } from "../types";

const DB_NAME = "personal-ereader-db";
const DB_VERSION = 3;

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("books")) {
        db.createObjectStore("books", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("annotations")) {
        const store = db.createObjectStore("annotations", { keyPath: "id" });
        store.createIndex("byBook", "bookId", { unique: false });
      }
      if (!db.objectStoreNames.contains("sessions")) {
        db.createObjectStore("sessions", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("fonts")) {
        db.createObjectStore("fonts", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("parsed")) {
        db.createObjectStore("parsed", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(
  store: string,
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = run(transaction.objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => db.close();
  });
}

async function txAll(store: string, run: (s: IDBObjectStore) => void): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(store, "readwrite");
    run(transaction.objectStore(store));
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
  });
}

export async function dbAllBooks(): Promise<BookRecord[]> {
  return tx("books", "readonly", (s) => s.getAll() as IDBRequest<BookRecord[]>);
}

export async function dbPutBook(book: BookRecord): Promise<void> {
  await tx("books", "readwrite", (s) => s.put(book));
}

export async function dbDeleteBook(id: string): Promise<void> {
  await txAll("books", (s) => s.delete(id));
  await dbDeleteParsed(id).catch(() => undefined);
  const anns = await dbAnnotationsFor(id);
  await Promise.all(anns.map((a) => dbDeleteAnnotation(a.id)));
}

export async function dbAnnotationsFor(bookId: string): Promise<Annotation[]> {
  const db = await openDB();
  try {
    const store = db.transaction("annotations", "readonly").objectStore("annotations");
    const index = store.index("byBook");
    return await promisify(index.getAll(bookId) as IDBRequest<Annotation[]>);
  } finally {
    db.close();
  }
}

export async function dbAllAnnotations(): Promise<Annotation[]> {
  return tx("annotations", "readonly", (s) => s.getAll() as IDBRequest<Annotation[]>);
}

export async function dbPutAnnotation(ann: Annotation): Promise<void> {
  await tx("annotations", "readwrite", (s) => s.put(ann));
}

export async function dbDeleteAnnotation(id: string): Promise<void> {
  await txAll("annotations", (s) => s.delete(id));
}

export async function dbAddSession(session: Session): Promise<void> {
  await tx("sessions", "readwrite", (s) => s.put(session));
}

export async function dbAllSessions(): Promise<Session[]> {
  return tx("sessions", "readonly", (s) => s.getAll() as IDBRequest<Session[]>);
}

export async function dbAllFonts(): Promise<StoredFont[]> {
  return tx("fonts", "readonly", (s) => s.getAll() as IDBRequest<StoredFont[]>);
}

export async function dbPutFont(font: StoredFont): Promise<void> {
  await tx("fonts", "readwrite", (s) => s.put(font));
}

export async function dbDeleteFont(id: string): Promise<void> {
  await txAll("fonts", (s) => s.delete(id));
}

export async function dbClearAll(): Promise<void> {
  for (const store of ["books", "annotations", "sessions", "fonts", "parsed"]) {
    await txAll(store, (s) => s.clear());
  }
}

export function uid(prefix = "id"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

/* ------------------------- parsed-book cache ------------------------- */
/* Caching the parsed structure makes reopening large books near-instant. */

export async function dbGetParsed(bookId: string): Promise<ParsedBook | null> {
  const hit = await tx<{ id: string; value: ParsedBook } | undefined>("parsed", "readonly", (s) =>
    s.get(bookId) as IDBRequest<{ id: string; value: ParsedBook } | undefined>,
  );
  if (!hit?.value || !Array.isArray(hit.value.sections) || hit.value.sections.length === 0) {
    return null;
  }
  // Object URLs from a previous session are dead — reparse instead.
  const hasDeadImage = hit.value.sections.some(
    (sec) => sec.imageUrl && !sec.html && sec.text === `Page ${Number(sec.id.replace("page-", "")) + 1}`,
  );
  if (hasDeadImage) return null;
  return hit.value;
}

export async function dbPutParsed(bookId: string, value: ParsedBook): Promise<void> {
  await tx("parsed", "readwrite", (s) => s.put({ id: bookId, value }));
}

export async function dbDeleteParsed(bookId: string): Promise<void> {
  await txAll("parsed", (s) => s.delete(bookId));
}
