// png-squeeze entry: main.ts. Node 22 runs it as-is (plain JS, erasable
// TypeScript). Deterministic: no clock, no randomness, no network, fixed
// work per image. The only environment reads are the harness-provided
// input/output directories (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR,
// defaulting to /input and /output, exactly as the kit's baseline does);
// they choose where the files are, never how they are compressed.
//
// Pipeline per image (1280x720 RGBA input, stored PNG):
//   1. Decode the input PNG (general decoder, robust to any colour type).
//   2. Analyse: opaque / grey / colours (<=256, with counts) / tRNS key.
//   3. Screen colour-type candidates (palette by count, palette by
//      luminance, grey, grey+alpha, rgb, rgba, tRNS-key rgb/grey) with
//      filters {unfiltered, min-sum, fewest-pairs} weighed by zlib level 6.
//   4. Compress the winner with the custom DEFLATE encoder (deflate.ts).
//   5. Write the PNG (IHDR, PLTE, tRNS, IDAT, IEND) with correct CRCs.
//
// Deterministic: no clock, no randomness, fixed work per image.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { deflateCustom } from './deflate.ts';

const W = 1280, H = 720;

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode (general) ----------
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(pos + 8); height = dv.getUint32(pos + 12);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bpp = Math.max(1, channels); // filter bytes-per-pixel (8-bit samples)
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const v = row[i];
      cur[i] = f === 0 ? v : f === 1 ? (v + a) & 0xff : f === 2 ? (v + b) & 0xff
        : f === 3 ? (v + ((a + b) >> 1)) & 0xff : (v + paeth(a, b, c)) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) { rgba[o] = cur[x * 4]; rgba[o + 1] = cur[x * 4 + 1]; rgba[o + 2] = cur[x * 4 + 2]; rgba[o + 3] = cur[x * 4 + 3]; }
      else if (colorType === 2) { rgba[o] = cur[x * 3]; rgba[o + 1] = cur[x * 3 + 1]; rgba[o + 2] = cur[x * 3 + 2]; rgba[o + 3] = 255; }
      else if (colorType === 0) { rgba[o] = cur[x]; rgba[o + 1] = cur[x]; rgba[o + 2] = cur[x]; rgba[o + 3] = 255; }
      else if (colorType === 4) { rgba[o] = cur[x * 2]; rgba[o + 1] = cur[x * 2]; rgba[o + 2] = cur[x * 2]; rgba[o + 3] = cur[x * 2 + 1]; }
      else if (colorType === 3) {
        const idx = cur[x];
        rgba[o] = plte[idx * 3]; rgba[o + 1] = plte[idx * 3 + 1]; rgba[o + 2] = plte[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { rgba, width, height };
}

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const c = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.entries()].map(([word, count]) => ({
    word, count,
    r: (word >> 24) & 255, g: (word >> 16) & 255, b: (word >> 8) & 255, a: word & 255,
  })) };
}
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

// ---------- samples + palette ----------
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function samplesFor(rgba, cand) {
  const n = rgba.length >>> 2;
  if (cand.ct === 6) return { data: rgba, bpp: 4 };
  const ch = cand.ct === 0 ? 1 : cand.ct === 4 ? 2 : cand.ct === 2 ? 3 : 1;
  const out = new Uint8Array(n * ch);
  if (cand.ct === 3) {
    const index = new Map(cand.entries.map((c, i) => [c.word, i]));
    for (let i = 0; i < n; i++) {
      out[i] = index.get((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]);
    }
    return { data: out, bpp: 1 };
  }
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (cand.ct === 0) out[s] = rgba[d];
    else if (cand.ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return { data: out, bpp: ch };
}

// ---------- filters ----------
function filterRowInto(type, row, prev, bpp, out) {
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = type === 0 ? row[i] : type === 1 ? row[i] - a : type === 2 ? row[i] - b
      : type === 3 ? row[i] - ((a + b) >> 1) : row[i] - paeth(a, b, c);
    out[i] = v & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = (row[i] << 24) >> 24; s += v < 0 ? -v : v; }
  return s;
}
const PAIRS_SEEN = new Uint32Array(65536);
let pairsStamp = 0;
function pairsOf(row) {
  const stamp = ++pairsStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIRS_SEEN[pair] !== stamp) { PAIRS_SEEN[pair] = stamp; n++; }
  }
  return n;
}
function filtered(samples, bpp, strategy) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof strategy === 'number') {
      raw[at] = strategy;
      filterRowInto(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      const cost = strategy === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t]);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------- PNG write ----------
