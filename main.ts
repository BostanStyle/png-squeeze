// PNG Squeeze — a lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest PNG".
//
// What it does, per screenshot (1280x720 RGBA):
//   1. Decodes the stored PNG to RGBA.
//   2. Analyses the image (opaque? grey? at most 256 colours? a single transparent value?)
//      and builds the exact forms that can hold it: palette (count / luminance order),
//      grey / grey+alpha, RGB / RGBA, with a tRNS key where that is exact.
//   3. Screens every form under several filter choices (fixed filters, minimum-sum,
//      fewest-distinct-pairs, and per-row brute force weighed by real deflate) with
//      zlib at level 6, and keeps the smallest.
//   4. Re-compresses the winner with a custom optimal-parsing deflate (lazy, cost-aware
//      LZ77 with hash chains, iterated Huffman refinement, per-block adaptive Huffman
//      tables) and with several zlib settings, and keeps the smallest stream.
//   5. Writes a strict PNG: bit depth 8, not interlaced, only IHDR / PLTE / tRNS /
//      IDAT / IEND, one zlib stream.
//
// Everything is deterministic: fixed iteration counts and fixed block sizes, no clock,
// no randomness, no environment-dependent choices. Node stdlib only, no network.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Bit writer (deflate writes bits least-significant first)
// ---------------------------------------------------------------------------

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Align to a byte boundary, padding with zero bits.
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return new Uint8Array(this.bytes);
  }
}

