// A fast, deterministic DEFLATE encoder for the png-squeeze bounty.
// Pure Node built-ins plus typed arrays; no clock, no randomness, no I/O.
//
// Two-stage parse per block, in the manner of zopfli/libdeflate:
//   1. Greedy lazy tokenize (hash-chain matcher) -> first Huffman lengths.
//   2. Optimal-parse dynamic program with those lengths as the cost model
//      (candidates: the greedy match at each position plus a cheap
//      chain-walk's best matches per distance bucket), then the Huffman
//      lengths are rebuilt from the DP tokens and the DP runs once more.
// Blocks are 256 KiB of input; a block that would expand is stored.
//
// Interface: deflateCustom(data: Uint8Array) -> Uint8Array (raw deflate
// stream, no zlib wrapper).

const MAX_MATCH = 258;
const MIN_MATCH = 3;
const WINDOW = 32768;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const BLOCK = 1000000000;
const MAX_CHAIN = 1024;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCode(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// ---- Huffman lengths from frequencies, capped at maxBits (zlib's method) ----
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  const heapF = new Float64Array(2 * n);
  const heapI = new Int32Array(2 * n);
  let heapN = 0;
  const push = (f, id) => {
    let i = heapN++;
    heapF[i] = f; heapI[i] = id;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf;
      const ti = heapI[p]; heapI[p] = heapI[i]; heapI[i] = ti;
      i = p;
    }
  };
  const pop = () => {
    const f = heapF[0], id = heapI[0];
    heapN--;
    heapF[0] = heapF[heapN]; heapI[0] = heapI[heapN];
    let i = 0;
    for (;;) {
      const l = i * 2 + 1, r = l + 1;
      let m = i;
      if (l < heapN && heapF[l] < heapF[m]) m = l;
      if (r < heapN && heapF[r] < heapF[m]) m = r;
      if (m === i) break;
      const tf = heapF[m]; heapF[m] = heapF[i]; heapF[i] = tf;
      const ti = heapI[m]; heapI[m] = heapI[i]; heapI[i] = ti;
      i = m;
    }
    return [f, id];
  };
  for (const s of syms) push(freq[s], s);
  const left = new Int32Array(2 * n).fill(-1);
  const right = new Int32Array(2 * n).fill(-1);
  let next = n;
  while (heapN > 1) {
    const [f1, a] = pop();
    const [f2, b] = pop();
    left[next] = a; right[next] = b;
    push(f1 + f2, next);
    next++;
  }
  const root = heapI[0];
  const depth = new Int32Array(2 * n);
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (left[node] === -1) { len[node] = depth[node]; continue; }
    depth[left[node]] = depth[node] + 1;
    depth[right[node]] = depth[node] + 1;
    stack.push(left[node], right[node]);
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    if (len[s] > maxBits) { blCount[maxBits]++; overflow++; }
    else blCount[len[s]]++;
  }
  while (overflow > 0) {
    let m = maxBits - 1;
    while (m > 0 && blCount[m] === 0) m--;
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) len[order[idx++]] = bits;
  }
  // Repair: the lengths must form a complete prefix code (Kraft sum
  // exactly 2^maxBits), or the decoder rejects the block. Adjust the
  // rarest symbols up / the most frequent down until it is complete.
  const target = 1 << maxBits;
  let kraft = 0;
  for (const s of syms) kraft += 1 << (maxBits - len[s]);
  let guard = 0;
  while (kraft > target && guard++ < 10000) {
    // lengthen the rarest symbol that is not already at maxBits
    let s = -1;
    for (let i = order.length - 1; i >= 0; i--) {
      if (len[order[i]] < maxBits) { s = order[i]; break; }
    }
    if (s < 0) break;
    kraft -= 1 << (maxBits - len[s]);
    len[s]++;
    kraft += 1 << (maxBits - len[s]);
  }
  guard = 0;
  while (kraft < target && guard++ < 10000) {
    // shorten the most frequent symbol that is longer than 1 bit
    let s = -1;
    for (let i = 0; i < order.length; i++) {
      if (len[order[i]] > 1) { s = order[i]; break; }
    }
    if (s < 0) break;
    kraft -= 1 << (maxBits - len[s]);
    len[s]--;
    kraft += 1 << (maxBits - len[s]);
  }
  return len;
}

function canonicalCodes(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

class BitWriter {
  constructor() { this.bytes = []; this.buf = 0; this.nbits = 0; }
  writeBits(code, len) {
    this.buf |= (code & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.buf & 0xff); this.buf >>>= 8; this.nbits -= 8; }
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.buf & 0xff); this.buf = 0; this.nbits = 0; }
  }
  result() { return new Uint8Array(this.bytes); }
}

