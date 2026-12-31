/** Minimal OPDS 1.1 (Atom) catalog client: browse shelves and download books in-app. */

export interface OpdsEntry {
  title: string;
  author?: string;
  summary?: string;
  downloadUrl?: string;
  downloadType?: string;
  catalogUrl?: string;
}

export interface OpdsFeed {
  title: string;
  entries: OpdsEntry[];
  nextUrl?: string;
  searchTemplate?: string;
}

function directAbs(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

function proxiedFeedUrl(url: string): string {
  /* On the Vercel-hosted deployment, many catalogs block browser fetches via
     CORS; relay feed requests through the bundled serverless proxy there.
     Everywhere else (localhost dev, Tauri desktop) fetch directly. */
  try {
    const host = window.location.hostname;
    if (host.endsWith(".vercel.app") || host.endsWith(".vercel.dev")) {
      return `/api/opds-proxy?url=${encodeURIComponent(url)}`;
    }
  } catch {
    /* window unavailable — fetch directly */
  }
  return url;
}

export async function fetchOpdsFeed(url: string): Promise<OpdsFeed> {
  const res = await fetch(proxiedFeedUrl(url), {
    headers: { Accept: "application/atom+xml, application/opds+xml, application/xml, text/xml" },
  });
  if (!res.ok) throw new Error(`Catalog returned ${res.status}`);
  const text = await res.text();
  const doc = new DOMParser().parseFromString(text, "text/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("This catalog didn't return a valid OPDS feed.");
  }
  const feedTitle = doc.querySelector("feed > title")?.textContent?.trim() || "Catalog";
  const feedLinks = Array.from(doc.querySelectorAll("feed > link"));
  const searchLink = feedLinks.find((l) => l.getAttribute("rel") === "search")?.getAttribute("href");
  const nextLink = feedLinks.find((l) => l.getAttribute("rel") === "next")?.getAttribute("href");

  const entries: OpdsEntry[] = [];
  doc.querySelectorAll("entry").forEach((entry) => {
    const title = entry.querySelector("title")?.textContent?.trim() || "Untitled";
    const author = entry.querySelector("author > name")?.textContent?.trim() || undefined;
    const summary =
      entry
        .querySelector("summary")
        ?.textContent?.trim()
        .replace(/\s+/g, " ")
        .slice(0, 220) || undefined;
    let downloadUrl: string | undefined;
    let downloadType: string | undefined;
    let catalogUrl: string | undefined;
    entry.querySelectorAll("link").forEach((link) => {
      const rel = link.getAttribute("rel") ?? "";
      const href = link.getAttribute("href") ?? "";
      const type = link.getAttribute("type") ?? "";
      if (!href) return;
      const abs = directAbs(href, url);
      const isCatalog =
        rel.includes("opds-catalog") ||
        /opds/i.test(type) ||
        /atom\+xml/i.test(type);
      const isDownload =
        /epub|pdf|mobi|kindle|atom\+zip|octet-stream/i.test(type) ||
        /\.(epub|pdf|mobi|azw3?)(\?|#|$)/i.test(href);
      if (isCatalog && !(rel.includes("self") || rel.includes("related"))) {
        if (!catalogUrl) catalogUrl = abs;
      } else if (isDownload && !downloadUrl) {
        downloadUrl = abs;
        downloadType = type || undefined;
      }
    });
    entries.push({ title, author, summary, downloadUrl, downloadType, catalogUrl });
  });

  return {
    title: feedTitle,
    entries,
    nextUrl: nextLink ? directAbs(nextLink, url) : undefined,
    searchTemplate: searchLink ? directAbs(searchLink, url) : undefined,
  };
}
