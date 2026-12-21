#!/usr/bin/env node
/*
 * wifi-band-check — fixtures for core/wifi-band.ts, the AP selection the
 * network list offers per SSID.
 *
 * The promise under test (Wi-Fi audit, 2026-12-19): a dual-band router's
 * 5/6 GHz radio is offered over its stronger-reading 2.4 GHz one when the
 * fast band is decent, and a genuinely weak fast radio falls back to the
 * stronger slow one instead of stranding the user. The control at the end
 * replays the OLD strongest-wins rule on the same fixtures and requires
 * it to pick the slow band — a check the old code would also pass proves
 * nothing.
 */
import { loadPure, checker } from "./pure-module.mjs"

const { bandRank, preferAp } = await loadPure("ui/shell/core/wifi-band.ts")
const c = checker("wifi-band-check")

const ap = (frequency, strength) => ({ frequency, strength })
const G24 = 2437, G5 = 5180, G6 = 6105

// Band boundaries match freqBand() in NetworkService.
c.eq([bandRank(G24), bandRank(G5), bandRank(G6)], [0, 1, 2], "2.4 < 5 < 6 GHz ranks")
c.eq(bandRank(5925), 2, "5925 MHz is 6 GHz")
c.eq(bandRank(4900), 1, "4900 MHz is 5 GHz")

// The audit case: 2.4 GHz reads stronger at the same chair, 5 GHz wins.
c.eq(preferAp(ap(G24, 85), ap(G5, 70)).frequency, G5, "dual-band: decent 5 GHz beats stronger 2.4 GHz")
c.eq(preferAp(ap(G5, 70), ap(G24, 85)).frequency, G5, "…in either argument order")
// Decent in absolute terms wins outright, however strong 2.4 reads.
c.eq(preferAp(ap(G24, 100), ap(G5, 56)).frequency, G5, "5 GHz at 56 beats 2.4 GHz at 100")
// Close behind, below the floor but above the minimum: margin carries it.
c.eq(preferAp(ap(G24, 60), ap(G5, 50)).frequency, G5, "5 GHz within the margin wins below the floor")

// Weak fast radio falls back — never strand the user.
c.eq(preferAp(ap(G24, 90), ap(G5, 40)).frequency, G24, "weak 5 GHz (40) falls back to strong 2.4 GHz")
c.eq(preferAp(ap(G24, 50), ap(G5, 40)).frequency, G24, "5 GHz below the minimum loses even within the margin")
c.eq(preferAp(ap(G24, 95), ap(G5, 46)).frequency, G24, "5 GHz far behind (49 points) falls back")

// 6 GHz over 5 GHz, same rules.
c.eq(preferAp(ap(G5, 85), ap(G6, 70)).frequency, G6, "decent 6 GHz beats stronger 5 GHz")
c.eq(preferAp(ap(G5, 90), ap(G6, 40)).frequency, G5, "weak 6 GHz falls back to 5 GHz")

// Single-band / same-band behaviour is unchanged: stronger wins.
c.eq(preferAp(ap(G24, 60), ap(2412, 80)).strength, 80, "same band: stronger wins")
c.eq(preferAp(ap(G5, 80), ap(5745, 60)).strength, 80, "same fast band: stronger wins")
c.eq(preferAp(ap(G24, 42), ap(G24, 42)).strength, 42, "only one radio: it is offered")

// Ties are deterministic, not list-order.
c.eq(preferAp(ap(G24, 40), ap(G5, 40)).frequency, G5, "equal strength: faster band wins")
c.eq(preferAp(ap(G5, 40), ap(G24, 40)).frequency, G5, "…in either argument order")
c.eq(preferAp(ap(2412, 60), ap(G24, 60)).frequency, G24, "same-band tie keeps the incumbent")

// Degenerate inputs can never make a network vanish (2.3.1 "scan shows
// nothing" hunt, 2026-12-21): selection always returns one of its inputs,
// whatever NM reports — unknown/zero frequency reads as 2.4 GHz rank,
// strength extremes still pick somebody, a 2.4-only world is untouched.
c.eq(preferAp(ap(0, 50), ap(G24, 60)).strength, 60, "unknown freq (0): stronger wins, nobody dropped")
c.eq(preferAp(ap(0, 90), ap(G5, 70)).frequency, G5, "unknown freq vs decent 5 GHz: 5 GHz offered")
c.eq(preferAp(ap(G24, 0), ap(G5, 0)).frequency, G5, "both strength 0: one is still offered")
c.eq(preferAp(ap(G24, 100), ap(G5, 100)).frequency, G5, "both strength 100: faster band offered")
c.eq(preferAp(ap(2412, 30), ap(2462, 31)).strength, 31, "2.4-only: stronger offered")

// Control: the old strongest-wins rule picks the slow band on the audit
// fixture — this check would have caught the bug.
const oldRule = (a, b) => (a.strength >= b.strength ? a : b)
c.eq(oldRule(ap(G24, 85), ap(G5, 70)).frequency, G24, "control: old strongest-wins picks 2.4 GHz (the bug)")

c.done()
