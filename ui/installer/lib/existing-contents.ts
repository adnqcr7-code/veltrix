// What is already on a disk, in one short line per partition.
//
// Erase mode used to identify a target by model, size and path only. On
// a dual-disk machine that is a coin flip between the empty drive and
// the Windows drive — same vendor, same size, /dev/nvme0n1 vs
// /dev/nvme1n1 — and the first fitting disk was preselected besides
// (bug report 2026-12-19, B4). The partition table already knows the
// answer; this turns lsblk's rows into the line a person can check:
// "Windows · NTFS · 237 GiB", "EFI System · vfat · 260 MiB".
//
// Pure, like manualProblems: lsblk output in, strings out, no disk and
// no window, so a probe can feed it a Windows disk and an empty one.
//
// ⚠️ It names only what the metadata says. A label or partition label
// that says Windows is reported as Windows; an NTFS partition with no
// such label is reported as NTFS, not guessed into an operating system.
// Overclaiming here would be worse than the silence it replaces — the
// person would trust a name we invented about the disk they are about
// to erase.

import { formatSize } from "./format-size"

export interface ExistingPartition {
  size: number
  fstype: string | null
  label: string | null
  partlabel: string | null
}

/** The recognisable systems, by what their own metadata calls them. */
function recognisedName(p: ExistingPartition): string | null {
  const text = `${p.partlabel ?? ""} ${p.label ?? ""}`.toLowerCase()
  if (text.includes("windows") || text.includes("microsoft")) return "Windows"
  if (text.includes("efi system")) return "EFI System"
  if (text.includes("recovery")) return "Recovery"
  if (text.includes("macos") || text.includes("macintosh")) return "macOS"
  return null
}

/**
 * One line per partition that carries a filesystem or a name. Bare
 * unformatted partitions still count — "237 GiB, no filesystem" is
 * information too — but a disk with no partitions at all returns [],
 * which the page renders as nothing rather than as a claim of emptiness
 * it cannot make about space lsblk does not describe.
 */
export function existingContents(partitions: ExistingPartition[]): string[] {
  return partitions.map(p => {
    const name = recognisedName(p)
    const label = p.label?.trim() || p.partlabel?.trim() || null
    const parts = [
      name ?? label,
      // The filesystem as lsblk spells it, except the one spelling
      // nobody recognises: BitLocker volumes report "BitLocker" already.
      p.fstype ? p.fstype.toUpperCase() === "VFAT" ? "FAT32" : p.fstype : null,
      formatSize(p.size),
    ].filter((s): s is string => !!s)
    // A partition with neither name nor filesystem still gets its size,
    // so the lines account for the disk the person is looking at.
    return parts.join(" · ")
  })
}
