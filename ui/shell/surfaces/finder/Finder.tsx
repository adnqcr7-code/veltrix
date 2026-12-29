// Finder — the macOS-style file browser for Veltrix (own-drawn icons, no
// Apple assets). Real filesystem data via Gio: navigation, history, search,
// icon/list/column/gallery views, double-click opens with the default app
// (Gio.AppInfo.launch_default_for_uri). Delete/trash (Ctrl+Backspace /
// Ctrl+Shift+Backspace) and Empty Trash go through the system guard
// (core/systemGuard) — system files and cloud mounts stop at its modal.
// Cloud accounts (veltrix-cloud status, ~/Cloud/<name> mounts) appear in
// Locations with their provider's real logo (assets/cloud/*.svg).
// NOT yet: rename, drag-and-drop, tags, Quick Look, context menus.
// Registration (coordinator): `@use 'styles/finder';` in ui/shell/style.scss,
// import FinderWindow in app.ts + a ShellActions.openFinder / IPC verb, and a
// veltrix-finder.desktop entry so the dock can file the window.
import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Pango from "gi://Pango"
import app from "../../../lib/veltrix-kit/platform/host"
import {
    VeltrixWindow, attachWindowControls, controlsSlotWidget, normalWindowControls,
} from "../../../lib/veltrix-kit"
import { cairoDraw } from "../../../lib/veltrix-kit/platform/cairo-draw"
import { clearChildren } from "../../common/dispose"
import { SHELL_ROOT } from "../../core/Paths"
import { execAsync } from "../../../lib/process"
import shellActions from "../../core/ShellActions"
import { guardDelete, guardEmptyTrash } from "../../core/systemGuard"
import {
    displayLabel, fallbackAccounts, parseCloudStatus, providerLabel,
    providerLogoFile, type CloudAccount,
} from "../system-guard/cloud"

export interface FinderEntry {
    name: string
    path: string
    isDir: boolean
    size: number
    modified: number // unix seconds, 0 = unknown
    kind: string
    appId?: string // .desktop id when this entry is an application
}

type ViewMode = "icon" | "list" | "column" | "gallery"
type SortKey = "name" | "date" | "size" | "kind"

const HOME = GLib.get_home_dir()
const ATTRS = "standard::name,standard::display-name,standard::type,standard::size,standard::content-type,time::modified"

export function kindOf(name: string, isDir: boolean, contentType = ""): string {
    if (isDir) return "Folder"
    if (name.endsWith(".desktop")) return "Application"
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : ""
    const byExt: Record<string, string> = {
        png: "PNG image", jpg: "JPEG image", jpeg: "JPEG image", gif: "GIF image",
        webp: "WebP image", svg: "SVG image", pdf: "PDF document", txt: "Plain text",
        md: "Markdown document", mp3: "MP3 audio", wav: "WAV audio", flac: "FLAC audio",
        mp4: "MP4 video", mov: "QuickTime movie", mkv: "MKV video", zip: "ZIP archive",
        gz: "gzip archive", tar: "tar archive", ts: "TypeScript source", tsx: "TypeScript source",
        js: "JavaScript source", json: "JSON document", html: "HTML document",
        css: "CSS stylesheet", scss: "SCSS stylesheet", rs: "Rust source", py: "Python source",
        sh: "Shell script", doc: "Word document", docx: "Word document",
    }
    if (byExt[ext]) return byExt[ext]
    if (contentType) {
        try { return Gio.content_type_get_description(contentType) || "Document" } catch { /* fall through */ }
    }
    return ext ? `${ext.toUpperCase()} document` : "Document"
}