// ---- shared matcher state for one block ----
function makeMatcher(data, start, end) {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(end - start + 1);
  const d = data;
  const hashAt = (i) => ((((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) * 0x9e3779b1) >>> 17) & HASH_MASK;
  const insert = (i) => {
    const h = hashAt(i);
    prev[i - start] = head[h];
    head[h] = i;
  };
  // Longest match at i, chain-capped. Returns [len, dist, closeLen, closeDist]
  // where the close match is the longest with distance < 256.
  const bestMatch = (i, maxChain) => {
    let matchLen = 0, matchDist = 0, closeLen = 0, closeDist = 0;
    const h = hashAt(i);
    let cand = head[h];
    let chain = 0;
    const bestPossible = Math.min(MAX_MATCH, end - i);
    while (cand !== -1 && chain < maxChain) {
      const distC = i - cand;
      if (distC > WINDOW) break;
      let len = 0;
      if (d[cand] === d[i] && d[cand + 1] === d[i + 1] && d[cand + 2] === d[i + 2]) {
        len = 3;
        const maxLen = Math.min(bestPossible, end - cand);
        while (len < maxLen && d[cand + len] === d[i + len]) len++;
      }
      if (len > matchLen) {
        matchLen = len; matchDist = distC;
        if (len >= bestPossible) break;
      }
      if (distC < 256 && len > closeLen) { closeLen = len; closeDist = distC; }
      cand = prev[cand - start];
      chain++;
    }
    return [matchLen, matchDist, closeLen, closeDist];
  };
  return { head, prev, insert, bestMatch, hashAt };
}

// Greedy lazy tokenize. Records, for every position, the best match the
// matcher found there (gLen/gDist) and the best close match (distance < 256,
// gCloseLen/gCloseDist), for the DP to reuse.
function tokenize(data, start, end, m, gLen, gDist, gCloseLen, gCloseDist) {
  const n = end - start;
  const lit = new Int32Array(n + 1);
  const dist = new Int32Array(n + 1);
  const mlen = new Int32Array(n + 1);
  let ntok = 0;
  const d = data;
  let i = start;
  const last = end - MIN_MATCH;
  let pending = null;
  while (i <= last) {
    const [matchLen, matchDist, closeLen, closeDist] = pending ?? m.bestMatch(i, MAX_CHAIN);
    pending = null;
    gLen[i - start] = matchLen;
    gDist[i - start] = matchDist;
    gCloseLen[i - start] = closeLen;
    gCloseDist[i - start] = closeDist;
    m.insert(i);
    if (matchLen >= MIN_MATCH) {
      if (i + 1 <= last) {
        const [m2, d2, c2, cd2] = m.bestMatch(i + 1, MAX_CHAIN);
        if (m2 > matchLen) {
          gLen[i + 1 - start] = m2;
          gDist[i + 1 - start] = d2;
          gCloseLen[i + 1 - start] = c2;
          gCloseDist[i + 1 - start] = cd2;
          lit[ntok] = d[i]; dist[ntok] = -1; mlen[ntok] = 0; ntok++;
          i++;
          pending = [m2, d2, c2, cd2];
          continue;
        }
      }
      lit[ntok] = 257 + lenCode(matchLen); dist[ntok] = matchDist - 1; mlen[ntok] = matchLen; ntok++;
      for (let k = 1; k < matchLen && i + k <= last; k++) m.insert(i + k);
      i += matchLen;
    } else {
      lit[ntok] = d[i]; dist[ntok] = -1; mlen[ntok] = 0; ntok++;
      i++;
    }
  }
  while (i < end) { lit[ntok] = d[i]; dist[ntok] = -1; mlen[ntok] = 0; ntok++; i++; }
  lit[ntok] = 256; dist[ntok] = -1; mlen[ntok] = 0; ntok++;
  return { lit, dist, mlen, ntok };
}

// Propagate matches forward: if the longest match at i is (len, dist) with
// len > 1, then at i+1 there is a match (len-1, dist). This fills in the
// positions the greedy pass jumped over, so the DP has a match candidate at
// every position without its own chain walk.
function propagate(gLen, gDist, n) {
  for (let i = 0; i < n; i++) {
    if (gLen[i] > 1) {
      const l = gLen[i] - 1;
      if (l > gLen[i + 1]) { gLen[i + 1] = l; gDist[i + 1] = gDist[i]; }
    }
  }
}

// Optimal-parse DP over [start, end) with the given Huffman lengths.
// Candidates at each position come from the propagated greedy matches
// (longest + best close, each also at the shorter lengths that are the
// maxima of the lower length codes). Where the propagated match is weak
// (under 32), a short chain walk over the positions already processed
// adds the best match per distance bucket — those are the positions
// where a better match may exist that propagation cannot see.
// The matcher's table is built incrementally as the DP advances, so
// every chain-walk match is a valid backward reference.
function dpParse(data, start, end, m, gLen, gDist, gCloseLen, gCloseDist, litLen, distLen) {
  const n = end - start;
  const d = data;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const backLen = new Int16Array(n + 1);
  const backDist = new Int32Array(n + 1);
  cost[0] = 0;
  const lit = new Int32Array(n + 1);
  const dist = new Int32Array(n + 1);
  const mlen = new Int32Array(n + 1);
  const head2 = new Int32Array(HASH_SIZE).fill(-1);
  const prev2 = new Int32Array(n + 1);

  const tryMatch = (i, ci, len, distC) => {
    const l = Math.min(len, n - i);
    if (l < MIN_MATCH) return;
    const lcode = lenCode(l);
    const dcode = distCode(distC);
    const mc = ci + litLen[257 + lcode] + LEN_EXTRA[lcode] + distLen[dcode] + DIST_EXTRA[dcode];
    if (mc < cost[i + l]) {
      cost[i + l] = mc;
      backLen[i + l] = l;
      backDist[i + l] = distC - 1;
    }
  };
  const tryMatchShorter = (i, ci, gl, gd) => {
    tryMatch(i, ci, gl, gd);
    const lc = lenCode(gl);
    for (let c = lc - 1; c >= Math.max(0, lc - 3); c--) {
      const l = Math.min(LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1, gl - 1);
      if (l >= MIN_MATCH) tryMatch(i, ci, l, gd);
    }
  };

  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const pos = start + i;
    if (ci !== Infinity) {
      const lc = ci + litLen[d[pos]];
      if (lc < cost[i + 1]) { cost[i + 1] = lc; backLen[i + 1] = 0; }
    }
    if (i <= n - MIN_MATCH && ci !== Infinity) {
      const gl = gLen[i], gd = gDist[i];
      if (gl >= MIN_MATCH) tryMatchShorter(i, ci, gl, gd);
      const cl = gCloseLen[i], cd = gCloseDist[i];
      if (cl >= MIN_MATCH && !(cl === gl && cd === gd)) tryMatchShorter(i, ci, cl, cd);
      // Weak propagated match: look for a better one in the chain.
      if (gl < 32) {
        const h = m.hashAt(pos);
        let cand = head2[h];
        let chain = 0;
        let bestAny = 0, bestAnyD = 0, best512 = 0, best512D = 0;
        const bestPossible = Math.min(MAX_MATCH, n - i);
        while (cand !== -1 && chain < 24) {
          const distC = pos - cand;
          if (distC > WINDOW) break;
          let len = 0;
          if (d[cand] === d[pos] && d[cand + 1] === d[pos + 1] && d[cand + 2] === d[pos + 2]) {
            len = 3;
            const maxLen = Math.min(bestPossible, end - cand);
            while (len < maxLen && d[cand + len] === d[pos + len]) len++;
          }
          if (len > bestAny) { bestAny = len; bestAnyD = distC; }
          if (distC < 512 && len > best512) { best512 = len; best512D = distC; }
          if (len >= bestPossible) break;
          cand = prev2[cand - start];
          chain++;
        }
        if (bestAny >= MIN_MATCH && !(bestAny === gl && bestAnyD === gd)) tryMatchShorter(i, ci, bestAny, bestAnyD);
        if (best512 >= MIN_MATCH && !(best512 === gl && best512D === gd) && !(best512 === bestAny && best512D === bestAnyD)) tryMatchShorter(i, ci, best512, best512D);
      }
    }
    if (i <= n - MIN_MATCH) {
      const h = m.hashAt(pos);
      prev2[i] = head2[h];
      head2[h] = pos;
    }
  }
  // backtrack
  let ntok = 0;
  let i = n;
  const rev = [];
  while (i > 0) {
    const l = backLen[i];
    if (l === 0) { rev.push([d[start + i - 1], -1, 0]); i -= 1; }
    else { rev.push([257 + lenCode(l), backDist[i], l]); i -= l; }
  }
  rev.reverse();
  for (const [s, dd, l] of rev) { lit[ntok] = s; dist[ntok] = dd; mlen[ntok] = l; ntok++; }
  lit[ntok] = 256; dist[ntok] = -1; mlen[ntok] = 0; ntok++;
  return { lit, dist, mlen, ntok };
}

