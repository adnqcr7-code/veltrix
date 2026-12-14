// update-sources — pending package-update counts, parsed pure.
//
// Veltrix's own release check (core/UpdateCheck.ts) answers "is there a
// new Veltrix?". This answers the neighbouring question an Arch user
// actually asks weekly: "how much is waiting in pacman / the AUR /
// Flatpak?" — as a COUNT, read-only, shown in Settings → About.
//
// The safety contract is the design:
//   - counting only. Nothing here can install, download a package, or
//     sync the system database: `checkupdates` (pacman-contrib) syncs
//     into a throwaway temp db precisely so the real one is untouched,
//     `pacman -Qu` reads the local sync db as-is, `yay/paru -Qua` and
//     `flatpak remote-ls --updates` are queries. No `-Sy`, no sudo, no
//     helper flags that mutate — ever, and the runner
//     (core/PackageUpdates.ts) hard-codes the argv.
//   - absent tool = omitted source (null), never an error row. A machine
//     without Flatpak does not have "Flatpak: unavailable" wrong with it.
//   - parsers count only lines in the documented shape; warnings and
//     headers a tool prints around the data are not updates.
//
// Pure and import-free; fixtures in scripts/ci/update-sources-check.mjs.

export interface PackageUpdateCounts {
    /** checkupdates / pacman -Qu; null when neither could answer. */
    pacman: number | null
    /** yay -Qua / paru -Qua; null when no AUR helper is installed. */
    aur: number | null
    /** flatpak remote-ls --updates; null when flatpak is absent. */
    flatpak: number | null
    /** Sum of the sources that answered. */
    total: number
    /** True when at least one source answered (total 0 then means
     *  "up to date", not "could not tell"). */
    answered: boolean
}

export function summarize(counts: Omit<PackageUpdateCounts, "total" | "answered">): PackageUpdateCounts {
    const parts = [counts.pacman, counts.aur, counts.flatpak].filter((n): n is number => n !== null)
    return {
        ...counts,
        total: parts.reduce((a, b) => a + b, 0),
        answered: parts.length > 0,
    }
}

// `name old-version -> new-version` — checkupdates, pacman -Qu and the
// AUR helpers' -Qua all print this shape, one package per line.
const UPGRADE_LINE = /^\S+\s+\S+\s+->\s+\S+$/

function countUpgradeLines(stdout: string): number {
    return stdout.split("\n").filter(l => UPGRADE_LINE.test(l.trim())).length
}

/** checkupdates: exit 0 = updates listed, exit 2 = none, anything else
 *  (1 = error, e.g. no network for its temp sync) = could not tell. */
export function parseCheckupdates(stdout: string, exitCode: number): number | null {
    if (exitCode === 2) return 0
    if (exitCode !== 0) return null
    return countUpgradeLines(stdout)
}

/** pacman -Qu: exit 0 with lines, exit 1 with empty output = none
 *  pending in the local sync db. Non-empty garbage is not a count. */
export function parsePacmanQu(stdout: string, exitCode: number): number | null {
    const count = countUpgradeLines(stdout)
    if (exitCode === 0) return count
    if (exitCode === 1 && stdout.trim() === "") return 0
    return count > 0 ? count : null
}

/** yay/paru -Qua: same line shape; helpers may print warnings around the
 *  list, which the line shape already excludes. */
export function parseAurQua(stdout: string, exitCode: number): number | null {
    const count = countUpgradeLines(stdout)
    if (exitCode === 0) return count
    // yay exits 1 when nothing is pending, with no list on stdout.
    if (exitCode === 1 && count === 0) return 0
    return count > 0 ? count : null
}

/** flatpak remote-ls --updates --columns=application: one app id per
 *  line. Ids are reverse-DNS-ish; anything else (a header, a warning)
 *  is not an update. */
export function parseFlatpakUpdates(stdout: string, exitCode: number): number | null {
    if (exitCode !== 0) return null
    return stdout.split("\n")
        .map(l => l.trim())
        .filter(l => /^[\w-]+(\.[\w-]+)+$/.test(l))
        .length
}

/** "pacman 12 · AUR 3 · Flatpak 2" — only the sources that answered.
 *  The names are proper nouns, identical in every locale. */
export function formatCounts(counts: PackageUpdateCounts): string {
    const parts: string[] = []
    if (counts.pacman !== null) parts.push(`pacman ${counts.pacman}`)
    if (counts.aur !== null) parts.push(`AUR ${counts.aur}`)
    if (counts.flatpak !== null) parts.push(`Flatpak ${counts.flatpak}`)
    return parts.join(" · ")
}
