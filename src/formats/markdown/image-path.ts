/** Converts a Markdown destination to local segments. It never returns a system path. */
export function localImagePath(url: string): string[] | null {
  const raw = url.split('#', 1)[0]!;
  if (!raw || url.length > 16384 || /%2f|%5c/i.test(raw) || /\p{Cc}/u.test(url)) return null;
  try {
    const path = decodeURIComponent(raw);
    if (/[:?\p{Cc}]/u.test(path) || /^[\\/]/.test(path)) return null;
    const parts = path.split(/[\\/]/).filter((part) => part !== '.');
    return parts.length && parts.every((part) => part && !/[. ]$/.test(part)) ? parts : null;
  } catch {
    return null;
  }
}
