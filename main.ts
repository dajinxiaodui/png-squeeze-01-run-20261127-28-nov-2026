// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy, per image:
//   1. Pick the smallest exact colour form: palette (colour type 3) when the
//      image holds at most 256 colours, grey / grey+alpha (types 0/4) when every
//      pixel is grey, RGB / RGBA (types 2/6) otherwise; a single fully
//      transparent value no opaque pixel uses becomes a tRNS key instead of an
//      alpha channel. Palette entries are ordered three ways (by count, by
//      luminance, by first appearance) and each ordering is screened.
//   2. Pick the filters: every row unfiltered, one fixed filter for all rows,
//      or each row its own by the minimum-sum heuristic, by fewest distinct
//      byte pairs, or by brute force (each of the five filters compressed by
//      zlib at level 4 after the 32 KiB written before it, the smallest kept).
//   3. Every candidate is weighed by zlib at level 6 plus its PLTE/tRNS chunk
//      bytes; the winner is written with the best deflate available: an
//      optimal-parsing encoder (hash-chain LZ77, lazy first pass, shortest-path
//      optimal parsing, dynamic or fixed Huffman block), with zlib level 9
//      kept whenever the optimal encoder does not win.
//
// Determinism: no clock, no randomness, no environment-dependent branching;
// every work budget is a fixed function of the input size, so two runs on the
// same set write byte-identical files.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG I/O

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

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

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG to RGBA (8-bit, any accepted colour type). Throws on bad input. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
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
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR/IDAT');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  if (!channels) throw new Error(`colour type ${header.colourType}`);
  const { width, height, colourType } = header;
  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT length mismatch');
  const samples = new Uint8Array(height * stride);
  const bpp = channels;
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`filter ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------- image analysis

/** What the image holds: opacity, greyness, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const firstSeen = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else {
          counts.set(key, 1);
          firstSeen.set(key, i);
        }
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((key) => ({
      r: (key >>> 24) & 0xff,
      g: (key >>> 16) & 0xff,
      b: (key >>> 8) & 0xff,
      a: key & 0xff,
      word: key,
      count: counts.get(key),
      first: firstSeen.get(key),
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

/**
 * A palette's entries in the order a trial writes them: the transparent ones
 * first (by alpha, so tRNS is short), then by `order`: 'count' (most used
 * first), 'luminance' (dark to light), or 'first' (first appearance in the
 * image, which keeps runs of neighbouring indices together where the image
 * draws colour regions in scan order).
 */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** The forms an image can be written in, each with the filter choices to try. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const f = paletteForm(rgba, colours, order);
      // Count order is tried unfiltered only; the others get the full screen.
      f.filters = order === 'count' ? [0] : [0, 'minsum', 'brute'];
      forms.push(f);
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ------------------------------------------------------------------- filtering

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;

/** How many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type (0 to 4) for
 * every row, or 'minsum', 'pairs' or 'brute' (each row the type whose filtered
 * bytes cost least, the lower type on a tie).
 */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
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
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t]);
      else {
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trial[t], 1);
        cost = deflateSync(row, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ------------------------------------------------------------- deflate (optimal parsing)
//
// An optimal-parsing DEFLATE encoder in the manner of zopfli, written for
// this entry: hash-chain LZ77 matching at every position, a lazy pass for
// first Huffman costs, then shortest-path (dynamic programming) optimal
// parsing over the match/literal choice, re-costed from the parse it finds,
// and one dynamic-Huffman block (a fixed-Huffman block of the same parse is
// tried too and the smaller kept). Work budgets are fixed functions of the
// input size only, so the output is deterministic.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

/** [code, extraBits, extraValue] of a match length. */
function lenCode(len) {
  if (len === 258) return [285, 0, 0];
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return [257 + lo, LEN_EXTRA[lo], len - LEN_BASE[lo]];
}

/** [code, extraBits, extraValue] of a match distance. */
function distCode(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return [lo, DIST_EXTRA[lo], dist - DIST_BASE[lo]];
}

/**
 * Huffman code lengths (at most `maxBits`) for `freqs`, by the package-merge
 * algorithm (Moffat-Turpin, via the coin-collector reduction): L coins per
 * symbol of denominations 2^-1 ... 2^-L, packaged from the smallest
 * denomination upward (an odd leftover is discarded), the n-1 cheapest
 * denomination-1 packages selected; a symbol's length is how many of its
 * coins were selected. The result is an optimal length-limited code: a
 * complete prefix code (Kraft sum exactly 1) with no length over the cap.
 * Returns null when no such code exists (more symbols than 2^maxBits), in
 * which case the caller falls back to fixed Huffman codes.
 */
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  if (used.length === 2) {
    lengths[used[0]] = 1;
    lengths[used[1]] = 1;
    return lengths;
  }
  const m = used.length;
  if (m > (1 << maxBits)) return null;
  const L = Math.min(maxBits, m - 1);
  const sorted = [...used].sort((a, b) => freqs[a] - freqs[b] || a - b);
  let seq = 0;
  const leaf = (s) => ({ v: freqs[s], sym: s, left: null, right: null, seq: seq++ });
  const pack = (a, b) => ({ v: a.v + b.v, sym: -1, left: a, right: b, seq: seq++ });
  const cmp = (a, b) => a.v - b.v || a.seq - b.seq;
  // The smallest denomination's singletons, then one packaging round per
  // level upward; the final round packages denomination 2^-1 into
  // denomination 1 with nothing merged in (there are no 1-denomination coins).
  let list = sorted.map(leaf);
  for (let k = L; k >= 2; k--) {
    const packaged = [];
    for (let j = 0; j + 1 < list.length; j += 2) packaged.push(pack(list[j], list[j + 1]));
    const singles = sorted.map(leaf);
    const merged = [];
    let a = 0, b = 0;
    while (a < packaged.length && b < singles.length) {
      if (cmp(packaged[a], singles[b]) <= 0) merged.push(packaged[a++]);
      else merged.push(singles[b++]);
    }
    while (a < packaged.length) merged.push(packaged[a++]);
    while (b < singles.length) merged.push(singles[b++]);
    list = merged;
  }
  const packaged = [];
  for (let j = 0; j + 1 < list.length; j += 2) packaged.push(pack(list[j], list[j + 1]));
  list = packaged;
  const selected = list.slice(0, m - 1);
  const count = new Int32Array(n);
  const walk = (item) => {
    if (item.sym >= 0) {
      count[item.sym]++;
      return;
    }
    walk(item.left);
    walk(item.right);
  };
  for (const item of selected) walk(item);
  for (const s of used) {
    if (count[s] === 0) return null;
    lengths[s] = count[s];
  }
  return lengths;
}

/** Canonical Huffman codes (bit-reversed for emission) from code lengths. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b++) rev = (rev << 1) | ((c >> b) & 1);
    codes[i] = rev;
  }
  return codes;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  write(bits, len) {
    this.bitbuf |= bits << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  flush() {
    if (this.bitcnt > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  result() {
    return new Uint8Array(this.bytes);
  }
}

/**
 * The longest match at every position of `data` (hash chains, window 32 KiB):
 * bestLen[i] / bestDist[i], 0 when no match of 3 or more. The chain walk is
 * bounded by `maxChain` and cut short once a match of `goodLen` is found.
 */
function findMatches(data, maxChain, goodLen) {
  const n = data.length;
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  const hashAt = (p) => ((((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2]) * 0x9e3779b1) >>> (32 - HASH_BITS)) & HASH_MASK;
  for (let pos = 0; pos + 2 < n; pos++) {
    const h = hashAt(pos);
    const limit = Math.max(0, pos - 32768);
    const maxLen = Math.min(258, n - pos);
    let cur = head[h];
    let chain = 0;
    let bl = 0;
    let bd = 0;
    let chainLimit = maxChain;
    while (cur >= limit && chain < chainLimit) {
      if (bl > 0 && bl < maxLen && data[cur + bl] !== data[pos + bl]) {
        cur = prev[cur];
        chain++;
        continue;
      }
      let len = 0;
      while (len < maxLen && data[cur + len] === data[pos + len]) len++;
      if (len > bl) {
        bl = len;
        bd = pos - cur;
        if (len >= maxLen) break;
        if (len >= goodLen) chainLimit = Math.max(4, chainLimit >> 2);
      }
      cur = prev[cur];
      chain++;
    }
    if (bl >= 3) {
      bestLen[pos] = bl;
      bestDist[pos] = bd;
    }
    prev[pos] = head[h];
    head[h] = pos;
  }
  return { bestLen, bestDist };
}

/** A lazy parse (emit a match unless the next position matches longer), from the match tables. */
function lazyParse(data, bestLen, bestDist) {
  const n = data.length;
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let pos = 0;
  while (pos < n) {
    const bl = bestLen[pos];
    if (bl >= 3 && pos + 1 < n && bestLen[pos + 1] > bl) {
      litFreq[data[pos]]++;
      pos++;
      continue;
    }
    if (bl >= 3) {
      const [lc] = lenCode(bl);
      litFreq[lc]++;
      const [dc] = distCode(bestDist[pos]);
      distFreq[dc]++;
      pos += bl;
    } else {
      litFreq[data[pos]]++;
      pos++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/**
 * Optimal parsing by shortest path over the match tables, with per-symbol
 * costs from `litLen` / `distLen` (Huffman code lengths). Returns the parse
 * as parallel step arrays (lengths, distances; distance 0 is a literal).
 */
function optimalParse(data, bestLen, bestDist, litLen, distLen) {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const [lc, extra] = lenCode(len);
    lenCost[len] = litLen[lc] + extra;
  }
  const cost = new Float64Array(n + 1).fill(Infinity);
  const stepLen = new Int32Array(n + 1);
  const stepDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lit = ci + litLen[data[i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      stepLen[i + 1] = 1;
      stepDist[i + 1] = 0;
    }
    const bl = bestLen[i];
    if (bl >= 3) {
      const [dc, dExtra] = distCode(bestDist[i]);
      const dcCost = distLen[dc] + dExtra;
      let last = -1;
      for (const L of LEN_CODE_BOUNDS) {
        if (L > bl) break;
        const c = ci + lenCost[L] + dcCost;
        if (c < cost[i + L]) {
          cost[i + L] = c;
          stepLen[i + L] = L;
          stepDist[i + L] = bestDist[i];
        }
        last = L;
      }
      if (bl !== last) {
        const c = ci + lenCost[bl] + dcCost;
        if (c < cost[i + bl]) {
          cost[i + bl] = c;
          stepLen[i + bl] = bl;
          stepDist[i + bl] = bestDist[i];
        }
      }
    }
  }
  const lens = [];
  const dists = [];
  let j = n;
  while (j > 0) {
    lens.push(stepLen[j]);
    dists.push(stepDist[j]);
    j -= stepLen[j];
  }
  lens.reverse();
  dists.reverse();
  return { lens, dists };
}

/** Frequencies of a parse (lens/dists parallel; dist 0 is a literal). */
function parseFreqs(data, lens, dists) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let pos = 0;
  for (let k = 0; k < lens.length; k++) {
    const L = lens[k];
    if (dists[k] === 0) {
      litFreq[data[pos]]++;
      pos++;
    } else {
      const [lc] = lenCode(L);
      litFreq[lc]++;
      const [dc] = distCode(dists[k]);
      distFreq[dc]++;
      pos += L;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/** Write a parse's symbols with the given Huffman tables. */
function emitSymbols(w, data, lens, dists, litLen, distLen) {
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  let pos = 0;
  for (let k = 0; k < lens.length; k++) {
    const L = lens[k];
    if (dists[k] === 0) {
      const s = data[pos];
      w.write(litCodes[s], litLen[s]);
      pos++;
    } else {
      const [lc, le, lv] = lenCode(L);
      w.write(litCodes[lc], litLen[lc]);
      if (le) w.write(lv, le);
      const [dc, de, dv] = distCode(dists[k]);
      w.write(distCodes[dc], distLen[dc]);
      if (de) w.write(dv, de);
      pos += L;
    }
  }
  w.write(litCodes[256], litLen[256]);
}

/**
 * RLE-encode code lengths into the code-length sequence: [symbol, extra]
 * pairs, where symbol 16 repeats the previous length 3-6 times, 17 repeats
 * zero 3-10 times and 18 repeats zero 11-138 times.
 */
function rleCodeLengths(all) {
  const seq = [];
  let i = 0;
  const n = all.length;
  while (i < n) {
    const v = all[i];
    let run = 1;
    while (i + run < n && all[i + run] === v) run++;
    const total = run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        seq.push(18, take - 11);
        run -= take;
      }
      if (run >= 3) {
        seq.push(17, run - 3);
        run = 0;
      }
      while (run > 0) {
        seq.push(0, 0);
        run--;
      }
    } else {
      seq.push(v, 0);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        seq.push(16, take - 3);
        run -= take;
      }
      while (run > 0) {
        seq.push(v, 0);
        run--;
      }
    }
    i += total;
  }
  return seq;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** One dynamic-Huffman deflate block of a parse. */
function emitDynamicBlock(data, lens, dists, litLen, distLen) {
  const w = new BitWriter();
  w.write(1, 1); // BFINAL
  w.write(2, 2); // BTYPE = dynamic
  let hlit = 257;
  for (let i = 286; i > 257; i--) {
    if (litLen[i - 1] > 0) {
      hlit = i;
      break;
    }
  }
  let hdist = 1;
  for (let i = 30; i > 1; i--) {
    if (distLen[i - 1] > 0) {
      hdist = i;
      break;
    }
  }
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const seq = rleCodeLengths(all);
  const clFreq = new Int32Array(19);
  for (let k = 0; k < seq.length; k += 2) clFreq[seq[k]]++;
  const clLen = huffmanLengths(clFreq, 7);
  if (clLen === null) return null;
  let hclen = 4;
  for (let i = 19; i > 4; i--) {
    if (clLen[CL_ORDER[i - 1]] > 0) {
      hclen = i;
      break;
    }
  }
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
  const clCodes = canonicalCodes(clLen);
  for (let k = 0; k < seq.length; k += 2) {
    const s = seq[k];
    const e = seq[k + 1];
    w.write(clCodes[s], clLen[s]);
    if (s === 16) w.write(e, 2);
    else if (s === 17) w.write(e, 3);
    else if (s === 18) w.write(e, 7);
  }
  emitSymbols(w, data, lens, dists, litLen, distLen);
  w.flush();
  return w.result();
}

/** One fixed-Huffman deflate block of a parse. */
function emitFixedBlock(data, lens, dists) {
  const litLen = new Uint8Array(288);
  for (let i = 0; i < 144; i++) litLen[i] = 8;
  for (let i = 144; i < 256; i++) litLen[i] = 9;
  for (let i = 256; i < 280; i++) litLen[i] = 7;
  for (let i = 280; i < 288; i++) litLen[i] = 8;
  const distLen = new Uint8Array(30).fill(5);
  const w = new BitWriter();
  w.write(1, 1); // BFINAL
  w.write(1, 2); // BTYPE = fixed
  emitSymbols(w, data, lens, dists, litLen, distLen);
  w.flush();
  return w.result();
}

/** Wrap raw deflate bytes in a zlib stream (header 0x78 0xDA, Adler-32). */
function zlibWrap(deflate, raw) {
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflate, 2);
  const a = adler32(raw);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}

/**
 * The optimal-parsing zlib stream of `raw`. Work budgets are fixed functions
 * of the size: small inputs (a palette or grey image's filtered data, under
 * 1.5 MB, where each byte saved is worth the most points) get the long hash
 * chain and two optimal-parsing passes; large ones the shorter chain and two
 * passes as well (the second pass is cheap and worth about half a percent).
 */
function optimalDeflate(raw) {
  const n = raw.length;
  const big = n > 1500000;
  const maxChain = big ? 512 : 2048;
  const { bestLen, bestDist } = findMatches(raw, maxChain, 32);
  const first = lazyParse(raw, bestLen, bestDist);
  let litLen = huffmanLengths(first.litFreq, 15);
  let distLen = huffmanLengths(first.distFreq, 15);
  let parse = null;
  if (litLen !== null && distLen !== null) {
    if (distLen.every((v) => v === 0)) distLen[0] = 1;
    parse = optimalParse(raw, bestLen, bestDist, litLen, distLen);
    let freqs = parseFreqs(raw, parse.lens, parse.dists);
    litLen = huffmanLengths(freqs.litFreq, 15);
    distLen = huffmanLengths(freqs.distFreq, 15);
    if (litLen !== null && distLen !== null) {
      if (distLen.every((v) => v === 0)) distLen[0] = 1;
      parse = optimalParse(raw, bestLen, bestDist, litLen, distLen);
      freqs = parseFreqs(raw, parse.lens, parse.dists);
      litLen = huffmanLengths(freqs.litFreq, 15);
      distLen = huffmanLengths(freqs.distFreq, 15);
      if (litLen === null || distLen === null) parse = null;
      else if (distLen.every((v) => v === 0)) distLen[0] = 1;
    } else parse = null;
  }
  // Without a usable cost model, fall back to a lazy parse priced by the
  // fixed Huffman code lengths, so the block is always valid.
  if (parse === null) {
    const fixedLit = new Uint8Array(288);
    for (let i = 0; i < 144; i++) fixedLit[i] = 8;
    for (let i = 144; i < 256; i++) fixedLit[i] = 9;
    for (let i = 256; i < 280; i++) fixedLit[i] = 7;
    for (let i = 280; i < 288; i++) fixedLit[i] = 8;
    const fixedDist = new Uint8Array(30).fill(5);
    parse = optimalParse(raw, bestLen, bestDist, fixedLit, fixedDist);
    litLen = null;
    distLen = null;
  }
  const fix = emitFixedBlock(raw, parse.lens, parse.dists);
  let best = fix;
  if (litLen !== null && distLen !== null) {
    const dyn = emitDynamicBlock(raw, parse.lens, parse.dists, litLen, distLen);
    if (dyn !== null && dyn.length < best.length) best = dyn;
  }
  return zlibWrap(best, raw);
}

/** The best zlib stream of `raw`: optimal parsing, or zlib level 9 when it does not win. */
function deflateBest(raw) {
  const mine = optimalDeflate(raw);
  const zlib = deflateSync(raw, { level: 9, memLevel: 9 });
  return mine.length <= zlib.length ? mine : zlib;
}

// -------------------------------------------------------------------- encoding

const SCREEN = { level: 6, memLevel: 8 };

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The smallest PNG of one image: screen every form and filter choice, then write the winner. */
function encodePng(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  const idat = deflateBest(best.data);
  return pngOfForm(width, height, best.form, idat);
}

// ------------------------------------------------------------------------ main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(rgba, width, height));
}
