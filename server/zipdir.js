/**
 * Read a zip archive's central directory WITHOUT reading the archive itself.
 *
 * Scanning a cbz only needs the entry names (page count, cover pick), but
 * AdmZip reads the whole file — on a network mount that is a full download
 * per archive, ~15 s each. A zip keeps everything the scanner needs in two
 * small pieces: the end-of-central-directory record at the file's tail, and
 * the central directory it points at (a few KB for a normal comic). This
 * reads just those.
 *
 * Anything unusual — a corrupt/truncated archive, an implausibly huge
 * directory — returns null so the caller can fall back to reading it whole.
 * zip64 archives are handled (locator + zip64 EOCD record).
 */
import { open, stat } from 'node:fs/promises';

const EOCD_SIG = 0x06054b50; // PK\x05\x06 — end of central directory
const EOCD64_LOC_SIG = 0x07064b50; // PK\x06\x07 — zip64 EOCD locator
const EOCD64_SIG = 0x06064b50; // PK\x06\x06 — zip64 end of central directory
const CD_SIG = 0x02014b50; // PK\x01\x02 — central directory file header

const MAX_COMMENT = 0xffff;
const MAX_CD_BYTES = 64 * 1024 * 1024; // a directory this big means something is off
const MAX_ENTRIES = 200_000;

/** Read exactly `len` bytes at `pos`; loops over short reads, null on EOF. */
async function readAt(fh, len, pos) {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    // Node 26 returns { bytesRead, buffer }; older versions return a number.
    const r = await fh.read(buf, got, len - got, pos + got);
    const n = typeof r === 'number' ? r : (r?.bytesRead ?? 0);
    if (!n) break; // unexpected EOF — the sanity checks below catch this
    got += n;
  }
  return got === len ? buf : null;
}

const u16 = (b, o) => b.readUInt16LE(o);
const u32 = (b, o) => b.readUInt32LE(o);
const u64 = (b, o) => Number(b.readBigUInt64LE(o));

/**
 * Entry names inside the zip at `zipPath`, or null when the archive can't be
 * trusted to a directory-only parse. Entry names are returned unfiltered —
 * the caller decides what counts as a page.
 */
export async function readZipEntryNames(zipPath) {
  let fh;
  try {
    const st = await stat(zipPath);
    if (!st.isFile()) return null;
    fh = await open(zipPath, 'r');

    // 1. End-of-central-directory: the last 22 bytes plus any comment,
    //    scanned backwards for the signature.
    const tailLen = Math.min(st.size, 22 + MAX_COMMENT);
    const tail = await readAt(fh, tailLen, st.size - tailLen);
    if (!tail) return null;
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;
    let entries = u16(tail, eocd + 10);
    let cdSize = u32(tail, eocd + 12);
    let cdOffset = u32(tail, eocd + 16);

    // 2. zip64: the 32-bit fields are placeholders — follow the locator that
    //    sits right before the EOCD to the 64-bit record.
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocd < 20 || tail.readUInt32LE(eocd - 20) !== EOCD64_LOC_SIG) return null;
      const z64 = await readAt(fh, 56, u64(tail, eocd - 20 + 8));
      if (!z64 || z64.readUInt32LE(0) !== EOCD64_SIG) return null;
      entries = u64(z64, 32);
      cdSize = u64(z64, 40);
      cdOffset = u64(z64, 48);
    }

    // 3. Sanity-check the offsets before trusting them.
    if (!Number.isFinite(entries) || entries > MAX_ENTRIES) return null;
    if (!Number.isFinite(cdSize) || cdSize > MAX_CD_BYTES) return null;
    if (cdOffset + cdSize > st.size) return null;
    if (entries === 0 && cdSize === 0) return []; // empty but valid archive

    // 4. The central directory itself.
    const cd = await readAt(fh, cdSize, cdOffset);
    if (!cd) return null;

    // 5. Walk the fixed 46-byte headers. Names are UTF-8 when flag bit 11 is
    //    set, CP437-ish otherwise (latin1 is close enough for entry names).
    const names = [];
    let off = 0;
    while (off + 46 <= cd.length) {
      if (cd.readUInt32LE(off) !== CD_SIG) return null; // truncated or corrupt
      const flags = u16(cd, off + 8);
      const nameLen = u16(cd, off + 28);
      const extraLen = u16(cd, off + 30);
      const commentLen = u16(cd, off + 32);
      const end = off + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length) return null;
      const nameBuf = cd.subarray(off + 46, off + 46 + nameLen);
      names.push(flags & 0x800 ? nameBuf.toString('utf8') : nameBuf.toString('latin1'));
      off = end;
      if (names.length > MAX_ENTRIES) return null;
    }
    return names;
  } catch {
    return null; // unreadable — let the caller fall back to a full read
  } finally {
    try {
      await fh?.close();
    } catch {
      // ignore
    }
  }
}