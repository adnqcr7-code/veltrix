#!/usr/bin/env node
/*
 * update-sources-check — fixtures for core/update-sources.ts.
 *
 * Real output shapes, including the awkward exits: checkupdates' 2 for
 * "none", pacman -Qu's 1-with-empty, yay's warnings around the list.
 * The control half: garbage and error exits must read as "could not
 * tell" (null), never as a confident zero.
 */
import { loadPure, checker } from "./pure-module.mjs"

const { parseCheckupdates, parsePacmanQu, parseAurQua, parseFlatpakUpdates, summarize, formatCounts } =
    await loadPure("ui/shell/core/update-sources.ts")
const c = checker("update-sources-check")

const LIST = "linux 6.12.1-1 -> 6.12.4-1\nmesa 1:24.2.7-1 -> 1:24.3.1-1\ngtk4 1:4.16.3-1 -> 1:4.16.5-1\n"

c.eq(parseCheckupdates(LIST, 0), 3, "checkupdates counts its list")
c.eq(parseCheckupdates("", 2), 0, "checkupdates exit 2 means none pending")
c.eq(parseCheckupdates("", 1), null, "checkupdates error is not a zero")
c.eq(parseCheckupdates("error: failed to synchronize\n", 1), null, "sync failure is not a zero")

c.eq(parsePacmanQu(LIST, 0), 3, "pacman -Qu counts its list")
c.eq(parsePacmanQu("", 1), 0, "pacman -Qu empty exit 1 means none")
c.eq(parsePacmanQu("error: no usable package repositories\n", 1), null, "pacman error is not a zero")

c.eq(parseAurQua("yay-bin 12.3.5-1 -> 12.4.1-1\n", 0), 1, "AUR helper counts its list")
c.eq(parseAurQua(":: Searching AUR for updates...\nfoo 1-1 -> 2-1\n", 0), 1,
    "helper chatter around the list is not counted")
c.eq(parseAurQua("", 1), 0, "AUR helper exit 1 empty means none")

c.eq(parseFlatpakUpdates("org.mozilla.firefox\norg.gimp.GIMP\n", 0), 2, "flatpak counts app ids")
c.eq(parseFlatpakUpdates("", 0), 0, "flatpak empty means none")
c.eq(parseFlatpakUpdates("error: No remote refs found\n", 1), null, "flatpak error is not a zero")
c.eq(parseFlatpakUpdates("Name\norg.mozilla.firefox\n", 0), 1, "a header line is not an update")

const s = summarize({ pacman: 12, aur: null, flatpak: 2 })
c.eq(s.total, 14, "total sums only answered sources")
c.check(s.answered, "answered when a source replied")
c.check(!summarize({ pacman: null, aur: null, flatpak: null }).answered,
    "no source answered is distinguishable from up-to-date")
c.eq(formatCounts(s), "pacman 12 · Flatpak 2", "absent sources are omitted, not zeroed")
c.eq(formatCounts(summarize({ pacman: 0, aur: 0, flatpak: 0 })),
    "pacman 0 · AUR 0 · Flatpak 0", "real zeros still show")

c.done()