function writePng(cand, raw, deflated) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W); dv.setUint32(4, H);
  ihdr[8] = 8; ihdr[9] = cand.ct; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [chunk('IHDR', ihdr)];
  if (cand.ct === 3) {
    const plte = new Uint8Array(cand.entries.length * 3);
    let transparent = 0;
    cand.entries.forEach((c, i) => {
      plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
      if (c.a !== 255) transparent = i + 1;
    });
    parts.push(chunk('PLTE', plte));
    if (transparent > 0) {
      parts.push(chunk('tRNS', Uint8Array.from(cand.entries.slice(0, transparent), (c) => c.a)));
    }
  } else if (cand.trnsKey !== null && cand.trnsKey !== undefined) {
    if (cand.ct === 0) {
      const t = new Uint8Array(2);
      t[0] = 0; t[1] = cand.trnsKey & 0xff;
      parts.push(chunk('tRNS', t));
    } else {
      const t = new Uint8Array(6);
      t[0] = 0; t[1] = (cand.trnsKey >> 16) & 0xff;
      t[2] = 0; t[3] = (cand.trnsKey >> 8) & 0xff;
      t[4] = 0; t[5] = cand.trnsKey & 0xff;
      parts.push(chunk('tRNS', t));
    }
  }
  // zlib stream: header 0x78 0x9C + deflate + adler32
  const z = new Uint8Array(deflated.length + 6);
  z[0] = 0x78; z[1] = 0x9c;
  z.set(deflated, 2);
  const ad = adler32(raw);
  z[z.length - 4] = (ad >>> 24) & 0xff; z[z.length - 3] = (ad >>> 16) & 0xff;
  z[z.length - 2] = (ad >>> 8) & 0xff; z[z.length - 1] = ad & 0xff;
  parts.push(chunk('IDAT', z));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(8 + total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let off = 8;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// ---------- per-image pipeline ----------
function processImage(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const tkey = transparentKey(rgba, grey);
  const candidates = [];
  if (colours) {
    candidates.push({ ct: 3, entries: paletteOrder(colours, 'count'), desc: 'pal-count' });
    candidates.push({ ct: 3, entries: paletteOrder(colours, 'luminance'), desc: 'pal-lum' });
  }
  if (grey && opaque) candidates.push({ ct: 0, desc: 'grey' });
  if (grey && !opaque) candidates.push({ ct: 4, desc: 'grey-alpha' });
  if (opaque) candidates.push({ ct: 2, desc: 'rgb' });
  if (tkey !== null) {
    if (grey) candidates.push({ ct: 0, trnsKey: tkey, desc: 'grey-trns' });
    else if (opaque === false) candidates.push({ ct: 2, trnsKey: tkey, desc: 'rgb-trns' });
  }
  candidates.push({ ct: 6, desc: 'rgba' });

  // Screen: for each candidate, filters {0, minsum, pairs} at zlib level 6.
  let best = null;
  for (const cand of candidates) {
    const { data, bpp } = samplesFor(rgba, cand);
    for (const strat of [0, 'minsum', 'pairs']) {
      const raw = filtered(data, bpp, strat);
      const n = deflateSync(raw, { level: 6 }).length;
      // chunk overhead (PLTE/tRNS/IHDR/IDAT/IEND headers)
      let overhead = 25 + 12 + 12;
      if (cand.ct === 3) {
        overhead += 12 + cand.entries.length * 3;
        const tr = cand.entries.findIndex((c) => c.a !== 255);
        if (tr >= 0) overhead += 12 + (tr + 1);
      } else if (cand.trnsKey !== null && cand.trnsKey !== undefined) overhead += 12 + (cand.ct === 0 ? 2 : 6);
      const total = n + overhead;
      if (!best || total < best.total) best = { cand, strat, raw, total };
    }
  }
  // Final compression of the winner with the custom deflate.
  const deflated = deflateCustom(best.raw);
  return writePng(best.cand, best.raw, deflated);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== W || height !== H) throw new Error(`${id}: unexpected size ${width}x${height}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), processImage(rgba));
}
