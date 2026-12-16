// fileio.js — GIỮ NGUYÊN CHẤT LƯỢNG FILE GỐC khi lưu ảnh đã xoá logo
// • PNG: tự mã hoá PNG từ đúng từng điểm ảnh (không qua canvas → không làm tròn màu ở chỗ trong suốt),
//   nén không mất dữ liệu, chép lại hồ sơ màu (ICC), DPI, EXIF, chữ mô tả của file gốc.
// • JPG / WebP: chép lại hồ sơ màu (ICC), EXIF, XMP, IPTC, DPI của file gốc vào file mới.
// Chạy được trong Worker.

const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf, s = 0, e = buf.length) { let c = 0xffffffff; for (let i = s; i < e; i++) c = CRC_T[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const w32 = (b, o, v) => { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };
const str = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
function concat(parts) { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; }

// ---------- PNG ----------
export function isPng(b) { return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47; }
export function pngChunks(b) {
  const out = []; let o = 8;
  while (o + 12 <= b.length) { const len = u32(b, o), type = str(b, o + 4, 4); out.push({ type, start: o, end: o + 12 + len, data: b.subarray(o + 8, o + 8 + len) }); o += 12 + len; if (type === 'IEND') break; }
  return out;
}
function chunk(type, data) {
  const c = new Uint8Array(12 + data.length); w32(c, 0, data.length);
  for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
  c.set(data, 8); w32(c, 8 + data.length, crc32(c, 4, 8 + data.length)); return c;
}
async function zlib(raw) {
  const s = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
// các mảnh thông tin của file gốc được chép sang (màu, DPI, EXIF, chữ mô tả)
// (kể cả 'caBX' = Content Credentials / C2PA: thông tin nguồn gốc ảnh của file gốc được giữ lại như cũ)
const PNG_KEEP_BEFORE = ['iCCP', 'sRGB', 'gAMA', 'cHRM', 'cICP', 'sBIT', 'pHYs', 'eXIf', 'tEXt', 'zTXt', 'iTXt', 'caBX'];

// mã hoá PNG từ RGBA 8-bit; ảnh không có điểm trong suốt → lưu RGB (nhẹ hơn, cùng chất lượng)
export async function encodePng(rgba, W, H, origBuf) {
  let opaque = true; for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { opaque = false; break; }
  const bpp = opaque ? 3 : 4, stride = W * bpp;
  const raw = new Uint8Array((stride + 1) * H);
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride), cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < H; y++) {
    for (let x = 0, s = y * W * 4, d = 0; x < W; x++, s += 4) { cur[d++] = rgba[s]; cur[d++] = rgba[s + 1]; cur[d++] = rgba[s + 2]; if (bpp === 4) cur[d++] = rgba[s + 3]; }
    // chọn bộ lọc dòng cho file nhỏ nhất (không ảnh hưởng chất lượng — PNG luôn không mất dữ liệu)
    let bestF = 0, bestS = Infinity;
    for (let f = 0; f < 5; f++) {
      const c = cand[f]; let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0, b = y ? prev[i] : 0, cc = i >= bpp && y ? prev[i - bpp] : 0;
        let p;
        if (f === 0) p = 0; else if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
        else { const q = a + b - cc, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - cc); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : cc; }
        const v = (cur[i] - p) & 255; c[i] = v; sum += v < 128 ? v : 256 - v;
        if (sum >= bestS) break;
      }
      if (sum < bestS) { bestS = sum; bestF = f; }
    }
    raw[y * (stride + 1)] = bestF; raw.set(cand[bestF], y * (stride + 1) + 1);
    prev.set(cur);
  }
  const ihdr = new Uint8Array(13); w32(ihdr, 0, W); w32(ihdr, 4, H); ihdr[8] = 8; ihdr[9] = opaque ? 2 : 6;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (origBuf && isPng(origBuf)) for (const c of pngChunks(origBuf)) if (PNG_KEEP_BEFORE.includes(c.type) && !(c.type === 'sBIT')) parts.push(c.type === 'eXIf' ? chunk('eXIf', fixExifOrientation(c.data.slice())) : origBuf.subarray(c.start, c.end));
  parts.push(chunk('IDAT', await zlib(raw)), chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}
export function pngInfo(b) { if (!isPng(b)) return null; const h = pngChunks(b)[0]; return h?.type === 'IHDR' ? { depth: h.data[8], colorType: h.data[9] } : null; }

// ---------- EXIF: ảnh đã được xoay đúng chiều khi đọc → đặt lại "Orientation = 1" để không bị xoay 2 lần ----------
function fixExifOrientation(t, base = 0) {
  try {
    const le = t[base] === 0x49; const g16 = (o) => le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1];
    const g32 = (o) => le ? (t[o] | (t[o + 1] << 8) | (t[o + 2] << 16) | (t[o + 3] << 24)) >>> 0 : u32(t, o);
    const ifd = base + g32(base + 4), n = g16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (g16(e) === 0x0112) { if (le) { t[e + 8] = 1; t[e + 9] = 0; } else { t[e + 8] = 0; t[e + 9] = 1; } }
    }
  } catch { /* EXIF lạ: để nguyên */ }
  return t;
}