export function formatSize(bytes: number): string {
    if (!bytes) return "Zero bytes"
    const units = ["bytes", "KB", "MB", "GB", "TB"]
    let v = bytes, i = 0
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++ }
    return i === 0 ? `${bytes} bytes` : `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export function formatDate(unix: number): string {
    if (!unix) return "—"
    const d = new Date(unix * 1000)
    const now = new Date()
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    if (d.toDateString() === now.toDateString()) return `Today at ${time}`
    const y = new Date(now); y.setDate(now.getDate() - 1)
    if (d.toDateString() === y.toDateString()) return `Yesterday at ${time}`
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) + ` at ${time}`
}

function entryFromInfo(dir: string, info: any): FinderEntry | null {
    const name = info.get_name()
    if (!name || name.startsWith(".")) return null // macOS hides dotfiles by default
    const isDir = info.get_file_type() === Gio.FileType.DIRECTORY
    return {
        name: info.get_display_name() || name,
        path: `${dir}/${name}`,
        isDir,
        size: isDir ? 0 : Number(info.get_size()),
        modified: Number(info.get_attribute_uint64("time::modified")),
        kind: kindOf(name, isDir, info.get_content_type() ?? ""),
    }
}

export function listDir(path: string): FinderEntry[] {
    const out: FinderEntry[] = []
    try {
        const en = Gio.File.new_for_path(path).enumerate_children(ATTRS, Gio.FileQueryInfoFlags.NONE, null)
        let info: any | null
        while ((info = en.next_file(null)) !== null) {
            const e = entryFromInfo(path, info)
            if (e) out.push(e)
        }
        en.close(null)
    } catch { /* unreadable dir reads as empty; status bar still tells the truth about count */ }
    return out
}

function listApplications(): FinderEntry[] {
    const seen = new Set<string>()
    const out: FinderEntry[] = []
    for (const dir of [`${HOME}/.local/share/applications`, "/usr/share/applications", "/var/lib/flatpak/exports/share/applications"]) {
        for (const e of listDir(dir)) {
            if (!e.name.endsWith(".desktop") || seen.has(e.name)) continue
            seen.add(e.name)
            try {
                const ai = Gio.DesktopAppInfo.new_from_filename(e.path)
                if (!ai || !ai.should_show()) continue
                out.push({ ...e, name: ai.get_display_name() || e.name, kind: "Application", appId: ai.get_id() ?? undefined })
            } catch { /* a broken .desktop file is not an application */ }
        }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
}

function listRecents(): FinderEntry[] {
    const out: FinderEntry[] = []
    const seen = new Set<string>()
    try {
        for (const item of Gtk.RecentManager.get_default().get_items()) {
            const path = Gio.File.new_for_uri(item.get_uri()).get_path()
            if (!path || seen.has(path) || !item.exists()) continue
            seen.add(path)
            try {
                const info = Gio.File.new_for_path(path).query_info(ATTRS, Gio.FileQueryInfoFlags.NONE, null)
                const dir = path.slice(0, path.lastIndexOf("/")) || "/"
                const e = entryFromInfo(dir, info)
                if (e) out.push(e)
            } catch { /* vanished between exists() and query */ }
            if (out.length >= 60) break
        }
    } catch { /* no recent manager on this host */ }
    return out.sort((a, b) => b.modified - a.modified)
}

export function availableSpace(path: string): string {
    try {
        const info = Gio.File.new_for_path(path).query_filesystem_info("filesystem::free", null)
        return `${formatSize(Number(info.get_attribute_uint64("filesystem::free")))} available`
    } catch { return "" }
}

// Real filesystem numbers for the sidebar storage bar (design3): free and
// total bytes of the volume holding `path`, straight from Gio — the bar and
// its label are live values, never a drawn-in figure.
export function storageInfo(path: string): { free: number; total: number } | null {
    try {
        const info = Gio.File.new_for_path(path)
            .query_filesystem_info("filesystem::free,filesystem::size", null)
        const total = Number(info.get_attribute_uint64("filesystem::size"))
        const free = Number(info.get_attribute_uint64("filesystem::free"))
        return total > 0 ? { free, total } : null
    } catch { return null }
}

export const TRASH_DIR = `${HOME}/.local/share/Trash/files`
export const specialDir = (dir: Parameters<typeof GLib.get_user_special_dir>[0], fallback: string): string =>
    GLib.get_user_special_dir(dir) ?? `${HOME}/${fallback}`

// ── Own-drawn icons (Cairo). Blue folder, drive, document, app tile, glyphs. ──
type Glyph = "folder" | "drive" | "doc" | "image" | "app" | "clock" | "grid" |
    "monitor" | "download" | "home" | "list" | "columns" | "gallery" | "audio" | "video" |
    "chevron-left" | "chevron-right" | "search" | "cloud" | "plus" |
    // Home-dashboard card art (design3), own drawings: framed photo, music
    // tile, movie tile, trash. Colourful at card size, still legible at 18px
    // in the sidebar.
    "pictures" | "music" | "movies" | "trash"

function glyphFor(e: FinderEntry): Glyph {
    if (e.isDir) return "folder"
    if (e.kind === "Application") return "app"
    if (e.kind.includes("image")) return "image"
    if (e.kind.includes("audio")) return "audio"
    if (e.kind.includes("video") || e.kind.includes("movie")) return "video"
    return "doc"
}

function rr(cr: any, x: number, y: number, w: number, h: number, r: number) {
    cr.newSubPath()
    cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5)
    cr.arc(x + w - r, y + r, r, Math.PI * 1.5, 0)
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI * 0.5)
    cr.arc(x + r, y + h - r, r, Math.PI * 0.5, Math.PI)
    cr.closePath()
}

export function drawGlyph(glyph: Glyph, size: number, tint = "#027cfe"): Gtk.DrawingArea {
    const da = new Gtk.DrawingArea({ width_request: size, height_request: size, css_classes: ["finder-glyph"] })
    const [tr, tg, tb] = [1, 3, 5].map(i => parseInt(tint.slice(i, i + 2), 16) / 255)
    da.set_draw_func(cairoDraw((_a: any, cr: any, w: number, h: number) => {
        const s = Math.min(w, h) / 64 // design on a 64 grid
        cr.scale(s, s)
        cr.translate((w / s - 64) / 2, (h / s - 64) / 2)
        const blue = (a = 1) => cr.setSourceRGBA(0.25, 0.62, 0.98, a)
        const tintC = (a = 1) => cr.setSourceRGBA(tr, tg, tb, a)
        if (glyph === "folder") {
            // Logo-blue folder: deep #0333BB back/tab, #027CFE front face
            // lightening toward the top edge, soft ground shadow.
            cr.setSourceRGBA(0.02, 0.08, 0.2, 0.22)
            cr.save(); cr.translate(32, 56); cr.scale(1, 0.16); cr.arc(0, 0, 26, 0, Math.PI * 2); cr.fill(); cr.restore()
            cr.setSourceRGBA(0.01, 0.2, 0.73, 1) // #0333BB
            rr(cr, 4, 13, 27, 11, 4); cr.fill()
            rr(cr, 4, 17, 56, 37, 6); cr.fill()
            cr.setSourceRGBA(0.01, 0.49, 1, 1) // #027CFE
            rr(cr, 4, 23, 56, 31, 6); cr.fill()
            cr.setSourceRGBA(0.45, 0.72, 1, 0.65)
            rr(cr, 4, 23, 56, 13, 6); cr.fill()
            cr.setSourceRGBA(1, 1, 1, 0.28)
            rr(cr, 4, 23, 56, 3, 1.5); cr.fill()
            cr.setSourceRGBA(0.01, 0.16, 0.55, 0.55); cr.setLineWidth(1.6)
            rr(cr, 4.8, 23.8, 54.4, 29.4, 5.5); cr.stroke()
        } else if (glyph === "drive") {
            cr.setSourceRGBA(0.62, 0.64, 0.68, 1); rr(cr, 6, 20, 52, 26, 6); cr.fill()
            cr.setSourceRGBA(0.78, 0.8, 0.84, 1); rr(cr, 6, 20, 52, 12, 6); cr.fill()
            cr.setSourceRGBA(0.3, 0.85, 0.45, 1); cr.arc(50, 39, 2.6, 0, Math.PI * 2); cr.fill()
        } else if (glyph === "doc" || glyph === "image" || glyph === "audio" || glyph === "video") {
            cr.setSourceRGBA(0.97, 0.97, 0.98, 1); rr(cr, 16, 6, 32, 52, 4); cr.fill()
            cr.setSourceRGBA(0, 0, 0, 0.14); cr.setLineWidth(1.4); rr(cr, 16, 6, 32, 52, 4); cr.stroke()
            cr.setSourceRGBA(0.82, 0.84, 0.88, 1)
            cr.moveTo(38, 6); cr.lineTo(48, 16); cr.lineTo(38, 16); cr.closePath(); cr.fill()
            if (glyph === "image") {
                cr.setSourceRGBA(0.98, 0.75, 0.25, 1); cr.arc(26, 24, 4, 0, Math.PI * 2); cr.fill()
                cr.setSourceRGBA(0.35, 0.7, 0.45, 1)
                cr.moveTo(20, 46); cr.lineTo(30, 32); cr.lineTo(36, 40); cr.lineTo(40, 35); cr.lineTo(44, 46); cr.closePath(); cr.fill()
            } else if (glyph === "audio" || glyph === "video") {
                tintC(); cr.arc(32, 34, 9, 0, Math.PI * 2); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 1)
                cr.moveTo(29, 29); cr.lineTo(37, 34); cr.lineTo(29, 39); cr.closePath(); cr.fill()
            } else {
                cr.setSourceRGBA(0.72, 0.75, 0.8, 1)
                for (const y of [26, 33, 40]) { rr(cr, 22, y, 20, 2.6, 1.3); cr.fill() }
            }
        } else if (glyph === "pictures" || glyph === "music" || glyph === "movies") {
            // Card tiles with a ground shadow, a top sheen and a hairline —
            // depth from light, not from a drop-shadow filter.
            cr.setSourceRGBA(0.02, 0.08, 0.2, 0.25)
            cr.save(); cr.translate(32, 57); cr.scale(1, 0.14); cr.arc(0, 0, 24, 0, Math.PI * 2); cr.fill(); cr.restore()
            if (glyph === "pictures") {
                cr.setSourceRGBA(0.98, 0.98, 0.99, 1); rr(cr, 7, 13, 50, 38, 5); cr.fill()
                cr.save(); rr(cr, 10, 16, 44, 32, 3); cr.clip()
                cr.setSourceRGBA(0.45, 0.72, 1, 1); cr.rectangle(10, 16, 44, 18); cr.fill()
                cr.setSourceRGBA(0.98, 0.8, 0.45, 1); cr.arc(42, 24, 4.5, 0, Math.PI * 2); cr.fill()
                cr.setSourceRGBA(0.16, 0.34, 0.62, 1)
                cr.moveTo(8, 48); cr.lineTo(26, 28); cr.lineTo(36, 39); cr.lineTo(43, 32); cr.lineTo(56, 48); cr.closePath(); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 0.85)
                cr.moveTo(22.5, 32.5); cr.lineTo(26, 28); cr.lineTo(29.5, 32.5); cr.lineTo(26, 31); cr.closePath(); cr.fill()
                cr.restore()
                cr.setSourceRGBA(0, 0, 0, 0.16); cr.setLineWidth(1.4); rr(cr, 7, 13, 50, 38, 5); cr.stroke()
            } else if (glyph === "music") {
                cr.setSourceRGBA(0.85, 0.16, 0.28, 1); rr(cr, 11, 9, 42, 46, 11); cr.fill()
                cr.setSourceRGBA(0.98, 0.35, 0.42, 1); rr(cr, 11, 9, 42, 22, 11); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 0.30); rr(cr, 11, 9, 42, 3, 1.5); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 1)
                cr.save(); cr.translate(27, 44); cr.rotate(-0.35); cr.scale(1, 0.78)
                cr.arc(0, 0, 6, 0, Math.PI * 2); cr.fill(); cr.restore()
                rr(cr, 31.5, 19, 3.4, 25, 1.6); cr.fill()
                cr.moveTo(31.5, 19); cr.lineTo(44, 23.5); cr.lineTo(44, 30); cr.lineTo(31.5, 25.5); cr.closePath(); cr.fill()
            } else {
                cr.setSourceRGBA(0.01, 0.35, 0.85, 1); rr(cr, 9, 14, 46, 36, 8); cr.fill()
                cr.setSourceRGBA(0.25, 0.62, 0.98, 1); rr(cr, 9, 14, 46, 18, 8); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 0.30); rr(cr, 9, 14, 46, 3, 1.5); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 0.95); cr.arc(42, 25, 3.6, 0, Math.PI * 2); cr.fill()
                cr.setSourceRGBA(1, 1, 1, 0.92)
                cr.moveTo(14, 45); cr.lineTo(27, 30); cr.lineTo(35, 39); cr.lineTo(41, 33); cr.lineTo(50, 45); cr.closePath(); cr.fill()
            }
        } else if (glyph === "app") {
            tintC(); rr(cr, 10, 10, 44, 44, 11); cr.fill()
            cr.setSourceRGBA(1, 1, 1, 0.92)
            rr(cr, 20, 20, 10, 10, 3); cr.fill(); rr(cr, 34, 20, 10, 10, 3); cr.fill()
            rr(cr, 20, 34, 10, 10, 3); cr.fill(); rr(cr, 34, 34, 10, 10, 3); cr.fill()
        } else {
            // sidebar / toolbar glyphs: single-tint line icons
            tintC(); cr.setLineWidth(4); cr.setLineCap(1); cr.setLineJoin(1)
            if (glyph === "clock") {
                cr.arc(32, 32, 21, 0, Math.PI * 2); cr.stroke()
                cr.moveTo(32, 20); cr.lineTo(32, 33); cr.lineTo(41, 38); cr.stroke()
            } else if (glyph === "grid") {
                for (const x of [14, 36]) for (const y of [14, 36]) { rr(cr, x, y, 14, 14, 4); cr.stroke() }
            } else if (glyph === "monitor") {
                rr(cr, 10, 14, 44, 32, 4); cr.stroke()
                cr.moveTo(32, 46); cr.lineTo(32, 54); cr.moveTo(20, 54); cr.lineTo(44, 54); cr.stroke()
            } else if (glyph === "download") {
                cr.moveTo(32, 12); cr.lineTo(32, 40); cr.moveTo(20, 30); cr.lineTo(32, 42); cr.lineTo(44, 30); cr.stroke()
                cr.moveTo(14, 52); cr.lineTo(50, 52); cr.stroke()
            } else if (glyph === "home") {
                cr.moveTo(12, 32); cr.lineTo(32, 14); cr.lineTo(52, 32); cr.stroke()
                cr.moveTo(19, 28); cr.lineTo(19, 50); cr.lineTo(45, 50); cr.lineTo(45, 28); cr.stroke()
            } else if (glyph === "list") {
                for (const y of [18, 32, 46]) {
                    cr.arc(16, y, 2.6, 0, Math.PI * 2); cr.fill()
                    cr.moveTo(26, y); cr.lineTo(52, y); cr.stroke()
                }
            } else if (glyph === "columns") {
                rr(cr, 10, 14, 44, 36, 4); cr.stroke()
                cr.moveTo(25, 14); cr.lineTo(25, 50); cr.moveTo(40, 14); cr.lineTo(40, 50); cr.stroke()
            } else if (glyph === "chevron-left") {
                cr.moveTo(40, 14); cr.lineTo(22, 32); cr.lineTo(40, 50); cr.stroke()
            } else if (glyph === "chevron-right") {
                cr.moveTo(24, 14); cr.lineTo(42, 32); cr.lineTo(24, 50); cr.stroke()
            } else if (glyph === "search") {
                cr.arc(28, 28, 15, 0, Math.PI * 2); cr.stroke()
                cr.moveTo(39, 39); cr.lineTo(52, 52); cr.stroke()
            } else if (glyph === "trash") {
                cr.moveTo(14, 20); cr.lineTo(50, 20); cr.stroke()
                cr.moveTo(26, 20); cr.lineTo(26, 13); cr.lineTo(38, 13); cr.lineTo(38, 20); cr.stroke()
                cr.moveTo(19, 20); cr.lineTo(22, 52); cr.lineTo(42, 52); cr.lineTo(45, 20); cr.stroke()
                cr.moveTo(27, 28); cr.lineTo(28, 45); cr.moveTo(37, 28); cr.lineTo(36, 45); cr.stroke()
            } else if (glyph === "cloud") {
                // Own-drawn cloud: three arcs over a flat base.
                cr.moveTo(18, 46)
                cr.arc(24, 40, 9, Math.PI * 0.9, Math.PI * 1.75)
                cr.arc(36, 30, 12, Math.PI * 1.15, Math.PI * 1.95)
                cr.arc(46, 40, 8, Math.PI * 1.35, Math.PI * 0.15)
                cr.lineTo(46, 46); cr.closePath(); cr.stroke()
            } else if (glyph === "plus") {
                cr.moveTo(32, 16); cr.lineTo(32, 48)
                cr.moveTo(16, 32); cr.lineTo(48, 32); cr.stroke()
            } else if (glyph === "gallery") {
                rr(cr, 10, 16, 44, 32, 4); cr.stroke()
                cr.arc(23, 27, 3.4, 0, Math.PI * 2); cr.fill()
                cr.moveTo(14, 44); cr.lineTo(28, 32); cr.lineTo(37, 39); cr.lineTo(43, 34); cr.lineTo(50, 44); cr.stroke()
            }
            void blue
        }
    }))
    return da
}

// ── The Finder surface ────────────────────────────────────────────────────────
export interface FinderHandle {
    widget: Gtk.Box
    navigate: (path: string) => void
    setView: (v: ViewMode) => void
    /** Home dashboard → the plain icon grid of the home folder ("All Items"). */
    showAllItems: () => void
    search: (q: string) => void
    /** Re-read cloud accounts (veltrix-cloud status / ~/Cloud scan). */
    refreshLocations: () => void
    titleLabel: Gtk.Label
    controlsEnd: Gtk.Box
}

interface Place { id: string; label: string; glyph: Glyph; path: string; special?: "recents" | "applications" }

export function buildFinder(initialPath = HOME): FinderHandle {
    let view: ViewMode = "icon"
    let sortKey: SortKey = "name"
    let sortAsc = true
    let current = initialPath
    let special: Place["special"] | null = null
    let entries: FinderEntry[] = []
    let selected: FinderEntry | null = null
    let query = ""
    // Home opens on the dashboard (greeting + favourite cards, design3);
    // "All Items" flips the same folder to the plain icon grid.
    let homeTab: "home" | "all" = "home"
    const history: string[] = []
    let histIdx = -1

    const root = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, css_classes: ["finder-root"], hexpand: true, vexpand: true })

    // Toolbar with trailing window controls
    const controlsEnd = new Gtk.Box({ spacing: 8, valign: Gtk.Align.CENTER, css_classes: ["finder-controls"] })
    const titleLabel = new Gtk.Label({ label: "Finder", css_classes: ["finder-title"], halign: Gtk.Align.START })
    const backBtn = new Gtk.Button({ child: drawGlyph("chevron-left", 16, "#8b98b3"), css_classes: ["finder-tool-btn"], sensitive: false })
    const fwdBtn = new Gtk.Button({ child: drawGlyph("chevron-right", 16, "#8b98b3"), css_classes: ["finder-tool-btn"], sensitive: false })
    const viewBtns = new Map<ViewMode, Gtk.Button>()
    const viewSwitch = new Gtk.Box({ css_classes: ["finder-view-switch"], valign: Gtk.Align.CENTER })
    for (const [mode, glyph, tip] of [["icon", "grid", "as Icons"], ["list", "list", "as List"], ["column", "columns", "as Columns"], ["gallery", "gallery", "as Gallery"]] as [ViewMode, Glyph, string][]) {
        const b = new Gtk.Button({ child: drawGlyph(glyph, 16, "#8b98b3"), css_classes: ["finder-view-btn"], tooltip_text: tip })
        b.connect("clicked", () => setView(mode))
        viewBtns.set(mode, b)
        viewSwitch.append(b)
    }
    const newFolderBtn = new Gtk.Button({ label: "New Folder", css_classes: ["finder-tool-text-btn"] })
    const emptyTrashBtn = new Gtk.Button({
        label: "Empty Trash", css_classes: ["finder-tool-text-btn", "finder-empty-trash-btn"], visible: false,
    })
    const searchInput = new Gtk.Text({ placeholder_text: "Search", css_classes: ["finder-search-text"], valign: Gtk.Align.CENTER })
    const searchBox = new Gtk.Box({ css_classes: ["finder-search"], spacing: 6, valign: Gtk.Align.CENTER })
    searchBox.append(drawGlyph("search", 14, "#8b98b3"))
    searchBox.append(searchInput)

    const titleMark = new Gtk.Image({
        gicon: Gio.FileIcon.new(Gio.File.new_for_path(`${SHELL_ROOT}/assets/veltrix/assets/veltrix-symbolic.svg`)),
        pixel_size: 21, valign: Gtk.Align.CENTER, css_classes: ["finder-title-mark"],
    })

    const toolbar = new Gtk.Box({ css_classes: ["finder-toolbar"], spacing: 10 })
    toolbar.append(backBtn); toolbar.append(fwdBtn)
    toolbar.append(titleMark)
    toolbar.append(titleLabel)
    const spacer = new Gtk.Box({ hexpand: true }); toolbar.append(spacer)
    toolbar.append(emptyTrashBtn)
    // No New Folder pill (concept toolbar): Ctrl+Shift+N keeps the action.
    toolbar.append(viewSwitch)
    toolbar.append(searchBox)
    // Concept's account circle at the trailing edge: the real user's
    // initial, not a stock avatar.
    toolbar.append(new Gtk.Label({
        label: (GLib.get_real_name() || GLib.get_user_name() || "?").trim().charAt(0).toUpperCase(),
        css_classes: ["finder-avatar"], valign: Gtk.Align.CENTER,
        tooltip_text: GLib.get_real_name() || GLib.get_user_name(),
    }))
    toolbar.append(controlsEnd)
    root.append(toolbar)

    // Body: sidebar + content
    const sidebar = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, css_classes: ["finder-sidebar"], width_request: 216, hexpand: false })
    const contentHost = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true, css_classes: ["finder-content"] })
    const body = new Gtk.Box({ hexpand: true, vexpand: true })
    body.append(sidebar); body.append(contentHost)
    root.append(body)

    const pathBar = new Gtk.Box({ css_classes: ["finder-pathbar"], spacing: 2, hexpand: true })
    const statusBar = new Gtk.Label({ css_classes: ["finder-statusbar"], halign: Gtk.Align.END, valign: Gtk.Align.CENTER })
    const footer = new Gtk.Box({ css_classes: ["finder-footer"], spacing: 12 })
    footer.append(pathBar); footer.append(statusBar)
    root.append(footer)

    // Sidebar places
    // Concept order: Home first, then the everyday folders. Honest local
    // locations only — no cloud row, no borrowed drive name. "Movies" is
    // the XDG Videos folder under the name the concept (and macOS) uses.
    const moviesDir = specialDir(GLib.UserDirectory.DIRECTORY_VIDEOS, "Videos")
    const places: Place[] = [
        { id: "home", label: "Home", glyph: "home", path: HOME },
        { id: "recents", label: "Recents", glyph: "clock", path: HOME, special: "recents" },
        { id: "applications", label: "Applications", glyph: "grid", path: "/usr/share/applications", special: "applications" },
        { id: "documents", label: "Documents", glyph: "doc", path: specialDir(GLib.UserDirectory.DIRECTORY_DOCUMENTS, "Documents") },
        { id: "downloads", label: "Downloads", glyph: "download", path: specialDir(GLib.UserDirectory.DIRECTORY_DOWNLOAD, "Downloads") },
        { id: "desktop", label: "Desktop", glyph: "monitor", path: specialDir(GLib.UserDirectory.DIRECTORY_DESKTOP, "Desktop") },
        { id: "pictures", label: "Pictures", glyph: "pictures", path: specialDir(GLib.UserDirectory.DIRECTORY_PICTURES, "Pictures") },
        { id: "music", label: "Music", glyph: "music", path: specialDir(GLib.UserDirectory.DIRECTORY_MUSIC, "Music") },
        { id: "movies", label: "Movies", glyph: "movies", path: moviesDir },
    ]
    const sideRows = new Map<string, Gtk.Button>()
    const section = (text: string) => sidebar.append(new Gtk.Label({ label: text, css_classes: ["finder-side-section"], halign: Gtk.Align.START }))
    const sideRow = (id: string, label: string, glyph: Glyph, go: () => void, parent: Gtk.Box = sidebar) => {
        const row = new Gtk.Box({ spacing: 8, css_classes: ["finder-side-row-inner"] })
        row.append(drawGlyph(glyph, 18))
        row.append(new Gtk.Label({ label, css_classes: ["finder-side-label"], halign: Gtk.Align.START, ellipsize: Pango.EllipsizeMode.END }))
        const btn = new Gtk.Button({ child: row, css_classes: ["finder-side-row"] })
        btn.connect("clicked", go)
        sideRows.set(id, btn)
        parent.append(btn)
        return btn
    }
    section("Favourites")
    for (const p of places) sideRow(p.id, p.label, p.glyph, () => navigate(p.path, p.special))
    section("Locations")
    // Locations is rebuilt on every cloud refresh: this computer, cloud
    // accounts, other volumes, Add cloud account…, Trash.
    const locationsBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
    sidebar.append(locationsBox)

    // ── Cloud accounts (veltrix-cloud status; ~/Cloud/<name> mounts) ──
    let cloudAccounts: CloudAccount[] = []
    const cloudMounting = new Set<string>()
    const cloudErrors = new Map<string, string>()
    let cloudRefreshSeq = 0

    // Provider logo tile (assets/cloud/*.svg); unknown providers keep the
    // generic cloud glyph. Offline accounts dim, never disappear.
    const cloudLogo = (acct: CloudAccount, size: number): Gtk.Widget => {
        const file = providerLogoFile(acct.provider)
        if (!file) return drawGlyph("cloud", size, acct.mounted ? "#027cfe" : "#8e8e93")
        const img = new Gtk.Image({
            css_classes: ["finder-cloud-logo", ...(acct.mounted ? [] : ["offline"])],
            pixel_size: size,
            valign: Gtk.Align.CENTER,
        })
        img.set_from_file(`${SHELL_ROOT}/assets/cloud/${file}`)
        return img
    }

    const openCloudAccount = (acct: CloudAccount) => {
        if (acct.mounted) { navigate(acct.mountPath); return }
        if (cloudMounting.has(acct.name)) return
        // Offline: mount for real, async. On failure the row says why,
        // plainly — it never opens an empty placeholder folder instead.
        cloudMounting.add(acct.name)
        cloudErrors.delete(acct.name)
        renderLocations()
        execAsync(["veltrix-cloud", "mount", acct.name], { timeoutMs: 90_000 })
            .then(() => refreshCloud(true))
            .then(() => {
                const now = cloudAccounts.find(a => a.name === acct.name)
                if (now?.mounted) navigate(now.mountPath)
                else if (!cloudErrors.has(acct.name))
                    cloudErrors.set(acct.name, "Mount did not come up. Check Settings → Accounts.")
            })
            .catch(err => {
                cloudErrors.set(acct.name, String(err?.message ?? err).split("\n")[0] || "Mount failed.")
            })
            .finally(() => { cloudMounting.delete(acct.name); renderLocations() })
    }

    const cloudRow = (acct: CloudAccount) => {
        const mounting = cloudMounting.has(acct.name)
        const error = cloudErrors.get(acct.name)
        const offline = !acct.mounted
        const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 1 })
        const top = new Gtk.Box({ spacing: 8 })
        top.append(cloudLogo(acct, 20))
        top.append(new Gtk.Label({
            label: displayLabel(acct), css_classes: ["finder-side-label"],
            halign: Gtk.Align.START, hexpand: true, ellipsize: Pango.EllipsizeMode.END,
        }))
        top.append(new Gtk.Label({
            label: providerLabel(acct.provider),
            css_classes: ["finder-cloud-chip"], valign: Gtk.Align.CENTER,
        }))
        inner.append(top)
        const stateText = mounting ? "Mounting…"
            : error ? error
            : offline ? "Offline — click to mount"
            : ""
        if (stateText) inner.append(new Gtk.Label({
            label: stateText,
            css_classes: ["finder-side-state", ...(error ? ["error"] : [])],
            halign: Gtk.Align.START, ellipsize: Pango.EllipsizeMode.END,
        }))
        const btn = new Gtk.Button({
            child: inner,
            css_classes: ["finder-side-row", "finder-cloud-row", ...(offline ? ["offline"] : [])],
            tooltip_text: error ?? (offline ? `${acct.name} is offline — click to mount it at ${acct.mountPath}`
                : acct.mountPath),
        })
        btn.connect("clicked", () => openCloudAccount(acct))
        sideRows.set(`cloud:${acct.mountPath}`, btn)
        locationsBox.append(btn)
    }

    function renderLocations() {
        for (const id of [...sideRows.keys()])
            if (id === "root" || id === "trash" || id === "add-cloud" || id.startsWith("cloud:") || id.startsWith("mount:"))
                sideRows.delete(id)
        clearChildren(locationsBox)
        sideRow("root", GLib.get_host_name(), "drive", () => navigate("/"), locationsBox)
        for (const acct of cloudAccounts) cloudRow(acct)
        try {
            for (const mount of Gio.VolumeMonitor.get().get_mounts()) {
                const rootPath = mount.get_root().get_path()
                if (!rootPath || rootPath === "/") continue
                // Cloud mounts already have their own row above.
                if (rootPath === `${HOME}/Cloud` || rootPath.startsWith(`${HOME}/Cloud/`)) continue
                sideRow(`mount:${rootPath}`, mount.get_name(), "drive", () => navigate(rootPath), locationsBox)
            }
        } catch { /* no volume monitor in this session */ }
        const addBtn = sideRow("add-cloud", "Add cloud account…", "plus", () => {
            // Settings → Accounts (parallel lane); fall back to plain
            // Settings if that page is not there yet / unavailable.
            const open = shellActions.openSettingsPage?.("accounts")
            if (open && typeof (open as Promise<string>).then === "function")
                (open as Promise<string>).then(r => {
                    if (typeof r === "string" && r.startsWith("error")) shellActions.openSettings?.()
                }).catch(() => shellActions.openSettings?.())
            else if (!open) shellActions.openSettings?.()
        }, locationsBox)
        addBtn.add_css_class("finder-add-cloud")
        sideRow("trash", "Trash", "trash", () => navigate(TRASH_DIR), locationsBox)
        applySidebarSelection()
    }

    /** ~/Cloud/* scan, used only when the veltrix-cloud CLI is absent or
     *  its status cannot be read. A real Gio mount or a populated folder
     *  opens; an empty placeholder is offline, never an empty cloud. */
    const scanCloudDirs = (): CloudAccount[] => {
        const cloudDir = `${HOME}/Cloud`
        if (!GLib.file_test(cloudDir, GLib.FileTest.IS_DIR)) return []
        const mountRoots = new Set<string>()
        try {
            for (const m of Gio.VolumeMonitor.get().get_mounts()) {
                const rp = m.get_root().get_path()
                if (rp) mountRoots.add(rp)
            }
        } catch { /* no volume monitor */ }
        const dirs: { name: string; path: string; mounted: boolean }[] = []
        try {
            const en = Gio.File.new_for_path(cloudDir).enumerate_children(
                "standard::name,standard::type", Gio.FileQueryInfoFlags.NONE, null)
            let info: any | null
            while ((info = en.next_file(null)) !== null) {
                if (info.get_file_type() !== Gio.FileType.DIRECTORY) continue
                const name = info.get_name()
                const path = `${cloudDir}/${name}`
                let populated = false
                try {
                    const child = Gio.File.new_for_path(path).enumerate_children(
                        "standard::name", Gio.FileQueryInfoFlags.NONE, null)
                    populated = child.next_file(null) !== null
                    child.close(null)
                } catch { /* unreadable = not populated */ }
                dirs.push({ name, path, mounted: mountRoots.has(path) || populated })
            }
            en.close(null)
        } catch { /* ~/Cloud unreadable */ }
        return fallbackAccounts(dirs)
    }

    async function refreshCloud(force = false): Promise<void> {
        const seq = ++cloudRefreshSeq
        let accounts: CloudAccount[] | null = null
        try {
            const out = await execAsync(["veltrix-cloud", "status"], { timeoutMs: 8_000 })
            accounts = parseCloudStatus(out, HOME)
        } catch { accounts = null /* CLI absent or failing → fallback scan */ }
        if (seq !== cloudRefreshSeq && !force) return
        const next = accounts ?? scanCloudDirs()
        const changed = JSON.stringify(next.map(a => [a.name, a.mounted, a.state]))
            !== JSON.stringify(cloudAccounts.map(a => [a.name, a.mounted, a.state]))
        cloudAccounts = next
        for (const a of cloudAccounts) if (a.mounted) cloudErrors.delete(a.name)
        renderLocations()
        // Home cloud cards follow the same state — but only rebuild the
        // dashboard when something actually changed (poll must not reset
        // its scroll every 20 s).
        if (changed && isHomeDash()) render()
    }
    const sideSpacer = new Gtk.Box({ vexpand: true }); sidebar.append(sideSpacer)
    // Storage bar (concept's sidebar foot): live free/total of the volume
    // holding the current folder, refreshed in render(). Hidden if Gio
    // cannot answer — an absent bar beats an invented number.
    const storageBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6, css_classes: ["finder-storage"] })
    // No hexpand: expand propagates up through the sidebar and would
    // make the whole sidebar soak up the window width (measured, design3).
    const storageBar = new Gtk.ProgressBar({ css_classes: ["finder-storage-bar"] })
    const storageLabel = new Gtk.Label({ css_classes: ["finder-storage-label"], halign: Gtk.Align.START, ellipsize: Pango.EllipsizeMode.END })
    storageBox.append(storageBar)
    storageBox.append(storageLabel)
    sidebar.append(storageBox)

    // ── Data + rendering ──
    const sorted = (list: FinderEntry[]): FinderEntry[] => [...list].sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        const cmp = sortKey === "name" ? a.name.localeCompare(b.name)
            : sortKey === "date" ? a.modified - b.modified
            : sortKey === "size" ? a.size - b.size
            : a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)
        return sortAsc ? cmp : -cmp
    })

    const visible = (): FinderEntry[] => {
        if (!query) return sorted(entries)
        // Real recursive search under the current folder (depth/cap bounded so
        // a home search cannot wedge the shell); Recents/Applications filter.
        const q = query.toLowerCase()
        if (special) return sorted(entries.filter(e => e.name.toLowerCase().includes(q)))
        const hits: FinderEntry[] = []
        let budget = 15000
        // Breadth-first: shallow matches (the folder you meant) surface
        // before a deep tree eats the budget.
        const queue: [string, number][] = [[current, 0]]
        for (let qi = 0; qi < queue.length && hits.length < 300 && budget > 0; qi++) {
            const [dir, depth] = queue[qi]
            for (const e of listDir(dir)) {
                if (--budget <= 0) break
                if (e.name.toLowerCase().includes(q)) hits.push(e)
                if (e.isDir && depth < 4 && e.name !== "node_modules") queue.push([e.path, depth + 1])
            }
        }
        return sorted(hits)
    }

    const openEntry = (e: FinderEntry) => {
        if (e.isDir) { navigate(e.path); return }
        try {
            if (e.appId) Gio.DesktopAppInfo.new(e.appId)?.launch([], null)
            else Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(e.path).get_uri(), null)
        } catch (err) { console.warn("[Finder] open failed:", e.path, err) }
    }

    const select = (e: FinderEntry | null) => { selected = e; render() }

    function itemGestures(widget: Gtk.Widget, e: FinderEntry) {
        const click = new Gtk.GestureClick({ button: 1 })
        click.connect("pressed", (_g: any, n: number) => {
            if (n >= 2) openEntry(e)
            else if (selected?.path !== e.path) select(e)
        })
        widget.add_controller(click)
    }

    const emptyState = (text: string) => {
        const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, valign: Gtk.Align.CENTER, halign: Gtk.Align.CENTER, vexpand: true })
        box.append(drawGlyph("folder", 64, "#8e8e93"))
        box.append(new Gtk.Label({ label: text, css_classes: ["finder-empty"] }))
        return box
    }

    const scrolled = (child: Gtk.Widget) => {
        const sw = new Gtk.ScrolledWindow({ hexpand: true, vexpand: true, css_classes: ["finder-scroll"] })
        sw.set_child(child)
        return sw
    }

    function renderIcon(list: FinderEntry[]): Gtk.Widget {
        if (!list.length) return emptyState(query ? "No results" : "Folder is empty")
        const flow = new Gtk.FlowBox({
            css_classes: ["finder-icon-grid"], selection_mode: Gtk.SelectionMode.NONE,
            homogeneous: true, row_spacing: 12, column_spacing: 8,
            margin_top: 16, margin_bottom: 16, margin_start: 18, margin_end: 18,
            valign: Gtk.Align.START,
        })
        for (const e of list) {
            const cell = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6, css_classes: ["finder-icon-cell"], width_request: 94 })
            if (selected?.path === e.path) cell.add_css_class("selected")
            const iconWrap = new Gtk.Box({ halign: Gtk.Align.CENTER, css_classes: ["finder-icon-wrap"] })
            iconWrap.append(drawGlyph(glyphFor(e), 52))
            cell.append(iconWrap)
            cell.append(new Gtk.Label({
                label: e.name, css_classes: ["finder-icon-label"], halign: Gtk.Align.CENTER,
                wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, max_width_chars: 14,
                lines: 2, ellipsize: Pango.EllipsizeMode.END, justify: Gtk.Justification.CENTER,
            }))
            itemGestures(cell, e)
            flow.append(cell)
        }
        return scrolled(flow)
    }

    function renderList(list: FinderEntry[]): Gtk.Widget {
        const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true })
        const header = new Gtk.Box({ css_classes: ["finder-list-header"], spacing: 12 })
        const cols: [string, SortKey, number][] = [["Name", "name", 0], ["Date Modified", "date", 190], ["Size", "size", 90], ["Kind", "kind", 150]]
        for (const [label, key, w] of cols) {
            const b = new Gtk.Button({
                label: sortKey === key ? `${label} ${sortAsc ? "⌃" : "⌄"}` : label,
                css_classes: ["finder-col-head"], halign: Gtk.Align.START,
            })
            if (w) b.width_request = w; else b.hexpand = true
            b.connect("clicked", () => {
                if (sortKey === key) sortAsc = !sortAsc
                else { sortKey = key; sortAsc = true }
                render()
            })
            header.append(b)
        }
        box.append(header)
        if (!list.length) { box.append(emptyState(query ? "No results" : "Folder is empty")); return box }
        const rows = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, css_classes: ["finder-list-rows"] })
        list.forEach((e, i) => {
            const row = new Gtk.Box({ spacing: 12, css_classes: ["finder-list-row"] })
            if (i % 2 === 1) row.add_css_class("alt")
            if (selected?.path === e.path) row.add_css_class("selected")
            const nameBox = new Gtk.Box({ spacing: 8, hexpand: true })
            nameBox.append(drawGlyph(glyphFor(e), 19))
            nameBox.append(new Gtk.Label({ label: e.name, css_classes: ["finder-list-name"], halign: Gtk.Align.START, ellipsize: Pango.EllipsizeMode.END }))
            row.append(nameBox)
            const date = new Gtk.Label({ label: formatDate(e.modified), css_classes: ["finder-list-dim"], width_request: 190, halign: Gtk.Align.START, xalign: 0 })
            const size = new Gtk.Label({ label: e.isDir ? "—" : formatSize(e.size), css_classes: ["finder-list-dim"], width_request: 90, halign: Gtk.Align.START, xalign: 0 })
            const kind = new Gtk.Label({ label: e.kind, css_classes: ["finder-list-dim"], width_request: 150, halign: Gtk.Align.START, xalign: 0, ellipsize: Pango.EllipsizeMode.END })
            row.append(date); row.append(size); row.append(kind)
            itemGestures(row, e)
            rows.append(row)
        })
        box.append(scrolled(rows))
        return box
    }

    function renderColumn(list: FinderEntry[]): Gtk.Widget {
        // Columns from the path chain: each ancestor folder is a column, the
        // selected folder opens the next one, a selected file ends in a
        // preview column. Clicking a folder in any column navigates there.
        const chain: string[] = []
        let p = current
        while (true) { chain.unshift(p); if (p === "/") break; p = p.slice(0, p.lastIndexOf("/")) || "/" }
        const cols = new Gtk.Box({ css_classes: ["finder-columns"], vexpand: true })
        const shown = chain.slice(-3)
        shown.forEach((dir, idx) => {
            const isLast = idx === shown.length - 1
            const colEntries = isLast ? list : sorted(listDir(dir))
            const col = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, css_classes: ["finder-column"], width_request: 232 })
            const rows = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL })
            for (const e of colEntries) {
                const row = new Gtk.Box({ spacing: 8, css_classes: ["finder-column-row"] })
                const nextDir = shown[idx + 1]
                if (e.path === nextDir || (isLast && selected?.path === e.path)) row.add_css_class("selected")
                row.append(drawGlyph(glyphFor(e), 18))
                row.append(new Gtk.Label({ label: e.name, css_classes: ["finder-list-name"], hexpand: true, halign: Gtk.Align.START, ellipsize: Pango.EllipsizeMode.END }))
                if (e.isDir) row.append(new Gtk.Label({ label: "›", css_classes: ["finder-list-dim"] }))
                itemGestures(row, e)
                rows.append(row)
            }
            col.append(scrolled(rows))
            cols.append(col)
        })
        if (selected && !selected.isDir) {
            const prev = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, css_classes: ["finder-preview"], width_request: 260 })
            const iw = new Gtk.Box({ halign: Gtk.Align.CENTER }); iw.append(drawGlyph(glyphFor(selected), 96)); prev.append(iw)
            prev.append(new Gtk.Label({ label: selected.name, css_classes: ["finder-preview-name"], wrap: true, justify: Gtk.Justification.CENTER }))
            prev.append(new Gtk.Label({ label: `${selected.kind}\n${formatSize(selected.size)}\nModified ${formatDate(selected.modified)}`, css_classes: ["finder-list-dim"], justify: Gtk.Justification.CENTER }))
            cols.append(prev)
        }
        const sw = new Gtk.ScrolledWindow({ hexpand: true, vexpand: true, css_classes: ["finder-scroll"] })
        sw.set_child(cols)
        return sw
    }

    function renderGallery(list: FinderEntry[]): Gtk.Widget {
        const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true, vexpand: true })
        const sel = selected && list.some(e => e.path === selected!.path) ? selected : list[0]
        if (!sel) { box.append(emptyState(query ? "No results" : "Folder is empty")); return box }
        const stage = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 8, valign: Gtk.Align.CENTER, halign: Gtk.Align.CENTER, vexpand: true, css_classes: ["finder-stage"] })
        const iw = new Gtk.Box({ halign: Gtk.Align.CENTER }); iw.append(drawGlyph(glyphFor(sel), 132)); stage.append(iw)
        stage.append(new Gtk.Label({ label: sel.name, css_classes: ["finder-preview-name"], halign: Gtk.Align.CENTER }))
        stage.append(new Gtk.Label({ label: sel.isDir ? "Folder" : `${sel.kind} — ${formatSize(sel.size)}`, css_classes: ["finder-preview-meta"], halign: Gtk.Align.CENTER }))
        itemGestures(stage, sel)
        box.append(stage)
        const strip = new Gtk.Box({ spacing: 6, css_classes: ["finder-filmstrip"], halign: Gtk.Align.CENTER })
        for (const e of list.slice(0, 24)) {
            const cell = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4, css_classes: ["finder-strip-cell"] })
            if (sel.path === e.path) cell.add_css_class("selected")
            const w2 = new Gtk.Box({ halign: Gtk.Align.CENTER }); w2.append(drawGlyph(glyphFor(e), 38)); cell.append(w2)
            cell.append(new Gtk.Label({ label: e.name, css_classes: ["finder-strip-label"], max_width_chars: 10, ellipsize: Pango.EllipsizeMode.END, halign: Gtk.Align.CENTER }))
            itemGestures(cell, e)
            strip.append(cell)
        }
        const sw = new Gtk.ScrolledWindow({ css_classes: ["finder-scroll"], vscrollbar_policy: Gtk.PolicyType.NEVER })
        sw.set_child(strip)
        box.append(sw)
        return box
    }

    // ── Home dashboard (design3): greeting + favourite cards + smart
    // folders, every number read live from the filesystem. A folder that
    // does not exist yet says so; clicking its card creates it (real
    // action) and opens it. No Starred/Shared — nothing here syncs. ──
    function renderHome(): Gtk.Widget {
        const now = new Date()
        const hour = now.getHours()
        const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"
        const dateLine = now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })
        const page = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, css_classes: ["finder-home"], hexpand: true })

        const head = new Gtk.Box({ spacing: 12, css_classes: ["finder-home-head"] })
        const headText = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 3, hexpand: true })
        headText.append(new Gtk.Label({ label: greeting, css_classes: ["finder-greeting"], halign: Gtk.Align.START }))
        headText.append(new Gtk.Label({ label: `${dateLine} — Welcome back to Veltrix.`, css_classes: ["finder-home-date"], halign: Gtk.Align.START }))
        head.append(headText)
        const tabs = new Gtk.Box({ spacing: 4, valign: Gtk.Align.END, css_classes: ["finder-home-tabs"] })
        const tab = (label: string, active: boolean, go: () => void) => {
            const b = new Gtk.Button({ label, css_classes: ["finder-home-tab"] })
            if (active) b.add_css_class("active")
            b.connect("clicked", go)
            tabs.append(b)
        }
        tab("Recents", false, () => navigate(HOME, "recents"))
        tab("All Items", false, () => { homeTab = "all"; render() })
        head.append(tabs)
        page.append(head)

        const cardCount = (path: string): string =>
            GLib.file_test(path, GLib.FileTest.IS_DIR)
                ? `${listDir(path).length} item${listDir(path).length === 1 ? "" : "s"}`
                : "Not set up"
        const openPlace = (path: string) => {
            if (!GLib.file_test(path, GLib.FileTest.IS_DIR)) {
                try { Gio.File.new_for_path(path).make_directory_with_parents(null) }
                catch (err) { console.warn("[Finder] create folder failed:", path, err) }
            }
            navigate(path)
        }

        page.append(new Gtk.Label({ label: "Favourites", css_classes: ["finder-home-section"], halign: Gtk.Align.START }))
        const favRow = new Gtk.Box({ spacing: 14, homogeneous: true, css_classes: ["finder-card-row"] })
        const favourites: [string, Glyph, string][] = [
            ["Documents", "folder", specialDir(GLib.UserDirectory.DIRECTORY_DOCUMENTS, "Documents")],
            ["Pictures", "pictures", specialDir(GLib.UserDirectory.DIRECTORY_PICTURES, "Pictures")],
            ["Music", "music", specialDir(GLib.UserDirectory.DIRECTORY_MUSIC, "Music")],
            ["Movies", "movies", moviesDir],
        ]
        for (const [label, glyph, path] of favourites) {
            const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 })
            const iw = new Gtk.Box({ halign: Gtk.Align.CENTER, css_classes: ["finder-card-icon"] })
            iw.append(drawGlyph(glyph, 66))
            inner.append(iw)
            inner.append(new Gtk.Label({ label, css_classes: ["finder-card-name"], halign: Gtk.Align.CENTER }))
            inner.append(new Gtk.Label({ label: cardCount(path), css_classes: ["finder-card-meta"], halign: Gtk.Align.CENTER }))
            const card = new Gtk.Button({ child: inner, css_classes: ["finder-card"], hexpand: true })
            card.connect("clicked", () => openPlace(path))
            favRow.append(card)
        }
        page.append(favRow)

        page.append(new Gtk.Label({ label: "Smart Folders", css_classes: ["finder-home-section"], halign: Gtk.Align.START }))
        const smartRow = new Gtk.Box({ spacing: 14, homogeneous: true, css_classes: ["finder-card-row"] })
        const recents = listRecents()
        const trashCount = GLib.file_test(TRASH_DIR, GLib.FileTest.IS_DIR) ? listDir(TRASH_DIR).length : 0
        const smart: [string, Glyph, string, () => void][] = [
            ["Recents", "clock",
                recents.length
                    ? `Updated ${formatDate(recents[0].modified).split(" at")[0].toLowerCase()}`
                    : "Nothing recent",
                () => navigate(HOME, "recents")],
            ["Applications", "app", `${listApplications().length} item${listApplications().length === 1 ? "" : "s"}`,
                () => navigate("/usr/share/applications", "applications")],
            ["Trash", "trash", trashCount ? `${trashCount} item${trashCount === 1 ? "" : "s"}` : "Empty",
                () => navigate(TRASH_DIR)],
        ]
        for (const [label, glyph, meta, go] of smart) {
            const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 3 })
            const iw = new Gtk.Box({ halign: Gtk.Align.START, css_classes: ["finder-smart-icon"] })
            iw.append(drawGlyph(glyph, 36))
            inner.append(iw)
            inner.append(new Gtk.Label({ label, css_classes: ["finder-card-name"], halign: Gtk.Align.START }))
            inner.append(new Gtk.Label({ label: meta, css_classes: ["finder-card-meta"], halign: Gtk.Align.START }))
            const card = new Gtk.Button({ child: inner, css_classes: ["finder-card", "finder-smart-card"], hexpand: true })
            card.connect("clicked", go)
            smartRow.append(card)
        }
        page.append(smartRow)

        // Cloud locations on Home too, same honest states as the sidebar:
        // mounted opens the mount, offline mounts on click (error shown
        // in the sidebar row).
        if (cloudAccounts.length) {
            page.append(new Gtk.Label({ label: "Cloud", css_classes: ["finder-home-section"], halign: Gtk.Align.START }))
            const cloudRowBox = new Gtk.Box({ spacing: 14, homogeneous: true, css_classes: ["finder-card-row"] })
            for (const acct of cloudAccounts) {
                const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 3 })
                const iw = new Gtk.Box({ halign: Gtk.Align.START, css_classes: ["finder-smart-icon"] })
                iw.append(cloudLogo(acct, 36))
                inner.append(iw)
                inner.append(new Gtk.Label({ label: displayLabel(acct), css_classes: ["finder-card-name"], halign: Gtk.Align.START }))
                inner.append(new Gtk.Label({
                    label: cloudMounting.has(acct.name) ? "Mounting…"
                        : acct.mounted ? providerLabel(acct.provider)
                        : "Offline — click to mount",
                    css_classes: ["finder-card-meta"], halign: Gtk.Align.START,
                }))
                const card = new Gtk.Button({ child: inner, css_classes: ["finder-card", "finder-smart-card"], hexpand: true })
                card.connect("clicked", () => openCloudAccount(acct))
                cloudRowBox.append(card)
            }
            page.append(cloudRowBox)
        }
        return scrolled(page)
    }

    const isHomeDash = () => !special && !query && current === HOME && view === "icon" && homeTab === "home"

    function applySidebarSelection() {
        // Sidebar selection follows the place we are in, if any. A cloud
        // row stays lit anywhere inside its mount.
        for (const [id, btn] of sideRows) {
            const place = places.find(pl => pl.id === id)
            const on = place ? (place.special ? special === place.special : (!special && place.path === current))
                : id === "root" ? current === "/" && !special
                : id === "trash" ? current === TRASH_DIR && !special
                : id.startsWith("cloud:")
                    ? !special && (current === id.slice(6) || current.startsWith(id.slice(6) + "/"))
                : id === `mount:${current}`
            if (on) btn.add_css_class("selected"); else btn.remove_css_class("selected")
        }
    }

    function render() {
        const list = visible()
        clearChildren(contentHost)
        contentHost.append(isHomeDash() ? renderHome()
            : view === "icon" ? renderIcon(list)
            : view === "list" ? renderList(list)
            : view === "column" ? renderColumn(list)
            : renderGallery(list))
        for (const [mode, b] of viewBtns) {
            if (mode === view) b.add_css_class("active"); else b.remove_css_class("active")
        }
        applySidebarSelection()
        emptyTrashBtn.visible = !special && current === TRASH_DIR
        // Path bar: clickable crumbs from / to here.
        clearChildren(pathBar)
        if (special) {
            pathBar.append(new Gtk.Label({ label: special === "recents" ? "Recents" : "Applications", css_classes: ["finder-crumb-label"] }))
        } else {
            const parts = current.split("/").filter(Boolean)
            const crumb = (label: string, path: string, glyph: Glyph) => {
                const inner = new Gtk.Box({ spacing: 5 })
                inner.append(drawGlyph(glyph, 15))
                inner.append(new Gtk.Label({ label, css_classes: ["finder-crumb-label"] }))
                const b = new Gtk.Button({ child: inner, css_classes: ["finder-crumb"] })
                b.connect("clicked", () => navigate(path))
                pathBar.append(b)
                pathBar.append(new Gtk.Label({ label: "›", css_classes: ["finder-crumb-sep"] }))
            }
            crumb(GLib.get_host_name(), "/", "drive")
            let acc = ""
            for (const part of parts) { acc += `/${part}`; crumb(part, acc, acc === HOME ? "home" : "folder") }
            const last = pathBar.get_last_child()
            if (last) pathBar.remove(last)
        }
        const avail = availableSpace(special ? HOME : current)
        const count = `${list.length} item${list.length === 1 ? "" : "s"}`
        statusBar.label = query
            ? `${count} found${avail ? `, ${avail}` : ""}`
            : selected
                ? `1 of ${count} selected${avail ? `, ${avail}` : ""}`
                : `${count}${avail ? `, ${avail}` : ""}`
        backBtn.sensitive = histIdx > 0
        fwdBtn.sensitive = histIdx < history.length - 1
        newFolderBtn.sensitive = !special && !query && !isHomeDash()
        // Storage bar follows the volume we are standing on.
        const storage = storageInfo(special ? HOME : current)
        storageBox.visible = storage !== null
        if (storage) {
            storageBar.fraction = Math.min(1, Math.max(0, 1 - storage.free / storage.total))
            storageLabel.label = `${formatSize(storage.free)} available of ${formatSize(storage.total)}`
        }
    }

    function load() {
        entries = special === "recents" ? listRecents()
            : special === "applications" ? listApplications()
            : listDir(current)
        titleLabel.label = special === "recents" ? "Recents"
            : special === "applications" ? "Applications"
            : current === "/" ? GLib.get_host_name()
            : current === HOME ? "Home"
            : current === moviesDir ? "Movies"
            : current === TRASH_DIR ? "Trash"
            : current.split("/").filter(Boolean).pop() ?? "Finder"
    }

    function navigate(path: string, sp: Place["special"] = null, push = true) {
        current = path
        special = sp
        selected = null
        if (path === HOME && !sp) homeTab = "home"
        if (query) { query = ""; searchInput.text = "" }
        if (push) {
            history.splice(histIdx + 1)
            history.push(sp ? `special:${sp}` : path)
            histIdx = history.length - 1
        }
        load(); render()
    }

    const goHistory = (delta: number) => {
        const next = histIdx + delta
        if (next < 0 || next >= history.length) return
        histIdx = next
        const target = history[histIdx]
        if (target.startsWith("special:")) navigate(HOME, target.slice(8) as Place["special"], false)
        else navigate(target, null, false)
    }
    backBtn.connect("clicked", () => goHistory(-1))
    fwdBtn.connect("clicked", () => goHistory(1))

    function setView(v: ViewMode) { view = v; render() }

    searchInput.connect("changed", () => { query = searchInput.text.trim(); selected = null; render() })
    const keys = new Gtk.EventControllerKey()
    keys.connect("key-pressed", (_c: any, keyval: number, _code: number, state: Gdk.ModifierType) => {
        const ctrl = (state & Gdk.ModifierType.CONTROL_MASK) !== 0
        if (ctrl && keyval === Gdk.KEY_f) { searchInput.grab_focus(); return true }
        if (ctrl && (state & Gdk.ModifierType.SHIFT_MASK) !== 0 && keyval === Gdk.KEY_N) {
            newFolderBtn.emit("clicked"); return true
        }
        if (ctrl && keyval === Gdk.KEY_bracketleft) { goHistory(-1); return true }
        if (ctrl && keyval === Gdk.KEY_bracketright) { goHistory(1); return true }
        if (keyval === Gdk.KEY_Return && selected) { openEntry(selected); return true }
        // Ctrl+Backspace = Move to Trash, Ctrl+Shift+Backspace = Delete.
        // Both go through the system guard: a cloud mount root, a mass
        // cloud delete or a system file stops at its modal first.
        if (ctrl && (keyval === Gdk.KEY_BackSpace || keyval === Gdk.KEY_Delete)
            && selected && !searchInput.has_focus) {
            const shift = (state & Gdk.ModifierType.SHIFT_MASK) !== 0
            const target = selected
            void guardDelete([target.path], shift ? "delete" : "trash")
                .then(r => { if (r.done) { selected = null; load(); render() } })
                .catch(err => {
                    console.warn("[Finder] guarded delete failed:", target.path, err)
                    statusBar.label = `Could not ${shift ? "delete" : "trash"} “${target.name}”: ${String(err?.message ?? err).split("\n")[0]}`
                })
            return true
        }
        if (keyval === Gdk.KEY_Escape && query) { searchInput.text = ""; return true }
        return false
    })
    root.add_controller(keys)

    emptyTrashBtn.connect("clicked", () => {
        // Guarded: system files or cloud files in the Trash stop at the
        // modal (emptying destroys the cloud copy for good).
        void guardEmptyTrash()
            .then(r => { if (r.done) { selected = null; load(); render() } })
            .catch(err => {
                console.warn("[Finder] empty trash failed:", err)
                statusBar.label = `Could not empty the Trash: ${String(err?.message ?? err).split("\n")[0]}`
            })
    })

    newFolderBtn.connect("clicked", () => {
        if (special) return
        let name = "untitled folder"
        for (let i = 2; GLib.file_test(`${current}/${name}`, GLib.FileTest.EXISTS); i++) name = `untitled folder ${i}`
        try {
            Gio.File.new_for_path(`${current}/${name}`).make_directory(null)
            load(); render()
        } catch (err) { console.warn("[Finder] new folder failed:", err) }
    })

    navigate(initialPath)
    renderLocations()
    void refreshCloud()
    // Refresh on mount change: watch ~/Cloud (and HOME, for ~/Cloud
    // appearing) plus a slow 20 s poll for backend state changes the
    // filesystem cannot see (a mount going offline). No busy loop.
    let cloudMonitor: Gio.FileMonitor | null = null
    let cloudDebounce = 0
    const watchCloud = () => {
        try {
            cloudMonitor?.cancel()
            const dir = GLib.file_test(`${HOME}/Cloud`, GLib.FileTest.IS_DIR) ? `${HOME}/Cloud` : HOME
            cloudMonitor = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.NONE, null)
            cloudMonitor.connect("changed", () => {
                if (cloudDebounce) GLib.source_remove(cloudDebounce)
                cloudDebounce = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                    cloudDebounce = 0
                    watchCloud()
                    void refreshCloud()
                    return GLib.SOURCE_REMOVE
                })
            })
        } catch { cloudMonitor = null /* poll still covers it */ }
    }
    watchCloud()
    const cloudPoll = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
        void refreshCloud()
        return GLib.SOURCE_CONTINUE
    })
    root.connect("destroy", () => {
        GLib.source_remove(cloudPoll)
        if (cloudDebounce) GLib.source_remove(cloudDebounce)
        cloudMonitor?.cancel()
    })
    return {
        widget: root, navigate: (p: string) => navigate(p), setView,
        showAllItems: () => { homeTab = "all"; render() },
        search: (q: string) => { searchInput.text = q },
        refreshLocations: () => { void refreshCloud(true) },
        titleLabel, controlsEnd,
    }
}

// ── Window (singleton, destroyed on close like About) ─────────────────────────
let _instance: Gtk.Window | null = null
let _handle: FinderHandle | null = null

/** A launch argument as a folder: plain path, file:// URI (the .desktop
 *  %U / xdg-open route), trash:///, or nothing (Home). A file path opens
 *  its containing folder; anything unusable falls back to Home rather
 *  than an empty window. */
export function finderPathArg(arg?: string): string {
    if (!arg) return HOME
    let path = arg
    if (path === "trash:///" || path === "trash://") return TRASH_DIR
    if (path.startsWith("file://")) {
        try { path = Gio.File.new_for_uri(path).get_path() ?? HOME } catch { return HOME }
    }
    if (path === "~") path = HOME
    else if (path.startsWith("~/")) path = `${HOME}/${path.slice(2)}`
    if (GLib.file_test(path, GLib.FileTest.IS_DIR)) return path
    const parent = path.slice(0, path.lastIndexOf("/")) || "/"
    return GLib.file_test(parent, GLib.FileTest.IS_DIR) ? parent : HOME
}

export default function FinderWindow(arg?: string): Gtk.Window | null {
    const initialPath = finderPathArg(arg)
    if (_instance) {
        _handle?.refreshLocations() // mount state may have changed while hidden
        if (arg) _handle?.navigate(initialPath)
        _instance.present()
        return _instance
    }
    const finder = buildFinder(initialPath)
    _handle = finder
    const shell = VeltrixWindow({
        app,
        title: "Files",
        name: "veltrix-finder",
        appId: "veltrix-finder",
        cssClasses: ["veltrix-finder-window"],
        glassClasses: ["finder-window-card"],
        content: finder.widget,
        closeMode: "destroy",
        defaultWidth: 1080,
        defaultHeight: 680,
        onClose: () => { _instance = null; _handle = null },
    })
    const win = shell.window
    _instance = win
    const slot = controlsSlotWidget(Gtk.Align.END)
    const controls = normalWindowControls(win)
    finder.controlsEnd.append(slot)
    finder.controlsEnd.append(controls)
    attachWindowControls(win, [
        { widget: slot, when: () => true },
    ], [
        { widget: controls, when: () => true },
    ], ["close", "minimize", "maximize"])
    win.present()
    return win
}
