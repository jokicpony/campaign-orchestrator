/**
 * Validate a user- or Firestore-supplied URL before rendering it in `<a href>`
 * or sending it to an external API. Only `http:` and `https:` URLs pass.
 */
export function safeHttpUrl(raw: string | null | undefined): string | null {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.toString();
    } catch {
        return null;
    }
}
