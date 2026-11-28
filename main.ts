// Lossless PNG squeezer: decode each stored screenshot, then write the smallest exact PNG found
// among colour-type/palette reductions, per-row adaptive filters, and zlib level-9 streams.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CRC_T = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf, s, e) { let c = -1; for (let i = s; i < e; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, 'ascii'); out.set(data, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}
function paeth(a, b, c) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }

function decode(buf) {
  let w = 0, h = 0, ct = 6, plte = null, trns = null; const idat = [];
  let off = 8;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const ch = CH[ct], stride = w * ch;
  const px = new Uint8Array(w * h * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      const v = row[i];
      cur[i] = f === 0 ? v : f === 1 ? (v + a) & 255 : f === 2 ? (v + b) & 255 : f === 3 ? (v + ((a + b) >> 1)) & 255 : (v + paeth(a, b, c)) & 255;
    }
    prev.set(cur);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, i = x * ch;
      if (ct === 6) { px[o] = cur[i]; px[o + 1] = cur[i + 1]; px[o + 2] = cur[i + 2]; px[o + 3] = cur[i + 3]; }
      else if (ct === 2) { px[o] = cur[i]; px[o + 1] = cur[i + 1]; px[o + 2] = cur[i + 2]; px[o + 3] = trns && cur[i] === trns[1] && cur[i + 1] === trns[3] && cur[i + 2] === trns[5] ? 0 : 255; }
      else if (ct === 0) { px[o] = px[o + 1] = px[o + 2] = cur[i]; px[o + 3] = trns && cur[i] === trns[1] ? 0 : 255; }
      else if (ct === 4) { px[o] = px[o + 1] = px[o + 2] = cur[i]; px[o + 3] = cur[i + 1]; }
      else { const idx = cur[i]; px[o] = plte[idx * 3]; px[o + 1] = plte[idx * 3 + 1]; px[o + 2] = plte[idx * 3 + 2]; px[o + 3] = trns && idx < trns.length ? trns[idx] : 255; }
    }
  }
  return { w, h, px };
}

function filterStream(raw, w, h, bpp, mode) {
  const stride = w * bpp;
  const out = new Uint8Array(h * (stride + 1));
  const scratch = new Uint8Array(stride);
  const hist = new Int32Array(256);
  const touched = [];
  for (let y = 0; y < h; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? raw.subarray((y - 1) * stride, y * stride) : null;
    let bestF = 4, bestScore = mode === 'entropy' ? -Infinity : Infinity;
    const filters = mode === 'paeth' ? [4] : mode === 'sub' ? [1] : mode === 'up' ? [2] : [0, 1, 2, 3, 4];
    for (const f of filters) {
      let score = 0;
      if (mode === 'entropy') { touched.length = 0; }
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0;
        const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? ((a + b) >> 1) : paeth(a, b, c);
        const v = (row[i] - pred) & 255;
        scratch[i] = v;
        if (mode === 'entropy') { if (hist[v] === 0) touched.push(v); hist[v]++; }
        else { score += v < 128 ? v : 256 - v; if (score >= bestScore) break; }
      }
      if (mode === 'entropy') {
        score = 0;
        for (const v of touched) { score += hist[v] * Math.log2(hist[v]); hist[v] = 0; }
        if (score > bestScore) { bestScore = score; bestF = f; out.set(scratch, y * (stride + 1) + 1); }
      } else if (score < bestScore) { bestScore = score; bestF = f; out.set(scratch, y * (stride + 1) + 1); }
    }
    out[y * (stride + 1)] = bestF;
  }
  return out;
}

