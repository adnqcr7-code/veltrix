// wifi-band — which radio of a multi-band network the list offers first.
//
// Pure and import-free on purpose (the prism-actions / clipboard-pins
// pattern): scripts/ci/wifi-band-check.mjs bundles this file alone and
// fixture-tests the selection without a desktop or a radio.
//
// The bug this fixes (Wi-Fi audit, 2026-12-19): the network list kept only
// the STRONGEST access point per SSID. On a dual-band router the 2.4 GHz
// radio almost always reads stronger than 5 GHz at the same spot — lower
// frequency, less wall loss — so the row the user tapped, and the AP
// NetworkManager first associated to, was usually the slow, congested
// band. Strength is not speed: a 5/6 GHz AP at a decent strength beats a
// stronger 2.4 GHz one almost every time.
//
// Selection ONLY. Nothing here pins a band or BSSID in the saved profile —
// roaming and autoconnect stay free to move the machine to whichever radio
// is best later (a pinned profile strands a laptop on a far 5 GHz radio
// when it walks away from the router).

/** The two facts selection needs from an access point. NM.AccessPoint has both. */
export interface BandCandidate {
    /** Centre frequency in MHz, as NM reports it. */
    frequency: number
    /** Signal strength 0–100, as NM reports it. */
    strength: number
}

/** Band rank: 6 GHz > 5 GHz > 2.4 GHz. Boundaries match freqBand(). */
export function bandRank(frequency: number): 0 | 1 | 2 {
    if (frequency >= 5925) return 2
    if (frequency >= 4900) return 1
    return 0
}

/**
 * How much weaker a faster band may read and still win, in NM strength
 * points. 2.4 GHz reading ~10–20 points above 5 GHz at the same chair is
 * normal physics, not a better connection; 15 keeps the preference inside
 * that while still falling back when the fast radio is genuinely far.
 */
export const BAND_PREFERENCE_MARGIN = 15

/**
 * At or above this strength a fast band wins outright, however strong the
 * slow one reads: 5 GHz at 70 is a fast connection, and a 2.4 GHz radio
 * reading 95 next to it does not make it faster. (55 is also
 * signalLevel's two-arc threshold — the list icon and the selection agree
 * on "decent".)
 */
export const BAND_PREFERENCE_FLOOR = 55

/**
 * Below the floor, a fast band may still win on the margin — but never
 * below this: a 5 GHz AP at 35 will drop and retry where a 2.4 GHz AP at
 * 45 holds, and offering it strands the user on the flaky radio.
 */
export const BAND_PREFERENCE_MINIMUM = 45

/**
 * The AP to offer of `a`/`b` for the same SSID.
 *
 * Same band: stronger wins, as before. Different bands: the faster band
 * wins when it is decent in absolute terms (≥ FLOOR), or close behind the
 * slower one (within MARGIN, and at least MINIMUM). Otherwise the
 * stronger AP wins — a weak fast radio never strands the user.
 */
export function preferAp<A extends BandCandidate>(a: A, b: A): A {
    const ra = bandRank(a.frequency)
    const rb = bandRank(b.frequency)
    // Ties are deterministic, never list-order: same band keeps `b` (the
    // incumbent in a fold), cross-band at equal strength takes the faster
    // radio — same stability, more speed.
    if (ra === rb) return a.strength > b.strength ? a : b
    const fast = ra > rb ? a : b
    const slow = ra > rb ? b : a
    if (fast.strength >= BAND_PREFERENCE_FLOOR
        || (fast.strength >= BAND_PREFERENCE_MINIMUM
            && fast.strength >= slow.strength - BAND_PREFERENCE_MARGIN)
        || fast.strength === slow.strength)
        return fast
    return a.strength > b.strength ? a : b
}