// ---------------------------------------------------------------------------
// PNG decoding (to RGBA, 4 bytes a pixel, rows top to bottom)
// ---------------------------------------------------------------------------

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('not a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error('colour type not supported');
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: what the image holds, and the exact forms that can hold it
// ---------------------------------------------------------------------------

// Pixels as 32-bit words (a copy when the bytes do not start on a word boundary).
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// Whether every pixel is opaque, whether every pixel is grey, and the image's
// colours (with counts) when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  // A colour as [r, g, b, a] whatever the platform's byte order: read back from
  // the bytes, never from the word.
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent ones
// first (by alpha, so tRNS is short), then by `order`.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// The palette form: { plte, trns, indices }.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The forms the screen tries for an image: each { colourType, bpp, samples,
// plte, trns, filters }. A palette holds a <=256-colour image in a third of
// the bytes of RGB or less, so when a palette exists its RGB/RGBA form is not
// tried unless the image is grey (grey is a third of a palette's size again).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filters and the screen
// ---------------------------------------------------------------------------

// Row `cur` (stride samples, bpp a pixel, `prev` the row above or null)
// filtered by `type` into out[0, stride).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The sum of a filtered row's bytes read as signed (-128 to 127), absolute:
// the minimum-sum heuristic's cost.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The zlib setting every choice is screened by.
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

// How many bytes written before a row brute force compresses its trials after.
const BRUTE_CONTEXT = 32768;
// The zlib level brute force weighs a row's trials at.
const BRUTE_LEVEL = 4;

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum', 'pairs' or 'brute'; the lower type on a tie.
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The bytes a form's PLTE and tRNS chunks take in its file (each 12 bytes of
// length, type and CRC around its data).
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered data,
// zlib's stream of it at SCREEN and its weight (that stream's bytes and its
// form's PLTE and tRNS chunks); the first on a tie.
function screen(rgba, width, height) {
  let best = null;
  // The buffer the next choice is filtered into: a loser's, written again by
  // a later choice of its size.
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    // Brute force weighs every row five times; it earns its keep on the
    // small forms (a byte a pixel) but not on the wide ones, so it is only
    // tried there.
    const filters = size > 1500000 ? form.filters.filter((c) => c !== 'brute') : form.filters;
    for (const choice of filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Deflate tables and Huffman codes
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Lookup: match length 3..258 -> [length code 257..285, extra bits].
const LEN_CODE = new Int32Array(259);
const LEN_CODE_EXTRA = new Int32Array(259);
for (let c = 0; c < 29; c++) {
  const base = LEN_BASE[c];
  const next = c === 28 ? 259 : LEN_BASE[c + 1];
  for (let l = base; l < next; l++) {
    LEN_CODE[l] = 257 + c;
    LEN_CODE_EXTRA[l] = LEN_EXTRA[c];
  }
}
// Lookup: distance 1..32768 -> [distance code 0..29, extra bits].
const DIST_CODE = new Int32Array(32769);
const DIST_CODE_EXTRA = new Int32Array(32769);
for (let c = 0; c < 30; c++) {
  const base = DIST_BASE[c];
  const next = c === 29 ? 32769 : DIST_BASE[c + 1];
  for (let d = base; d < next; d++) {
    DIST_CODE[d] = c;
    DIST_CODE_EXTRA[d] = DIST_EXTRA[c];
  }
}

// The fixed Huffman code lengths of deflate.
const FIXED_LIT_LEN = new Int32Array(288);
const FIXED_DIST_LEN = new Int32Array(32);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
for (let s = 0; s < 32; s++) FIXED_DIST_LEN[s] = 5;

// Length-limited Huffman code lengths from symbol frequencies, capped at
// maxLen: a Huffman tree, then zlib's overflow fix (redistribute the leaves
// that ran past the cap, shortest lengths to the most frequent symbols).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Int32Array(n);
  const active = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) active.push(s);
  if (active.length === 0) return len;
  if (active.length === 1) {
    len[active[0]] = 1;
    return len;
  }
  const nodeFreq = Array.from(freq);
  const left = new Array(n).fill(-1);
  const right = new Array(n).fill(-1);
  // Pool of node ids, sorted by frequency descending; the two smallest come
  // off the end.
  const pool = active.slice().sort((a, b) => nodeFreq[b] - nodeFreq[a] || b - a);
  let nextId = n;
  const insertSorted = (id) => {
    let i = pool.length;
    while (
      i > 0 &&
      (nodeFreq[pool[i - 1]] < nodeFreq[id] || (nodeFreq[pool[i - 1]] === nodeFreq[id] && pool[i - 1] < id))
    ) {
      i--;
    }
    pool.splice(i, 0, id);
  };
  while (pool.length > 1) {
    const a = pool.pop();
    const b = pool.pop();
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    left.push(a);
    right.push(b);
    insertSorted(nextId++);
  }
  const root = pool[0];
  const depth = new Int32Array(nextId);
  const stack = [root];
  while (stack.length > 0) {
    const id = stack.pop();
    if (left[id] === -1) {
      len[id] = depth[id];
    } else {
      depth[left[id]] = depth[id] + 1;
      depth[right[id]] = depth[id] + 1;
      stack.push(left[id], right[id]);
    }
  }
  const blen = new Int32Array(maxLen + 1);
  let overflow = 0;
  for (let s = 0; s < n; s++) {
    if (len[s] > maxLen) {
      overflow++;
      len[s] = maxLen;
    }
    if (len[s] > 0) blen[len[s]]++;
  }
  if (overflow > 0) {
    do {
      let bits = maxLen - 1;
      while (blen[bits] === 0) bits--;
      blen[bits]--;
      blen[bits + 1] += 2;
      blen[maxLen]--;
      overflow -= 2;
    } while (overflow > 0);
    const order = active.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = 0;
    for (let l = 1; l <= maxLen; l++) {
      for (let k = 0; k < blen[l]; k++) len[order[idx++]] = l;
    }
  }
  return len;
}

// Canonical Huffman codes for code lengths: the code of each symbol, its
// bits in the order deflate writes them (most significant first).
function canonicalCodes(len) {
  const n = len.length;
  const code = new Int32Array(n);
  let maxLen = 0;
  for (let s = 0; s < n; s++) if (len[s] > maxLen) maxLen = len[s];
  if (maxLen === 0) return code;
  const blCount = new Int32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (len[s] > 0) blCount[len[s]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let c = 0;
  for (let l = 1; l <= maxLen; l++) {
    c = (c + blCount[l - 1]) << 1;
    nextCode[l] = c;
  }
  for (let s = 0; s < n; s++) if (len[s] > 0) code[s] = nextCode[len[s]]++;
  return code;
}

// Reverse the low `count` bits of `value` (deflate writes Huffman codes most
// significant bit first, while the bit writer packs least significant first).
function revBits(value, count) {
  let r = 0;
  for (let i = 0; i < count; i++) {
    r = (r << 1) | (value & 1);
    value >>>= 1;
  }
  return r;
}

// ---------------------------------------------------------------------------
// Custom deflate: lazy, cost-aware LZ77 with hash chains, iterated Huffman
// refinement, and per-block adaptive Huffman tables.
// ---------------------------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
// The longest chain walked for one position, and the match length that stops
// the search early.
const MAX_CHAIN = 192;
const NICE_LEN = 258;
// Symbols in one emitted deflate block.
const BLOCK_SYMS = 65536;

function hash3(data, i) {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
}

// The longest match at `pos` (the smallest distance on a tie), or null.
// Longest, not cheapest: a long match covers bytes that would otherwise need
// their own symbols, and the parse's cost decisions are made where the match
// is taken, not where it is found.
function findMatch(data, pos, head, prev) {
  const n = data.length;
  const maxLen = Math.min(258, n - pos);
  if (maxLen < 3) return null;
  const limit = Math.max(0, pos - 32768);
  let cur = head[hash3(data, pos)];
  let bestLen = 0;
  let bestDist = 0;
  let chain = MAX_CHAIN;
  while (cur >= limit && chain-- > 0) {
    if (bestLen > 0 && data[cur + bestLen] !== data[pos + bestLen]) {
      cur = prev[cur];
      continue;
    }
    let len = 0;
    while (len < maxLen && data[cur + len] === data[pos + len]) len++;
    if (len > bestLen || (len === bestLen && len >= 3 && pos - cur < bestDist)) {
      bestLen = len;
      bestDist = pos - cur;
      if (len >= NICE_LEN) break;
    }
    cur = prev[cur];
  }
  return bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
}

// Lazy, cost-aware LZ77 parse of `data` under the code lengths `litLen` and
// `distLen`. Returns { sym, dist, len }: sym is a literal byte (0..255) or a
// length code (257..285), dist the match distance (0 for a literal), len the
// match length (0 for a literal).
function parseLZ77(data, litLen, distLen) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const sym = [];
  const dist = [];
  const lenArr = [];
  // Prefix sums of the literal costs, so the literal cost of any span is O(1).
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + (litLen[data[i]] || 1);
  let inserted = 0;
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };
  let pos = 0;
  while (pos < n) {
    // The table holds positions [0, pos): a match's source must lie before
    // the position it is found at, never at the position itself.
    while (inserted < pos) {
      insert(inserted);
      inserted++;
    }
    const m = findMatch(data, pos, head, prev);
    if (m === null) {
      sym.push(data[pos]);
      dist.push(0);
      lenArr.push(0);
      pos++;
      continue;
    }
    // Lazy: is there a longer match at pos + 1? The table must hold
    // positions [0, pos] for that search.
    let takeLiteral = false;
    if (pos + 1 < n) {
      while (inserted <= pos) {
        insert(inserted);
        inserted++;
      }
      const m2 = findMatch(data, pos + 1, head, prev);
      if (m2 !== null && m2.len > m.len) takeLiteral = true;
    }
    if (takeLiteral) {
      sym.push(data[pos]);
      dist.push(0);
      lenArr.push(0);
      pos++;
      continue;
    }
    // A match only when it costs less than the literals it replaces.
    const matchCost =
      (litLen[LEN_CODE[m.len]] || 1) +
      LEN_CODE_EXTRA[m.len] +
      (distLen[DIST_CODE[m.dist]] || 1) +
      DIST_CODE_EXTRA[m.dist];
    if (matchCost >= prefix[pos + m.len] - prefix[pos]) {
      sym.push(data[pos]);
      dist.push(0);
      lenArr.push(0);
      pos++;
      continue;
    }
    sym.push(LEN_CODE[m.len]);
    dist.push(m.dist);
    lenArr.push(m.len);
    // Insert the positions the match covers, so later positions can use them.
    while (inserted < pos + m.len) {
      insert(inserted);
      inserted++;
    }
    pos += m.len;
  }
  return { sym, dist, len: lenArr };
}

