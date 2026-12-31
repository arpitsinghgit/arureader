// Vercel serverless proxy for OPDS *feed browsing* only.
//
// Why: many OPDS catalogs send no CORS headers, so browsers (including the
// Vercel-hosted app) cannot fetch their feeds directly. This function relays
// feed XML server-side so browsing/search works on the hosted deployment.
//
// Book *downloads* deliberately do NOT go through here: serverless response
// size limits and bandwidth-abuse concerns. The app fetches files directly
// and surfaces a retryable error when a catalog blocks that too (the desktop
// app is the fallback for those catalogs).
//
// Guardrails: GET only, http(s) only, loopback/private hosts blocked (basic
// SSRF hygiene), 15s timeout, 2 MB response cap, XML-ish content types only.

interface ProxyRequest {
  method?: string;
  url?: string;
}
interface ProxyResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15000;

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const parts = h.split(".").map(Number);
    const a = parts[0];
    const b = parts[1];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

export default async function handler(req: ProxyRequest, res: ProxyResponse): Promise<void> {
  const send = (status: number, body: string, type = "text/plain; charset=utf-8") => {
    res.statusCode = status;
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "public, max-age=60");
    res.end(body);
  };
  try {
    if (req.method && req.method !== "GET") {
      send(405, "Method not allowed");
      return;
    }
    const parsed = new URL(req.url ?? "", "http://localhost");
    const target = parsed.searchParams.get("url");
    if (!target) {
      send(400, "Missing url parameter");
      return;
    }
    let dest: URL;
    try {
      dest = new URL(target);
    } catch {
      send(400, "Invalid url");
      return;
    }
    if (dest.protocol !== "https:" && dest.protocol !== "http:") {
      send(400, "Only http(s) catalogs are allowed");
      return;
    }
    if (isBlockedHost(dest.hostname)) {
      send(403, "Blocked host");
      return;
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let upstream: Response;
    try {
      upstream = await fetch(dest.toString(), {
        signal: ctl.signal,
        redirect: "follow",
        headers: {
          Accept: "application/atom+xml, application/opds+xml, application/xml, text/xml, */*",
          "User-Agent": "Personal-eReader-OPDS-Proxy/1.0",
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (!upstream.ok) {
      send(upstream.status, `Catalog returned ${upstream.status}`);
      return;
    }
    const type = upstream.headers.get("content-type") ?? "";
    if (type && !/(xml|atom|opds|json|text\/plain)/i.test(type)) {
      send(415, "Unexpected content type");
      return;
    }
    const text = await upstream.text();
    if (new TextEncoder().encode(text).length > MAX_BYTES) {
      send(413, "Feed too large");
      return;
    }
    send(200, text, type ? (type.includes(";") ? type : `${type}; charset=utf-8`) : "application/atom+xml; charset=utf-8");
  } catch (err) {
    send(502, err instanceof Error ? err.message : "Proxy error");
  }
}
