/** Formats that are imported now but decoded later by the conversion pipeline. */
export const NEEDS_CONVERSION_EXTS = new Set([
  "CHM",
  "LIT",
  "DJVU",
  "CBT",
  "CB7",
  "KFX",
  "PDB",
  "XPS",
]);

export const IMAGE_EXTS = new Set(["PNG", "JPG", "JPEG", "WEBP", "GIF", "BMP", "AVIF"]);

export function formatOf(filename: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(filename.trim());
  return match ? match[1].toUpperCase() : "FILE";
}

export function titleFromFilename(filename: string): string {
  let stem = filename.split(/[\\/]/).pop() ?? filename;
  try {
    stem = decodeURIComponent(stem);
  } catch {
    /* keep the raw name */
  }
  const cleaned = stem
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/\((?:z-library|z-lib|libgen|annas-archive)[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/[_+]+/g, " ")
    .replace(/[(){}]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[.\s-]+$/, "")
    .trim();
  return cleaned.length > 0 ? cleaned : "Untitled book";
}
