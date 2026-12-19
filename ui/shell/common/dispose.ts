import Gtk from "gi://Gtk?version=4.0"
import { safeDisconnect } from "../core/signals"

/**
 * Disposal for widgets the shell builds and then DISCARDS (A11, 2026-12-19).
 *
 * `parent.remove(child)` alone does not free a widget here: half the shell
 * subscribes to singletons (Theme, the compositor, Status, a service watcher),
 * and a singleton's handler list roots the closure — and with it the widget —
 * forever. The widget's own "destroy" cleanup therefore never fires, because
 * destroy is only emitted at dispose, and dispose only happens once nothing
 * references it. Every closed unpinned dock app, every bar layout sync's
 * tooltips and every clipboard keystroke's rows leaked that way, still
 * running their sync() on every compositor/theme emission.
 *
 * The rule: a widget that is being thrown away is `disposeWidget`ed, never
 * merely removed. A widget that will be RE-PARENTED (the tray icons and
 * search in the bar row, the system menu's two pages, Settings' cached
 * pages) is removed only — disposing it would kill the subscriptions it
 * needs when it comes back. Subscriptions that must survive a re-parent go
 * through `bindWhileRealized` (ui/lib/veltrix-kit/lifetime.ts) instead.
 *
 * `run_dispose()` is what gtk_widget_destroy() did in GTK3: it runs the
 * teardown NOW — "destroy" handlers fire, children are disposed, popovers
 * parented to the widget (every tooltip) go with it. app.ts's dock rebuild
 * measured the same thing for a whole window (2026-09-29).
 */
export function disposeWidget(widget: Gtk.Widget | null | undefined): void {
    if (!widget) return
    const w = widget as any
    // A ScaleRevealer/MorphRevealer keeps its child parented to itself and
    // only `dismantle()` drops its tick callbacks and unparents that child
    // (a JS vfunc_dispose never runs under GC — see ScaleRevealer). Capture
    // the child first: dismantle orphans it, and an orphaned child with a
    // singleton subscription is the leak this file exists to stop.
    const inner: Gtk.Widget | null =
        typeof w.dismantle === "function" ? (w.child ?? null) : null
    // MorphRevealer ghosts are children dismantle() only unparents; a ghost
    // compact subscribes to its service, so orphaned ghosts root themselves.
    const ghosts: Gtk.Widget[] = [
        ...((w.pairs ?? []) as any[]).map(pair => pair?.ghost).filter(Boolean),
        ...((w.sourceGhosts ?? []) as Gtk.Widget[]),
    ]
    try { w.dismantle?.() } catch { /* already dismantled */ }
    if (inner && inner !== widget) disposeWidget(inner)
    for (const ghost of ghosts) if (ghost !== widget) disposeWidget(ghost)
    // Through the parent's own remove() where it has one: a Gtk.ListBox /
    // FlowBox keeps selection and row bookkeeping that a bare unparent()
    // would leave pointing at a disposed row.
    const parent = widget.get_parent() as any
    try {
        if (parent && typeof parent.remove === "function") parent.remove(widget)
        else widget.unparent()
    } catch { try { widget.unparent() } catch { /* not parented */ } }
    try { widget.run_dispose() } catch { /* already disposed */ }
}

/** Remove AND dispose every child of `parent` — a list being rebuilt from
 *  scratch. `keep` names children that are re-appended later (a reused
 *  empty-state label): those are only removed. */
export function clearChildren(
    parent: Gtk.Widget,
    keep?: ReadonlySet<Gtk.Widget>,
): void {
    let child = parent.get_first_child()
    while (child) {
        const next = child.get_next_sibling()
        if (keep?.has(child)) {
            try { (parent as any).remove(child) } catch { child.unparent() }
        } else {
            disposeWidget(child)
        }
        child = next
    }
}

/**
 * The subscriptions one surface took on singletons, dropped together when
 * the surface is destroyed. For the per-monitor surfaces (bar, dock and
 * everything built inside them): hotplug disposal runs the window's
 * destroy, but a handler left on Theme/Status/the compositor would keep
 * firing into the disposed tree — and root it — for the rest of the
 * session. Builders that own a root widget pass it and the bag hooks its
 * "destroy" itself; `dispose()` is for the caller that tears down by hand.
 */
export interface SubscriptionBag {
    /** `obj.connect(signal, cb)`, disconnected on dispose. Returns the id. */
    connect(obj: any, signal: string, cb: (...args: any[]) => any): number
    /** A watcher that already returns its disposer (`watchNotified`, a
     *  settings `subscribe`, …). Void/undefined returns are ignored, so a
     *  watcher that cannot be undone can still be handed over — it just
     *  stays the caller's known leak, named at the call site. */
    add(disposer: (() => void) | void | undefined): void
    dispose(): void
}

export function subscriptionBag(root?: Gtk.Widget): SubscriptionBag {
    const disposers: Array<() => void> = []
    let disposed = false
    const bag: SubscriptionBag = {
        connect(obj, signal, cb) {
            const id = obj.connect(signal, cb)
            disposers.push(() => safeDisconnect(obj, id))
            return id
        },
        add(disposer) {
            if (typeof disposer === "function") disposers.push(disposer)
        },
        dispose() {
            if (disposed) return
            disposed = true
            for (const off of disposers.splice(0)) {
                try { off() } catch { /* one bad disposer must not strand the rest */ }
            }
        },
    }
    root?.connect("destroy", () => bag.dispose())
    return bag
}
