// clipboard-pins — which clipboard entries stay at the top, as pure logic.
//
// cliphist owns the history; a pin is only a mark on an entry, so what
// persists is a list of HASHES of entry previews — never the clipboard
// contents themselves (a pinned password must not become a second copy of
// itself in GSettings). The widget (`widgets/clipboard.ts`) reads/writes
// the list through defineSettings; everything decidable without a desktop
// lives here and is fixture-tested by scripts/ci/clipboard-pins-check.mjs.
//
// Known limit, stated plainly: the hash is of the preview text. Two
// different screenshots with the same dimensions share a preview
// ("Image · PNG · 1920×1080") and therefore a pin; two text clips that
// differ only in whitespace collapse the same way. Pinning is a
// convenience mark, not identity — the entry itself is never altered.

export const MAX_PINS = 50

/** FNV-1a, two 32-bit lanes with different seeds → 16 hex chars. Not
 *  cryptographic; it only has to be stable across restarts and unlikely
 *  to collide between one person's clipboard entries. */
export function hashPreview(preview: string): string {
    const lane = (seed: number) => {
        let h = seed >>> 0
        for (let i = 0; i < preview.length; i++) {
            h ^= preview.charCodeAt(i)
            h = Math.imul(h, 0x01000193) >>> 0
        }
        return h.toString(16).padStart(8, "0")
    }
    return lane(0x811c9dc5) + lane(0x1000193)
}

export function isPinned(pins: readonly string[], hash: string): boolean {
    return pins.includes(hash)
}

/** Toggle one pin. New pins append (oldest first); past MAX_PINS the
 *  oldest falls off, so the list is bounded no matter how it is used. */
export function togglePin(pins: readonly string[], hash: string): string[] {
    if (pins.includes(hash)) return pins.filter(p => p !== hash)
    const next = [...pins, hash]
    return next.length > MAX_PINS ? next.slice(next.length - MAX_PINS) : next
}

/** Whatever came back from storage → a clean pin list: strings only,
 *  deduplicated, capped. Storage is user state we do not control. */
export function sanitizePins(raw: unknown): string[] {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const v of raw) {
        if (typeof v !== "string" || !v || seen.has(v)) continue
        seen.add(v)
        out.push(v)
    }
    return out.length > MAX_PINS ? out.slice(out.length - MAX_PINS) : out
}

/** Pinned entries first (most recently pinned first among them), the rest
 *  in history order. Stable: unpinned entries never shuffle. */
export function sortPinnedFirst<T>(entries: readonly T[], pins: readonly string[], hashOf: (e: T) => string): T[] {
    if (pins.length === 0) return [...entries]
    const rank = new Map(pins.map((h, i) => [h, i]))
    return [...entries].sort((a, b) => {
        const ra = rank.get(hashOf(a))
        const rb = rank.get(hashOf(b))
        if (ra === undefined && rb === undefined) return 0
        if (ra === undefined) return 1
        if (rb === undefined) return -1
        return rb - ra
    })
}

/** Case-insensitive substring search over entry previews. Every word must
 *  match, so "git push" narrows instead of widening. */
export function filterEntries<T>(entries: readonly T[], query: string, textOf: (e: T) => string): T[] {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return [...entries]
    return entries.filter(e => {
        const hay = textOf(e).toLowerCase()
        return words.every(w => hay.includes(w))
    })
}