function sequenceFrequencies(seq) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  for (let i = 0; i < seq.sym.length; i++) {
    litFreq[seq.sym[i]]++;
    if (seq.dist[i] > 0) distFreq[DIST_CODE[seq.dist[i]]]++;
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// The run-length encoding of the lit and dist code lengths for a dynamic
// block's header: [{ sym, extra, bits }] with sym 0..18.
function codeLengthRLE(litLen, distLen, hlit, hdist) {
  const all = new Int32Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    const total = run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        seq.push({ sym: 18, extra: take - 11, bits: 7 });
        run -= take;
      }
      if (run >= 3) {
        seq.push({ sym: 17, extra: run - 3, bits: 3 });
        run = 0;
      }
      while (run > 0) {
        seq.push({ sym: 0, extra: 0, bits: 0 });
        run--;
      }
    } else {
      seq.push({ sym: v, extra: 0, bits: 0 });
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        seq.push({ sym: 16, extra: take - 3, bits: 2 });
        run -= take;
      }
      while (run > 0) {
        seq.push({ sym: v, extra: 0, bits: 0 });
        run--;
      }
    }
    i += total;
  }
  return seq;
}

// The order the code-length code's lengths are written in a dynamic header.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// The bit cost of emitting seq[start, end) with code lengths litLen/distLen,
// and the fixed-Huffman cost of the same symbols; the smaller decides the
// block type. Returns { dynamic, fixed } in bits, dynamic including the
// dynamic header.
function blockCosts(seq, start, end, litLen, distLen) {
  let fixed = 3 + FIXED_LIT_LEN[256];
  let data = litLen[256];
  for (let i = start; i < end; i++) {
    const s = seq.sym[i];
    if (seq.dist[i] === 0) {
      fixed += FIXED_LIT_LEN[s];
      data += litLen[s];
    } else {
      const dc = DIST_CODE[seq.dist[i]];
      fixed += FIXED_LIT_LEN[s] + LEN_CODE_EXTRA[seq.len[i]] + 5 + DIST_CODE_EXTRA[seq.dist[i]];
      data += litLen[s] + LEN_CODE_EXTRA[seq.len[i]] + distLen[dc] + DIST_CODE_EXTRA[seq.dist[i]];
    }
  }
  // Dynamic header: BFINAL/BTYPE/HLIT/HDIST/HCLEN, the code-length code's
  // lengths, then the RLE of the lit and dist lengths.
  let hlit = 257;
  for (let s = 287; s >= 257; s--) if (litLen[s] > 0) { hlit = s + 1; break; }
  let hdist = 1;
  for (let s = 31; s >= 1; s--) if (distLen[s] > 0) { hdist = s + 1; break; }
  const rle = codeLengthRLE(litLen, distLen, hlit, hdist);
  const clFreq = new Int32Array(19);
  for (const it of rle) clFreq[it.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  let header = 3 + 5 + 5 + 4 + 3 * hclen;
  for (const it of rle) header += clLen[it.sym] + it.bits;
  return { dynamic: header + data, fixed, hlit, hdist, hclen, rle, clLen };
}

// Emit one block of seq[start, end) into `w`, dynamic or fixed by cost.
function emitBlock(w, seq, start, end, final, litLen, distLen) {
  const { dynamic, fixed, hlit, hdist, hclen, rle, clLen } = blockCosts(seq, start, end, litLen, distLen);
  if (fixed <= dynamic) {
    const litCode = canonicalCodes(FIXED_LIT_LEN);
    const distCode = canonicalCodes(FIXED_DIST_LEN);
    w.write(final ? 1 : 0, 1);
    w.write(1, 2); // fixed Huffman
    for (let i = start; i < end; i++) {
      const s = seq.sym[i];
      w.write(revBits(litCode[s], FIXED_LIT_LEN[s]), FIXED_LIT_LEN[s]);
      if (seq.dist[i] > 0) {
        const len = seq.len[i];
        w.write(len - LEN_BASE[LEN_CODE[len] - 257], LEN_CODE_EXTRA[len]);
        const dc = DIST_CODE[seq.dist[i]];
        w.write(revBits(distCode[dc], 5), 5);
        w.write(seq.dist[i] - DIST_BASE[dc], DIST_CODE_EXTRA[seq.dist[i]]);
      }
    }
    w.write(revBits(litCode[256], FIXED_LIT_LEN[256]), FIXED_LIT_LEN[256]);
    return;
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const clCode = canonicalCodes(clLen);
  w.write(final ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
  for (const it of rle) {
    w.write(revBits(clCode[it.sym], clLen[it.sym]), clLen[it.sym]);
    if (it.bits > 0) w.write(it.extra, it.bits);
  }
  for (let i = start; i < end; i++) {
    const s = seq.sym[i];
    w.write(revBits(litCode[s], litLen[s]), litLen[s]);
    if (seq.dist[i] > 0) {
      const len = seq.len[i];
      w.write(len - LEN_BASE[LEN_CODE[len] - 257], LEN_CODE_EXTRA[len]);
      const dc = DIST_CODE[seq.dist[i]];
      w.write(revBits(distCode[dc], distLen[dc]), distLen[dc]);
      w.write(seq.dist[i] - DIST_BASE[dc], DIST_CODE_EXTRA[seq.dist[i]]);
    }
  }
  w.write(revBits(litCode[256], litLen[256]), litLen[256]);
}

// A raw deflate stream of `data`: two parses (the first under the fixed
// Huffman costs, the second under the lengths the first parse earned), then
// the symbols split into blocks with a Huffman table each.
function deflateCustom(data) {
  if (data.length === 0) {
    const w = new BitWriter();
    w.write(1, 1);
    w.write(1, 2);
    const litCode = canonicalCodes(FIXED_LIT_LEN);
    w.write(revBits(litCode[256], FIXED_LIT_LEN[256]), FIXED_LIT_LEN[256]);
    return w.finish();
  }
  // Seed the cost model with a fast lazy parse, then run a single
  // optimal-parsing pass under those lengths (a first optimal pass under the
  // fixed costs earns almost nothing, so it is skipped).
  let seq = parseLZ77(data, FIXED_LIT_LEN, FIXED_DIST_LEN);
  let { litFreq, distFreq } = sequenceFrequencies(seq);
  let litLen = huffmanLengths(litFreq, 15);
  let distLen = huffmanLengths(distFreq, 15);
  seq = parseOptimal(data, litLen, distLen);
  ({ litFreq, distFreq } = sequenceFrequencies(seq));
  litLen = huffmanLengths(litFreq, 15);
  distLen = huffmanLengths(distFreq, 15);
  const w = new BitWriter();
  const total = seq.sym.length;
  let start = 0;
  while (start < total) {
    const end = Math.min(total, start + BLOCK_SYMS);
    // Each block's table comes from its own symbols.
    const litFreq = new Int32Array(288);
    const distFreq = new Int32Array(32);
    for (let i = start; i < end; i++) {
      litFreq[seq.sym[i]]++;
      if (seq.dist[i] > 0) distFreq[DIST_CODE[seq.dist[i]]]++;
    }
    litFreq[256]++;
    const blockLitLen = huffmanLengths(litFreq, 15);
    const blockDistLen = huffmanLengths(distFreq, 15);
    emitBlock(w, seq, start, end, end === total, blockLitLen, blockDistLen);
    start = end;
  }
  return w.finish();
}

// A zlib stream (header + deflate data + Adler-32) around raw deflate bytes.
function zlibWrap(raw, deflateBytes) {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  new DataView(out.buffer).setUint32(2 + deflateBytes.length, adler32(raw));
  return out;
}

// The smallest zlib stream of the filtered data: several zlib settings and
// the custom deflate, the smallest kept.
function bestCompressed(data) {
  let best = null;
  const consider = (stream) => {
    if (best === null || stream.length < best.length) best = stream;
  };
  consider(deflateSync(data, { level: 6, memLevel: 9 }));
  consider(deflateSync(data, { level: 9, memLevel: 8 }));
  consider(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
  consider(zlibWrap(data, deflateCustom(data)));
  return best;
}

// ---------------------------------------------------------------------------
// Optimal-parsing (dynamic programming) LZ77 parse
// ---------------------------------------------------------------------------

// The length-code bases: the lengths at which a match's length cost changes,
// plus 258. A match's cost only changes at these lengths, so the DP relaxes
// at them (and at the match's own longest length) instead of at every length.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// The cheapest parse of `data` under the code lengths `litLen` and `distLen`,
// by dynamic programming: cost[i] is the fewest bits to reach position i,
// and every position relaxes a literal and, when it has one, a match at each
// length where its cost changes. Returns { sym, dist, len } like parseLZ77.
function parseOptimal(data, litLen, distLen) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  // The bit cost of a match of each length under the current code lengths.
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = (litLen[LEN_CODE[l]] || 1) + LEN_CODE_EXTRA[l];
  const cost = new Float64Array(n + 1).fill(Infinity);
  const fromPos = new Int32Array(n + 1);
  const fromLen = new Int32Array(n + 1);
  const fromDist = new Int32Array(n + 1);
  cost[0] = 0;
  let inserted = 0;
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    // The table holds positions [0, i): a match's source lies before i.
    while (inserted < i) {
      insert(inserted);
      inserted++;
    }
    const litC = ci + (litLen[data[i]] || 1);
    if (litC < cost[i + 1]) {
      cost[i + 1] = litC;
      fromPos[i + 1] = i;
      fromLen[i + 1] = 0;
      fromDist[i + 1] = 0;
    }
    const m = findMatch(data, i, head, prev);
    if (m !== null) {
      const distC = (distLen[DIST_CODE[m.dist]] || 1) + DIST_CODE_EXTRA[m.dist];
      for (let b = 0; b < LEN_BOUNDS.length; b++) {
        const l = LEN_BOUNDS[b];
        if (l > m.len) break;
        const nc = ci + lenCost[l] + distC;
        if (nc < cost[i + l]) {
          cost[i + l] = nc;
          fromPos[i + l] = i;
          fromLen[i + l] = l;
          fromDist[i + l] = m.dist;
        }
      }
      if (m.len > 3) {
        const nc = ci + lenCost[m.len] + distC;
        if (nc < cost[i + m.len]) {
          cost[i + m.len] = nc;
          fromPos[i + m.len] = i;
          fromLen[i + m.len] = m.len;
          fromDist[i + m.len] = m.dist;
        }
      }
    }
  }
  // Walk back from n to rebuild the parse.
  const sym = [];
  const dist = [];
  const lenArr = [];
  let p = n;
  while (p > 0) {
    const from = fromPos[p];
    const l = fromLen[p];
    if (l === 0) {
      sym.push(data[from]);
      dist.push(0);
      lenArr.push(0);
    } else {
      sym.push(LEN_CODE[l]);
      dist.push(fromDist[p]);
      lenArr.push(l);
    }
    p = from;
  }
  sym.reverse();
  dist.reverse();
  lenArr.reverse();
  return { sym, dist, len: lenArr };
}

// ---------------------------------------------------------------------------
// PNG writing and the main loop
// ---------------------------------------------------------------------------

// A PNG file of `chunks`, each [type, data]: the signature, then each chunk
// with its length and CRC.
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// IHDR's data: width, height, bit depth 8, the colour type, compression 0,
// filter 0, no interlace.
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const winner = screen(image.rgba, image.width, image.height);
  const stream = bestCompressed(winner.data);
  const png = pngOfForm(
    image.width,
    image.height,
    winner.form,
    new Uint8Array(stream.buffer, stream.byteOffset, stream.length),
  );
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
