#!/usr/bin/env node
/*
 * clipboard-pins-check — fixtures for core/clipboard-pins.ts.
 *
 * The properties that matter: hashes are stable and content-shaped (the
 * contents themselves never persist), the pin list is capped and
 * sanitized, pinned entries sort first without shuffling the rest, and
 * search narrows word by word.
 */
import { loadPure, checker } from "./pure-module.mjs"

const { hashPreview, togglePin, sanitizePins, sortPinnedFirst, filterEntries, MAX_PINS } =
    await loadPure("ui/shell/core/clipboard-pins.ts")
const c = checker("clipboard-pins-check")

c.eq(hashPreview("hello"), hashPreview("hello"), "hash is stable")
c.check(hashPreview("hello") !== hashPreview("hellp"), "different previews hash differently")
c.check(/^[0-9a-f]{16}$/.test(hashPreview("x")), "hash shape is 16 hex chars")
c.check(!hashPreview("my secret password").includes("secret"), "hash carries no content")

let pins = []
pins = togglePin(pins, "aaa")
pins = togglePin(pins, "bbb")
c.eq(pins, ["aaa", "bbb"], "pins append oldest-first")
pins = togglePin(pins, "aaa")
c.eq(pins, ["bbb"], "toggling a pinned hash unpins it")

const many = Array.from({ length: MAX_PINS + 5 }, (_, i) => `h${i}`)
let capped = []
for (const h of many) capped = togglePin(capped, h)
c.eq(capped.length, MAX_PINS, "pin list is capped")
c.eq(capped[0], "h5", "the oldest pins fall off first")

c.eq(sanitizePins(["a", "a", 42, "", null, "b"]), ["a", "b"], "storage junk is sanitized")
c.eq(sanitizePins("nope"), [], "non-array storage sanitizes to empty")
c.eq(sanitizePins(many).length, MAX_PINS, "sanitize also caps")

const entries = ["one", "two", "three", "four"].map(preview => ({ preview }))
const sorted = sortPinnedFirst(entries, [hashPreview("two"), hashPreview("four")], e => hashPreview(e.preview))
c.eq(sorted.map(e => e.preview), ["four", "two", "one", "three"],
    "pinned first (newest pin first), rest in history order")
c.eq(sortPinnedFirst(entries, [], e => hashPreview(e.preview)).map(e => e.preview),
    ["one", "two", "three", "four"], "no pins, no shuffle")

const clips = ["git push origin", "git status", "npm run build"].map(preview => ({ preview }))
c.eq(filterEntries(clips, "git", e => e.preview).length, 2, "substring search")
c.eq(filterEntries(clips, "git push", e => e.preview).length, 1, "every word must match")
c.eq(filterEntries(clips, "GIT", e => e.preview).length, 2, "search is case-insensitive")
c.eq(filterEntries(clips, "  ", e => e.preview).length, 3, "blank search keeps everything")
c.eq(filterEntries(clips, "zzz", e => e.preview).length, 0, "no match, no rows")

c.done()
