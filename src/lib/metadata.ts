export interface FetchedBookDetails {
  title?: string;
  author?: string;
  coverBlob?: Blob | null;
}

/**
 * Looks up title/author/cover on Open Library (no API key needed).
 * Returns null when nothing plausible was found.
 */
export async function fetchOpenLibrary(
  title: string,
  author: string,
): Promise<FetchedBookDetails | null> {
  const params = new URLSearchParams({ fields: "title,author_name,cover_i", limit: "1" });
  const cleanAuthor = author.trim();
  if (cleanAuthor && cleanAuthor.toLowerCase() !== "unknown author") {
    params.set("title", title.trim());
    params.set("author", cleanAuthor);
  } else {
    params.set("q", title.trim());
  }

  const response = await fetch(`https://openlibrary.org/search.json?${params.toString()}`);
  if (!response.ok) throw new Error(`Open Library returned ${response.status}`);
  const data = (await response.json()) as {
    docs?: Array<{
      title?: string;
      author_name?: string[];
      cover_i?: number;
    }>;
  };
  const doc = data.docs?.[0];
  if (!doc?.title) return null;

  let coverBlob: Blob | null = null;
  if (typeof doc.cover_i === "number") {
    try {
      const coverRes = await fetch(`https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`);
      if (coverRes.ok) {
        const blob = await coverRes.blob();
        // Open Library returns a 1x1 image for missing covers.
        if (blob.type.startsWith("image/") && blob.size > 2000) coverBlob = blob;
      }
    } catch {
      /* cover is optional */
    }
  }

  return {
    title: doc.title,
    author: doc.author_name?.[0],
    coverBlob,
  };
}