function frequenciesOf(toks) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let i = 0; i < toks.ntok; i++) {
    litFreq[toks.lit[i]]++;
    if (toks.dist[i] >= 0) distFreq[distCode(toks.dist[i] + 1)]++;
  }
  return { litFreq, distFreq };
}

// Emit one dynamic-Huffman block for [start, end).
function emitBlock(data, start, end, bw, isFinal) {
  const blockLen = end - start;
  const m = makeMatcher(data, start, end);
  const gLen = new Int16Array(blockLen + 1);
  const gDist = new Int32Array(blockLen + 1);
  const gCloseLen = new Int16Array(blockLen + 1);
  const gCloseDist = new Int32Array(blockLen + 1);
  const greedy = tokenize(data, start, end, m, gLen, gDist, gCloseLen, gCloseDist);
  propagate(gLen, gDist, blockLen);
  propagate(gCloseLen, gCloseDist, blockLen);
  let { litFreq, distFreq } = frequenciesOf(greedy);
  let litLen = huffmanLengths(litFreq, 15);
  let distLen = huffmanLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) distLen[0] = 1;

  // One optimal-parse pass with Huffman lengths fitted to the greedy tokens.
  let toks = dpParse(data, start, end, m, gLen, gDist, gCloseLen, gCloseDist, litLen, distLen);
  ({ litFreq, distFreq } = frequenciesOf(toks));
  litLen = huffmanLengths(litFreq, 15);
  distLen = huffmanLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) distLen[0] = 1;
  const { lit, dist, mlen, ntok } = toks;

  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;

  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLen.subarray(0, hlit), 0);
  allLens.set(distLen.subarray(0, hdist), hlit);
  const clSymbols = [];
  const clFreq = new Int32Array(19);
  {
    let i = 0;
    while (i < allLens.length) {
      const v = allLens[i];
      if (v === 0) {
        let run = 0;
        while (i + run < allLens.length && allLens[i + run] === 0 && run < 138) run++;
        while (run >= 11) { const take = Math.min(run, 138); clSymbols.push([18, take]); clFreq[18]++; run -= take; i += take; }
        if (run >= 3) { clSymbols.push([17, run]); clFreq[17]++; i += run; }
        else { for (let k = 0; k < run; k++) { clSymbols.push([0, 0]); clFreq[0]++; } i += run; }
      } else {
        clSymbols.push([v, 0]); clFreq[v]++;
        let run = 0;
        while (i + 1 + run < allLens.length && allLens[i + 1 + run] === v && run < 6) run++;
        if (run >= 3) { clSymbols.push([16, run]); clFreq[16]++; i += run; }
        i++;
      }
    }
  }
  const clLen = huffmanLengths(clFreq, 7);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const clCodes = canonicalCodes(clLen);

  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s] of clSymbols) bits += clLen[s];
  for (let i = 0; i < ntok; i++) {
    const s = lit[i];
    bits += litLen[s];
    if (dist[i] >= 0) {
      const dc = distCode(dist[i] + 1);
      bits += distLen[dc] + DIST_EXTRA[dc] + LEN_EXTRA[s - 257];
    }
  }
  const dynBytes = (bits + 7) >> 3;
  if (dynBytes >= blockLen + 5 && blockLen > 0) {
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(0, 2);
    bw.align();
    bw.bytes.push(blockLen & 0xff, (blockLen >> 8) & 0xff, (~blockLen) & 0xff, ((~blockLen) >> 8) & 0xff);
    for (let i = start; i < end; i++) bw.bytes.push(data[i]);
    return;
  }

  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  for (const [s, extra] of clSymbols) {
    bw.writeBits(reverseBits(clCodes[s], clLen[s]), clLen[s]);
    if (s === 16) bw.writeBits(extra - 3, 2);
    else if (s === 17) bw.writeBits(extra - 3, 3);
    else if (s === 18) bw.writeBits(extra - 11, 7);
  }
  for (let i = 0; i < ntok; i++) {
    const s = lit[i];
    bw.writeBits(reverseBits(litCodes[s], litLen[s]), litLen[s]);
    if (dist[i] >= 0) {
      const lc = s - 257;
      if (LEN_EXTRA[lc]) bw.writeBits(mlen[i] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(dist[i] + 1);
      bw.writeBits(reverseBits(distCodes[dc], distLen[dc]), distLen[dc]);
      if (DIST_EXTRA[dc]) bw.writeBits(dist[i] + 1 - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
}

export function deflateCustom(data) {
  const bw = new BitWriter();
  const n = data.length;
  if (n === 0) {
    bw.writeBits(1, 1);
    bw.writeBits(1, 2);
    bw.writeBits(0, 7);
    bw.align();
    return bw.result();
  }
  const points = [];
  for (let s = 0; s < n; s += BLOCK) points.push(s);
  points.push(n);
  for (let b = 0; b < points.length - 1; b++) {
    const start = points[b], end = points[b + 1];
    emitBlock(data, start, end, bw, end === n);
  }
  bw.align();
  return bw.result();
}
