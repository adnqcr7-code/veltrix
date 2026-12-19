import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import { NotificationCapsule } from "./NotificationCenter"
import { GRID_WIDTH } from "./CCLayoutManager"
import { ScaleRevealer, attachSwipeDismiss } from "../../common/ScaleRevealer"
import notifConfig from "../../core/NotifConfig"
import { type Notification, getNotification, isCritical, dontDisturb, watchNotified, watchResolved } from "../../core/NotifService"
import status from "../../core/Status"
import { disposeWidget, subscriptionBag } from "../../common/dispose"

const MAX_VISIBLE = 4       // cap stacked banners; oldest gets retired first
const ANIM_MS = 300         // grow/shrink in+out duration

// Which monitor claimed a banner when the resolver could not name one
// (A12): first widget to process the notification owns it, so an unknown
// focused monitor degrades to one banner somewhere, never one per screen.
const bannerClaims = new Map<number, string>()

export function NotificationPopupsWidget(connector = "") {
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 16,   // between the banners' glass (12 between their boxes until #762)
        css_classes: ["notif-popup-container"],
        valign: Gtk.Align.START,
        halign: Gtk.Align.CENTER,
        // Same width as the NC cards (one NotificationCapsule, one size).
        // Position (top margin, centered) is owned by Bar.tsx — top-CENTER,
        // 6 px under the top edge, phone-style (Adnan, 2026-11-13).
        width_request: GRID_WIDTH,
    })

    interface Entry { revealer: ScaleRevealer, capsule: Gtk.Widget, order: number, n: Notification }
    const entries = new Map<number, Entry>()
    const timerMap = new Map<number, number>()
    let orderSeq = 0

    // Bar owns the layer-shell input region and only re-stamps it on overlay
    // open/close — so a banner appearing with no panel open sits OUTSIDE the
    // region (just the bar strip) and the pointer passes through it: no
    // close, no swipe, no actions. Bar wires (box as any).onStackChanged to its
    // updateInputRegion; we fire it whenever the stack settles at a new size.
    // Deferred a frame (and coalesced) so it reads the settled allocation, not
    // the mid-animation one — the banner is only clickable once fully slid in
    // anyway, and a burst of banners re-stamps once.
    let stampPending = false
    const notifyStackChanged = () => {
        if (stampPending) return
        stampPending = true
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            stampPending = false
            ;(box as any).onStackChanged?.()
            return GLib.SOURCE_REMOVE
        })
    }

    const clearTimer = (id: number) => {
        const timer = timerMap.get(id)
        if (timer) { GLib.source_remove(timer); timerMap.delete(id) }
    }

    // Auto-dismiss countdown; restarted on hover-leave so a banner can't vanish
    // while the pointer is on it. freedesktop expiry semantics: CRITICAL never
    // auto-expires (it stays until acted on, as GNOME's do),
    // expire_timeout 0 = never, >0 = app-requested ms, -1 = our default.
    const startTimer = (id: number, n: Notification) => {
        clearTimer(id)
        if (isCritical(n) || n.expire_timeout === 0) return
        const ms = n.expire_timeout > 0 ? n.expire_timeout : notifConfig.popupTimeoutMs
        timerMap.set(id, GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            timerMap.delete(id)
            animateOut(id)
            return GLib.SOURCE_REMOVE
        }))
    }

    // Hard remove — collapse done, drop from the tree.
    const hardRemove = (id: number) => {
        clearTimer(id)
        const entry = entries.get(id)
        if (entry) {
            // Disposed, not dismantled-and-dropped (A11): the capsule
            // inside subscribes to Theme and rooted itself there.
            disposeWidget(entry.revealer)
            entries.delete(id)
            if (bannerClaims.get(id) === connector) bannerClaims.delete(id)
            notifyStackChanged()   // stack shrank — re-stamp the input region
        }
    }

    // Terminal retire: the banner leaves the screen for good. A `transient`
    // notification lives only as long as its banner (freedesktop: excluded from
    // persistence — the NC filters them out too), so drop it from notifd here;
    // get_notification is null when it was already dismissed (resolved path).
    const retireEntry = (id: number) => {
        const entry = entries.get(id)
        hardRemove(id)
        if (entry?.n.transient && getNotification(id)) entry.n.dismiss()
    }

    // Animated dismiss: slide back up out of view, then drop the widget.
    const animateOut = (id: number) => {
        clearTimer(id)
        const entry = entries.get(id)
        if (!entry) return
        entry.revealer.reveal(false, () => retireEntry(id))
    }

    // Capsule + its banner behaviours (hover pause, swipe). Factored out because
    // a replacement builds a fresh capsule into the EXISTING revealer.
    const buildCapsule = (n: Notification, id: number, revealer: ScaleRevealer) => {
        const capsule = NotificationCapsule({ n, isPopup: true, onClose: () => animateOut(id) })

        // Hover pauses the auto-dismiss; leaving restarts it.
        const motion = new Gtk.EventControllerMotion()
        motion.connect("enter", () => clearTimer(id))
        motion.connect("leave", () => { const e = entries.get(id); if (e) startTimer(id, e.n) })
        capsule.add_controller(motion)

        // Horizontal swipe to dismiss the banner (a non-transient notification
        // stays in the NC). The capsule also carries a release-phase tap-to-open;
        // the swipe claims the sequence to cancel it, and pauses the auto-dismiss
        // for the whole gesture. GRID_WIDTH + slop clears the card's box + the gap
        // to the screen edge on the fling.
        attachSwipeDismiss(capsule, revealer, {
            onSwipeStart: () => clearTimer(id),
            onDismiss: () => retireEntry(id),
            onRest: () => { const e = entries.get(id); if (e && !timerMap.has(id)) startTimer(id, e.n) },
            flingTo: GRID_WIDTH + 200,
        })
        return capsule
    }

    const onNotified = (id: number, replaced: boolean) => {
        // One banner, on one monitor (A12): the focused monitor's bar
        // builds it; every other bar stands down BEFORE the transient
        // dismissal below, which is the owning widget's call. Unknown
        // target: first claim wins (see bannerClaims).
        const target = status.resolvePanelMonitor("banner")
        if (target && target !== connector) return
        if (!target) {
            const claim = bannerClaims.get(id)
            if (claim && claim !== connector) return
            bannerClaims.set(id, connector)
        }
        const n = getNotification(id)
        if (!n) return
        // CRITICAL cuts through DND (that's what critical is for — battery dying), and
        // an open CC/NC still
        // suppresses banners (the user is looking right there). Held back is not lost:
        // the notification is in the centre.
        const dndSuppressed = dontDisturb() && !isCritical(n)
        if (dndSuppressed || status.cc_open || status.nc_open) {
            // A transient that never gets its banner has nowhere else to live (the
            // NC excludes it) — drop it so it doesn't linger invisible in notifd.
            if (n.transient) n.dismiss()
            return
        }

        // Replacement with a live banner (progress updates): swap the capsule
        // inside the existing revealer — the banner keeps its slot in the stack
        // and doesn't replay the grow-in — and restart the countdown.
        const live = entries.get(id)
        if (replaced && live) {
            const capsule = buildCapsule(n, id, live.revealer)
            live.revealer.setChild(capsule)
            live.capsule = capsule; live.n = n
            notifyStackChanged()   // new content may change the height
            startTimer(id, n)
            return
        }

        hardRemove(id)

        // Phone-style entry (Adnan, 2026-11-13): the banner SLIDES DOWN from
        // the top edge — `riseFrom: 28` travels it 28 px downward as it
        // appears, pivoted top-center (the banners are top-CENTER now, not
        // top-right under the clock). `scaleFrom: 1` keeps it at full size
        // the whole way: no grow-from-small, no scale — just the slide. The
        // travel is paint-only (ScaleRevealer snapshots it and ends at
        // identity), so the click target never moves mid-slide (commandment
        // 9). Bar.tsx's visible-region pad (BANNER_PAD = 40) covers the
        // travel, or the banner is scissored mid-slide.
        // Chicken-and-egg: the swipe wiring needs the revealer, the revealer
        // needs a child — born with a stub, real capsule swapped in.
        const revealer = new ScaleRevealer(new Gtk.Box(), { duration: ANIM_MS, riseFrom: 28, scaleFrom: 1, pivot: "top-center" })
        const capsule = buildCapsule(n, id, revealer)
        revealer.setChild(capsule)

        box.append(revealer)
        entries.set(id, { revealer, capsule, order: orderSeq++, n })
        // The stack just went from empty to occupied. The input stamp above can
        // wait for its idle (a banner isn't clickable until it has grown in
        // anyway), but the bar's VISIBLE region cannot: it declares only the bar
        // strip while nothing else paints, and anything outside a declared region
        // is not drawn at all — an idle late means a banner that never appears.
        // Synchronous, and only ever in the safe direction (this clears it).
        ;(box as any).onContentAppeared?.()

        // Retire the oldest banners past the cap.
        if (entries.size > MAX_VISIBLE) {
            const sorted = Array.from(entries.entries()).sort((a, b) => a[1].order - b[1].order)
            for (let i = 0; i < sorted.length - MAX_VISIBLE; i++) animateOut(sorted[i][0])
        }

        // Re-stamp once the banner has fully slid in (its allocation is final
        // then, so the input region covers the whole capsule — close button,
        // actions, swipe area).
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { entries.get(id)?.revealer.reveal(true, notifyStackChanged); return GLib.SOURCE_REMOVE })
        startTimer(id, n)
    }

    const onResolved = (id: number) => animateOut(id)

    // New banners are already suppressed while the CC/NC is open (see onNotified),
    // but a banner ALREADY on screen would sit on top of the opening panel — the
    // banners are top-center and overlap the panel's corner. Retire live ones too.
    // (animateOut defers the map deletion to the reveal callback, so iterating here is safe.)
    // Only a panel on THIS monitor retires these banners (A12).
    const retireForPanel = () => {
        if ((status.cc_open || status.nc_open) && status.isPanelMonitor(connector))
            entries.forEach((_e, id) => animateOut(id))
    }
    const subs = subscriptionBag(box)
    subs.connect(status, "notify::cc-open", retireForPanel)
    subs.connect(status, "notify::nc-open", retireForPanel)

    subs.add(watchNotified((id, replaced) => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { onNotified(id, replaced); return GLib.SOURCE_REMOVE })))
    subs.add(watchResolved((id) => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => { onResolved(id); return GLib.SOURCE_REMOVE })))
    box.connect("destroy", () => {
        for (const timer of timerMap.values()) GLib.source_remove(timer)
        timerMap.clear()
        for (const [id, claim] of bannerClaims) if (claim === connector) bannerClaims.delete(id)
    })

    return box
}