// ---------- JPEG ----------
export function isJpeg(b) { return b.length > 3 && b[0] === 0xff && b[1] === 0xd8; }
function jpegSegments(b) {
  const out = []; let o = 2;
  while (o + 4 <= b.length && b[o] === 0xff) {
    const m = b[o + 1]; if (m === 0xda || m === 0xd9) break;
    if (m >= 0xd0 && m <= 0xd7 || m === 0x01) { o += 2; continue; }
    const len = (b[o + 2] << 8) | b[o + 3]; out.push({ m, start: o, end: o + 2 + len }); o += 2 + len;
  }
  return { segs: out, body: o };
}
function jpegCopyMeta(orig, neu) {
  const A = jpegSegments(orig), B = jpegSegments(neu);
  const keep = A.segs.filter((s) => (s.m >= 0xe0 && s.m <= 0xef) || s.m === 0xfe).map((s) => {
    const seg = orig.slice(s.start, s.end);
    if (s.m === 0xe1 && str(seg, 4, 6) === 'Exif\0\0') fixExifOrientation(seg, 10);
    return seg;
  });
  if (!keep.length) return neu;
  // bỏ APP0/APPn/COM của file mới (thay bằng của file gốc), giữ nguyên phần ảnh đã nén
  const rest = B.segs.filter((s) => !((s.m >= 0xe0 && s.m <= 0xef) || s.m === 0xfe)).map((s) => neu.subarray(s.start, s.end));
  return concat([new Uint8Array([0xff, 0xd8]), ...keep, ...rest, neu.subarray(B.body)]);
}

// ---------- WebP ----------
export function isWebp(b) { return b.length > 12 && str(b, 0, 4) === 'RIFF' && str(b, 8, 4) === 'WEBP'; }
function riffChunks(b) { const out = []; let o = 12; while (o + 8 <= b.length) { const t = str(b, o, 4), n = b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24); out.push({ t, data: b.subarray(o + 8, o + 8 + n) }); o += 8 + n + (n & 1); } return out; }
function rchunk(t, d) { const pad = d.length & 1, c = new Uint8Array(8 + d.length + pad); for (let i = 0; i < 4; i++) c[i] = t.charCodeAt(i); c[4] = d.length & 255; c[5] = (d.length >> 8) & 255; c[6] = (d.length >> 16) & 255; c[7] = (d.length >>> 24) & 255; c.set(d, 8); return c; }
function webpCopyMeta(orig, neu, W, H) {
  const A = riffChunks(orig), B = riffChunks(neu);
  const icc = A.find((c) => c.t === 'ICCP'), exif = A.find((c) => c.t === 'EXIF'), xmp = A.find((c) => c.t === 'XMP '), c2pa = A.filter((c) => c.t === 'C2PA');
  if (!icc && !exif && !xmp && !c2pa.length) return neu;
  const img = B.filter((c) => c.t === 'VP8 ' || c.t === 'VP8L' || c.t === 'ALPH');
  const alpha = B.some((c) => c.t === 'ALPH') || (B.find((c) => c.t === 'VP8L')?.data[4] & 0x10) || (B.find((c) => c.t === 'VP8X')?.data[0] & 0x10);
  const x = new Uint8Array(10);
  x[0] = (icc ? 0x20 : 0) | (alpha ? 0x10 : 0) | (exif ? 0x08 : 0) | (xmp ? 0x04 : 0);
  const w1 = W - 1, h1 = H - 1; x[4] = w1 & 255; x[5] = (w1 >> 8) & 255; x[6] = (w1 >> 16) & 255; x[7] = h1 & 255; x[8] = (h1 >> 8) & 255; x[9] = (h1 >> 16) & 255;
  const body = concat([rchunk('VP8X', x), ...(icc ? [rchunk('ICCP', icc.data)] : []), ...img.map((c) => rchunk(c.t, c.data)),
    ...(exif ? [rchunk('EXIF', fixExifOrientation(exif.data.slice(), str(exif.data, 0, 6) === 'Exif\0\0' ? 6 : 0))] : []), ...(xmp ? [rchunk('XMP ', xmp.data)] : []), ...c2pa.map((c) => rchunk('C2PA', c.data))]);
  const head = new Uint8Array(12); head.set([0x52, 0x49, 0x46, 0x46]); const n = body.length + 4; head[4] = n & 255; head[5] = (n >> 8) & 255; head[6] = (n >> 16) & 255; head[7] = (n >>> 24) & 255; head.set([0x57, 0x45, 0x42, 0x50], 8);
  return concat([head, body]);
}

// chép thông tin file gốc (màu, EXIF, DPI…) sang file mới cùng định dạng
export function copyMeta(orig, neu, W, H) {
  try {
    if (isJpeg(orig) && isJpeg(neu)) return jpegCopyMeta(orig, neu);
    if (isWebp(orig) && isWebp(neu)) return webpCopyMeta(orig, neu, W, H);
  } catch (e) { /* file lạ: giữ file mới */ }
  return neu;
}
