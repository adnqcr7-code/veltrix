import GObject from "gi://GObject"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import {
    DesktopWidgetState, WidgetPrefs, WidgetTier, emptyState, parseState,
    serializeState, addDesktopWidget, removeDesktopWidget, moveDesktopWidget,
    resizeDesktopWidget, setPrefs,
} from "./desktop-widgets-logic"

// Persistence for desktop widgets + the editable-widget prefs (notes / custom
// text / custom command). One JSON file under the user's config dir, written
// atomically (replace_contents), so layout survives restart and a crash
// mid-write cannot leave a torn file. The CC's own layout stays in GSettings
// (CCLayoutManager) — this store never touches it.
//
// It deliberately does NOT import the widget registry: widgets import this
// store for their prefs, and registry → widget → store → registry would be a
// boot-time cycle. The desktop-capable id list is restated here for
// sanitising; a widget not listed is dropped on load rather than painted
// blank (see desktop-widgets-logic.sanitizeState).

export const DESKTOP_WIDGET_IDS: ReadonlySet<string> = new Set([
    "clock", "weather", "battery", "cpu_memory",
    "calendar", "notes", "custom_text", "custom_command",
])

const path = () => `${GLib.get_user_config_dir()}/veltrix/desktop-widgets.json`

class DesktopWidgetStore extends GObject.Object {
    static {
        GObject.registerClass({
            GTypeName: "DesktopWidgetStore",
            Signals: { "changed": {} },
        }, this)
    }

    private _state: DesktopWidgetState = emptyState()

    constructor() {
        super()
        this._state = this.load()
    }

    private load(): DesktopWidgetState {
        try {
            const [, contents] = Gio.File.new_for_path(path()).load_contents(null)
            return parseState(new TextDecoder().decode(contents), DESKTOP_WIDGET_IDS)
        } catch {
            return emptyState() // first run, or unreadable — start clean, never crash boot
        }
    }

    private save(previous?: DesktopWidgetState) {
        try {
            const file = Gio.File.new_for_path(path())
            const dir = file.get_parent()
            if (dir && !dir.query_exists(null)) dir.make_directory_with_parents(null)
            file.replace_contents(
                new TextEncoder().encode(serializeState(this._state)),
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null,
            )
        } catch (e) {
            console.error("[DesktopWidgets] save failed:", e)
            if (previous) { this._state = previous; return false }
        }
        this.emit("changed")
        return true
    }

    get state(): DesktopWidgetState { return this._state }
    get desktop() { return this._state.desktop }
    get prefs(): WidgetPrefs { return this._state.prefs }
    hasDesktop(widgetId: string): boolean {
        return this._state.desktop.some(d => d.widgetId === widgetId)
    }

    add(widgetId: string, size: WidgetTier, screen: { w: number; h: number }, message?: string) {
        const previous = this._state
        this._state = addDesktopWidget(previous, widgetId, size, screen, undefined, message)
        return this.save(previous)
    }

    remove(uid: string) {
        this._state = removeDesktopWidget(this._state, uid)
        this.save()
    }

    move(uid: string, x: number, y: number, screen: { w: number; h: number }) {
        this._state = moveDesktopWidget(this._state, uid, x, y, screen)
        this.save()
    }

    resize(uid: string, size: WidgetTier, screen: { w: number; h: number }) {
        this._state = resizeDesktopWidget(this._state, uid, size, screen)
        this.save()
    }

    setPrefs(patch: Partial<WidgetPrefs>) {
        this._state = setPrefs(this._state, patch)
        this.save()
    }

    /** Subscribe helper with disposer, matching widget subscribe vocabulary. */
    watch(cb: () => void): () => void {
        let id = this.connect("changed", cb)
        return () => {
            if (!id) return
            const handler = id
            id = 0
            this.disconnect(handler)
        }
    }
}

export const desktopWidgetStore = new DesktopWidgetStore()
export default desktopWidgetStore