function encode(w, h, ct, plte, trns, stream) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = ct;
  const parts = [Buffer.from(SIG), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', stream), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function squeeze(w, h, px, budgetMs) {
  const n = w * h;
  let allOpaque = true, allGray = true;
  const colors = new Map();
  let transKey = -1, transCount = 0, partialAlpha = false;
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], a = px[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (a > 0 && a < 255) partialAlpha = true;
    if (r !== g || g !== b) allGray = false;
    if (a === 0) { const k = (r << 16) | (g << 8) | b; if (transKey === -1) transKey = k; else if (transKey !== k) transCount = 2; }
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    colors.set(key, (colors.get(key) || 0) + 1);
    if (colors.size > 256 && i > 4096) { /* keep scanning flags; palette ruled out */ }
  }
  const cands = [];
  const mkRaw = (bpp, fill) => { const raw = new Uint8Array(n * bpp); fill(raw); return raw; };
  if (colors.size <= 256) {
    const entries = [...colors.entries()].sort((x, y) => y[1] - x[1]);
    const orders = [entries, [...entries].sort((x, y) => ((x[0] & 255) < 255 ? 0 : 1) - ((y[0] & 255) < 255 ? 0 : 1) || y[1] - x[1])];
    for (const ord of orders) {
      const idx = new Map(ord.map((e, i) => [e[0], i]));
      const plte = new Uint8Array(ord.length * 3);
      let lastTrans = -1;
      ord.forEach((e, i) => { plte[i * 3] = e[0] >>> 24; plte[i * 3 + 1] = (e[0] >>> 16) & 255; plte[i * 3 + 2] = (e[0] >>> 8) & 255; if ((e[0] & 255) < 255) lastTrans = i; });
      let trns = null;
      if (lastTrans >= 0) { trns = new Uint8Array(lastTrans + 1); ord.forEach((e, i) => { if (i <= lastTrans) trns[i] = e[0] & 255; }); }
      cands.push({ ct: 3, bpp: 1, plte, trns, raw: mkRaw(1, (raw) => { for (let i = 0; i < n; i++) raw[i] = idx.get(((px[i * 4] << 24) | (px[i * 4 + 1] << 16) | (px[i * 4 + 2] << 8) | px[i * 4 + 3]) >>> 0); }) });
    }
  }
  if (allGray && allOpaque) cands.push({ ct: 0, bpp: 1, raw: mkRaw(1, (raw) => { for (let i = 0; i < n; i++) raw[i] = px[i * 4]; }) });
  else if (allGray && !partialAlpha && transKey >= 0 && transCount < 2) {
    const trns = new Uint8Array([0, (transKey >> 16) & 255]);
    cands.push({ ct: 0, bpp: 1, trns, raw: mkRaw(1, (raw) => { for (let i = 0; i < n; i++) raw[i] = px[i * 4]; }) });
  } else if (allGray) cands.push({ ct: 4, bpp: 2, raw: mkRaw(2, (raw) => { for (let i = 0; i < n; i++) { raw[i * 2] = px[i * 4]; raw[i * 2 + 1] = px[i * 4 + 3]; } }) });
  if (!allGray && allOpaque) cands.push({ ct: 2, bpp: 3, raw: mkRaw(3, (raw) => { for (let i = 0; i < n; i++) { raw[i * 3] = px[i * 4]; raw[i * 3 + 1] = px[i * 4 + 1]; raw[i * 3 + 2] = px[i * 4 + 2]; } }) });
  else if (!allGray && !partialAlpha && transKey >= 0 && transCount < 2) {
    const trns = new Uint8Array([0, (transKey >> 16) & 255, 0, (transKey >> 8) & 255, 0, transKey & 255]);
    cands.push({ ct: 2, bpp: 3, trns, raw: mkRaw(3, (raw) => { for (let i = 0; i < n; i++) { raw[i * 3] = px[i * 4]; raw[i * 3 + 1] = px[i * 4 + 1]; raw[i * 3 + 2] = px[i * 4 + 2]; } }) });
  }
  if (cands.length === 0) cands.push({ ct: 6, bpp: 4, raw: mkRaw(4, (raw) => raw.set(px)) });

  let best = null;
  const t0 = Date.now();
  for (const c of cands) {
    const streams = [filterStream(c.raw, w, h, c.bpp, 'adaptive'), filterStream(c.raw, w, h, c.bpp, 'entropy')];
    if (Date.now() - t0 < budgetMs) streams.push(filterStream(c.raw, w, h, c.bpp, 'paeth'), filterStream(c.raw, w, h, c.bpp, 'sub'), filterStream(c.raw, w, h, c.bpp, 'up'));
    for (const s of streams) {
      for (const opt of [{ level: 9, memLevel: 9, strategy: constants.Z_FILTERED }, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }, { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }]) {
        const z = deflateSync(s, opt);
        const png = encode(w, h, c.ct, c.plte ?? null, c.trns ?? null, z);
        if (!best || png.length < best.length) best = png;
        if (Date.now() - t0 > budgetMs) break;
      }
    }
  }
  return best;
}

const start = Date.now();
const ids = readdirSync(I).sort();
for (const id of ids) {
  const { w, h, px } = decode(readFileSync(join(I, id, 'image.png')));
  const left = 50000 - (Date.now() - start);
  const png = squeeze(w, h, px, Math.max(800, left / Math.max(1, ids.length)));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
