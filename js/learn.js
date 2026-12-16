// learn.js — "dạy" AI một logo/watermark từ nhiều ảnh mẫu.
// Ý tưởng: cùng một watermark xuất hiện trên nhiều nền khác nhau → lấy TRUNG VỊ gradient
// sau khi căn chỉnh sẽ triệt tiêu nền, chỉ còn lại hình logo (không bị lem nền).
// Sau đó ước lượng độ trong suốt (alpha) + màu watermark từng điểm để có thể "trừ ngược" ra ảnh gốc.

import {
  lumFromRGBA, cropF32, detect, geomScales, gradMag, poissonCG, harmonicFill,
  removeSmall, dilate, erode, resample, tightTemplate,
} from './imageops.js';

const median = (arr, n) => {
  const a = arr.subarray ? arr.subarray(0, n) : arr.slice(0, n);
  a.sort();
  return n ? (n & 1 ? a[n >> 1] : (a[(n >> 1) - 1] + a[n >> 1]) / 2) : 0;
};

export function cropFrame(rgba, W, H, fx, fy, s, sy, FW, FH) {
  const out = new Float32Array(FW * FH * 3);
  for (let v = 0; v < FH; v++) {
    const y = fy + (v + 0.5) * sy - 0.5;
    const y0 = Math.floor(y), ty = y - y0;
    for (let u = 0; u < FW; u++) {
      const x = fx + (u + 0.5) * s - 0.5;
      const x0 = Math.floor(x), tx = x - x0;
      for (let c = 0; c < 3; c++) {
        let acc = 0;
        for (let k = 0; k < 4; k++) {
          const xx = Math.min(W - 1, Math.max(0, x0 + (k & 1))), yy = Math.min(H - 1, Math.max(0, y0 + (k >> 1)));
          const wt = ((k & 1) ? tx : 1 - tx) * ((k >> 1) ? ty : 1 - ty);
          acc += rgba[(yy * W + xx) * 4 + c] * wt;
        }
        out[(v * FW + u) * 3 + c] = acc;
      }
    }
  }
  return out;
}

function lum3(c, n) {
  const L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = 0.299 * c[i * 3] + 0.587 * c[i * 3 + 1] + 0.114 * c[i * 3 + 2];
  return L;
}

// Ước lượng hình dạng + alpha + màu từ các khung đã căn chỉnh
export function estimate(crops, FW, FH, opts = {}) {
  const n = crops.length, N = FW * FH;
  const lums = crops.map((c) => lum3(c, N));
  const gx = new Float32Array(N), gy = new Float32Array(N);
  const tmp = new Float32Array(n);
  for (let i = 0; i < N; i++) {
    const x = i % FW, y = (i / FW) | 0;
    if (x < FW - 1) { for (let k = 0; k < n; k++) tmp[k] = lums[k][i + 1] - lums[k][i]; gx[i] = median(tmp, n); }
    if (y < FH - 1) { for (let k = 0; k < n; k++) tmp[k] = lums[k][i + FW] - lums[k][i]; gy[i] = median(tmp, n); }
  }
  const div = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const x = i % FW, y = (i / FW) | 0;
    div[i] = gx[i] - (x > 0 ? gx[i - 1] : 0) + gy[i] - (y > 0 ? gy[i - FW] : 0);
  }
  const Wm = poissonCG(div, FW, FH, 800);
  // khử nền phẳng còn sót (trừ trung vị biên)
  const border = [];
  for (let x = 0; x < FW; x++) { border.push(Wm[x], Wm[(FH - 1) * FW + x]); }
  for (let y = 0; y < FH; y++) { border.push(Wm[y * FW], Wm[y * FW + FW - 1]); }
  const bmed = median(Float32Array.from(border), border.length);
  for (let i = 0; i < N; i++) Wm[i] -= bmed;
  const absW = new Float32Array(N);
  for (let i = 0; i < N; i++) absW[i] = Math.abs(Wm[i]);
  const sorted = Float32Array.from(absW).sort();
  const mx = sorted[Math.min(N - 1, Math.floor(N * 0.995))] || 1;
  const S = new Float32Array(N);
  for (let i = 0; i < N; i++) S[i] = Math.min(1, absW[i] / mx);
  const thr = opts.shapeThr ?? 0.12;
  let mask = new Uint8Array(N);
  for (let i = 0; i < N; i++) mask[i] = S[i] > thr ? 1 : 0;
  mask = removeSmall(mask, FW, FH, Math.max(6, Math.round(N * 0.0004)));
  mask = erode(dilate(mask, FW, FH, 1), FW, FH, 1); // lấp khe nhỏ
  const fillMask = dilate(mask, FW, FH, 2);
  let sgn = 0; for (let i = 0; i < N; i++) if (mask[i]) sgn += Wm[i];
  sgn = sgn >= 0 ? 1 : -1;

  // nền phía sau ước lượng bằng nội suy từ xung quanh
  const bgs = crops.map((c) => harmonicFill(c, FW, FH, 3, fillMask, 250));

  // hồi quy từng điểm: J = a + b·I  →  alpha = 1 - b, màu = a / alpha
  const cand = [[], [], []];
  const regA = new Float32Array(N), regC = new Float32Array(N * 3), regQ = new Float32Array(N);
  if (n >= 4) {
    for (let i = 0; i < N; i++) {
      if (!fillMask[i]) continue;
      let bsum = 0, q = 0; const as = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        let mJ = 0, mI = 0;
        for (let k = 0; k < n; k++) { mJ += crops[k][i * 3 + c]; mI += bgs[k][i * 3 + c]; }
        mJ /= n; mI /= n;
        let vI = 0, cv = 0;
        for (let k = 0; k < n; k++) { const dI = bgs[k][i * 3 + c] - mI; vI += dI * dI; cv += dI * (crops[k][i * 3 + c] - mJ); }
        vI /= n; cv /= n;
        const b = vI > 1 ? cv / vI : 1;
        bsum += b; q += vI; as[c] = mJ - b * mI;
      }
      const ar = 1 - bsum / 3; q /= 3;
      regA[i] = ar; regQ[i] = q;
      if (ar > 0.05) for (let c = 0; c < 3; c++) regC[i * 3 + c] = as[c] / ar;
      if (q > 200 && ar > 0.08 && ar < 0.95 && mask[i]) for (let c = 0; c < 3; c++) cand[c].push(as[c] / ar);
    }
  }
  let color;
  if (opts.color) color = opts.color;
  else if (cand[0].length >= 30) color = cand.map((a) => Math.max(0, Math.min(255, median(Float32Array.from(a), a.length))));
  else color = sgn > 0 ? [255, 255, 255] : [0, 0, 0];

  // alpha từng điểm = trung vị (J - I)/(c - I) trên mọi ảnh & kênh màu
  const alpha = new Float32Array(N);
  const vals = new Float32Array(n * 3);
  for (let i = 0; i < N; i++) {
    if (!fillMask[i]) continue;
    let m = 0;
    for (let k = 0; k < n; k++) for (let c = 0; c < 3; c++) {
      const I = bgs[k][i * 3 + c], den = color[c] - I;
      if (Math.abs(den) > 20) vals[m++] = (crops[k][i * 3 + c] - I) / den;
    }
    let a = m ? median(vals, m) : 0;
    if (!(a > 0.015)) a = 0;
    alpha[i] = Math.min(0.99, a);
  }
  // màu từng điểm (logo nhiều màu) nếu được bật và đủ dữ liệu
  const colorPx = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    let use = false;
    if (opts.multiColor && regQ[i] > 300 && regA[i] > 0.15 && n >= 5) use = true;
    for (let c = 0; c < 3; c++) colorPx[i * 3 + c] = use ? Math.max(0, Math.min(255, regC[i * 3 + c])) : color[c];
  }
  return { alpha, colorPx, color, shape: S, mask, sgn };
}

// Học logo. samples: [{rgba, w, h, box?:{x,y,w,h}}] — ảnh đầu tiên phải có box (trừ khi đã có frame cũ)
export async function learnLogo({ samples, prev, opts = {} }, progress = () => {}) {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  let FW, FH, boxIn, refW, tmplSrc, tW, tH;
  const prevCrops = prev?.crops || [];
  const L0 = samples.length ? lumFromRGBA(samples[0].rgba, samples[0].w, samples[0].h) : null;
  if (prev && prev.fw) {
    ({ fw: FW, fh: FH, boxIn, refW } = prev);
    tmplSrc = prev.tmpl; tW = FW; tH = FH;
  } else {
    const s0 = samples[0], b = s0.box;
    if (!b) throw new Error('Ảnh mẫu đầu tiên cần khoanh vùng logo.');
    const m = Math.round(Math.max(b.w, b.h) * 0.2) + 6;
    const fx0 = Math.max(0, Math.round(b.x - m)), fy0 = Math.max(0, Math.round(b.y - m));
    const fx1 = Math.min(s0.w, Math.round(b.x + b.w + m)), fy1 = Math.min(s0.h, Math.round(b.y + b.h + m));
    FW = fx1 - fx0; FH = fy1 - fy0; refW = s0.w;
    boxIn = { x: Math.round(b.x) - fx0, y: Math.round(b.y) - fy0, w: Math.round(b.w), h: Math.round(b.h) };
    // mẫu lượt 1: chính vùng logo trên ảnh đầu (còn lẫn nền)
    tmplSrc = cropF32(L0, s0.w, Math.round(b.x), Math.round(b.y), boxIn.w, boxIn.h);
    tW = boxIn.w; tH = boxIn.h;
  }
  const lums = samples.map((s, i) => (i === 0 && L0 ? L0 : lumFromRGBA(s.rgba, s.w, s.h)));

  // định vị logo trong từng ảnh → {fx, fy, s, sy, score}
  // frameDet: mẫu bó sát {t, ox, oy, w, h} khi dò bằng model; null = dò bằng vùng khoanh ở ảnh đầu
  const locate = (k, tmpl, tw, th, frameDet, around) => {
    const S = samples[k];
    if (S.box && !around) {
      const s = S.box.w / boxIn.w, sy = S.box.h / boxIn.h;
      return { fx: S.box.x - boxIn.x * s, fy: S.box.y - boxIn.y * sy, s, sy, score: 1, manual: true };
    }
    let roi, scales;
    if (around) {
      const pad = Math.max(FW, FH) * around.s * 0.25;
      roi = { x0: around.fx - pad, y0: around.fy - pad, x1: around.fx + FW * around.s + pad, y1: around.fy + FH * around.sy + pad };
      scales = geomScales(around.s * 0.92, around.s * 1.08, 1.02);
    } else {
      roi = opts.roiFn ? opts.roiFn(S.w, S.h) : { x0: 0, y0: 0, x1: S.w, y1: S.h };
      const r0 = S.w / refW;
      scales = geomScales(r0 * (opts.scaleMin ?? 0.4), r0 * (opts.scaleMax ?? 2.5), 1.08);
    }
    const peaks = frameDet
      ? detect(lums[k], S.w, S.h, frameDet.t, frameDet.w, frameDet.h, { roi, scales, minScore: -1, maxPeaks: 1, workMax: 320 })
      : detect(lums[k], S.w, S.h, tmpl, tw, th, { roi, scales, minScore: -1, maxPeaks: 1, workMax: 320 });
    if (!peaks.length) return null;
    const p = peaks[0];
    if (frameDet) return { fx: p.x - frameDet.ox * p.s, fy: p.y - frameDet.oy * (p.sy || p.s), s: p.s, sy: p.sy || p.s, score: p.score };
    return { fx: p.x - boxIn.x * p.s, fy: p.y - boxIn.y * (p.sy || p.s), s: p.s, sy: p.sy || p.s, score: p.score };
  };

  const isPrev = !!(prev && prev.fw);
  let locs = [];
  for (let k = 0; k < samples.length; k++) {
    progress(`Định vị logo ảnh ${k + 1}/${samples.length} (lượt 1)`, (k + 1) / samples.length * 0.3);
    await tick();
    locs.push(locate(k, tmplSrc, tW, tH, isPrev ? tightTemplate(prev.alphaF, FW, FH) : null, null));
  }
  const buildCrops = () => locs.map((l, k) => (l ? cropFrame(samples[k].rgba, samples[k].w, samples[k].h, l.fx, l.fy, l.s, l.sy, FW, FH) : null));
  const excluded = (k) => opts.exclude && opts.exclude.includes(k);
  // chọn ảnh tin cậy: ảnh khoanh tay + ảnh có điểm khớp cao (frac = tỉ lệ giữ lại)
  const usable = (crops, frac, minSc) => {
    const list = [...prevCrops];
    const auto = [];
    crops.forEach((c, k) => {
      if (!c || excluded(k)) return;
      if (locs[k].manual) list.push(c); else if (locs[k].score >= minSc) auto.push([locs[k].score, c]);
    });
    auto.sort((a, b) => b[0] - a[0]);
    const keep = Math.max(1, Math.ceil(auto.length * frac));
    for (const [, c] of auto.slice(0, keep)) list.push(c);
    return list;
  };
  const toTmpl = (alpha) => tightTemplate(alpha, FW, FH);

  const debug = { pass1: locs.map((l) => l && { ...l }) };
  progress('Tách hình dạng logo khỏi nền (lượt 1)', 0.35); await tick();
  let crops = buildCrops();
  let est = estimate(usable(crops, isPrev ? 0.8 : 0.5, 0.15), FW, FH, opts);

  // lượt 2: tìm lại toàn vùng quét bằng mẫu đã "sạch nền"
  let clean = toTmpl(est.alpha);
  if (!isPrev) {
    for (let k = 0; k < samples.length; k++) {
      if (locs[k]?.manual) continue;
      progress(`Tìm lại logo ảnh ${k + 1}/${samples.length} bằng mẫu sạch (lượt 2)`, 0.35 + (k + 1) / samples.length * 0.3);
      await tick();
      const r = locate(k, null, 0, 0, clean, null);
      if (r && (!locs[k] || r.score >= locs[k].score * 0.8)) locs[k] = r;
    }
    debug.pass2 = locs.map((l) => l && { ...l });
    // học ở độ phân giải của các ảnh có logo lớn → logo to vẫn sắc nét khi xóa
    const ss = locs.filter(Boolean).map((l) => l.s).sort((a, b) => a - b);
    let k = ss.length ? ss[Math.floor((ss.length - 1) * 0.75)] : 1;
    k = Math.min(k, 2.5, Math.sqrt(500000 / (FW * FH)));
    if (k > 1.1) {
      const nFW = Math.round(FW * k), nFH = Math.round(FH * k);
      const kx = nFW / FW, ky = nFH / FH;
      FW = nFW; FH = nFH; refW = refW * kx;
      boxIn = { x: Math.round(boxIn.x * kx), y: Math.round(boxIn.y * ky), w: Math.round(boxIn.w * kx), h: Math.round(boxIn.h * ky) };
      for (const l of locs) if (l) { l.s /= kx; l.sy /= ky; }
    }
    crops = buildCrops();
    est = estimate(usable(crops, 0.8, 0.15), FW, FH, opts);
    clean = toTmpl(est.alpha);
  }

  // lượt 3: căn chỉnh chính xác từng pixel quanh vị trí đã tìm
  for (let k = 0; k < samples.length; k++) {
    if (!locs[k]) continue;
    progress(`Căn chỉnh chính xác ảnh ${k + 1}/${samples.length} (lượt 3)`, 0.65 + (k + 1) / samples.length * 0.2);
    await tick();
    const r = locate(k, null, 0, 0, clean, locs[k]);
    if (r) locs[k] = { ...r, manual: locs[k].manual };
  }
  crops = buildCrops();
  progress('Ước lượng độ trong suốt & màu watermark', 0.9); await tick();
  const all = usable(crops, 1, opts.minAlignScore ?? 0.2);
  est = estimate(all, FW, FH, opts);
  progress('Hoàn tất', 1);
  return {
    fw: FW, fh: FH, boxIn, refW,
    alpha: est.alpha, colorPx: est.colorPx, color: est.color, shape: est.shape, mask: est.mask,
    crops, locs, used: all.length, debug,
  };
}

// ================= Logo từ file PNG gốc =================
// Hình dạng + màu lấy thẳng từ PNG (chính xác tuyệt đối), chỉ cần học ĐỘ MỜ và vị trí/kích thước từ ảnh mẫu.
export function pngFrame(rgba, w, h) {
  const pad = Math.round(Math.max(w, h) * 0.15) + 4;
  const FW = w + 2 * pad, FH = h + 2 * pad;
  const A = new Float32Array(FW * FH), C = new Float32Array(FW * FH * 3);
  let cr = 0, cg = 0, cb = 0, cs = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = (y * w + x) * 4, d = (y + pad) * FW + x + pad, a = rgba[s + 3] / 255;
    A[d] = a; C[d * 3] = rgba[s]; C[d * 3 + 1] = rgba[s + 1]; C[d * 3 + 2] = rgba[s + 2];
    if (a > 0.3) { cr += rgba[s]; cg += rgba[s + 1]; cb += rgba[s + 2]; cs++; }
  }
  const mean = cs ? [cr / cs, cg / cs, cb / cs] : [255, 255, 255];
  for (let i = 0; i < FW * FH; i++) if (A[i] < 0.01) { C[i * 3] = mean[0]; C[i * 3 + 1] = mean[1]; C[i * 3 + 2] = mean[2]; }
  return { FW, FH, pad, A, C, mean, boxIn: { x: pad, y: pad, w, h } };
}

// Ảnh "logo đóng trên nền đen (hoặc trắng) trơn" → PNG trong suốt + độ mờ THẬT.
// Nền đen: J = α·255 (logo trắng) ⇒ α = J/255. Nền trắng: J = 255·(1-α) (logo đen) ⇒ α = 1 - J/255.
export function logoFromPlainBg(id) {
  const { width: w, height: h, data: d } = id;
  const lum = (k) => (d[k] * 299 + d[k + 1] * 587 + d[k + 2] * 114) / 1000;
  const border = [];
  const step = Math.max(1, Math.round((w + h) / 400));
  for (let x = 0; x < w; x += step) { border.push(lum(x * 4), lum(((h - 1) * w + x) * 4)); }
  for (let y = 0; y < h; y += step) { border.push(lum(y * w * 4), lum((y * w + w - 1) * 4)); }
  border.sort((a, b) => a - b);
  const bgL = border[border.length >> 1];
  const kind = bgL < 24 ? 'black' : bgL > 232 ? 'white' : null;
  if (!kind) return null;
  // mức nền theo kênh
  const v = new Float32Array(w * h);
  let peak = 0;
  for (let i = 0; i < w * h; i++) {
    const k = i * 4;
    const val = kind === 'black' ? Math.max(d[k], d[k + 1], d[k + 2]) - bgL : bgL - Math.min(d[k], d[k + 1], d[k + 2]);
    v[i] = val; if (val > peak) peak = val;
  }
  if (peak < 12) return null;
  const thr = Math.max(4, peak * 0.06);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (v[y * w + x] > thr) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0 || (x1 - x0 + 1) * (y1 - y0 + 1) > w * h * 0.4) return null;
  const p = 3; x0 = Math.max(0, x0 - p); y0 = Math.max(0, y0 - p); x1 = Math.min(w - 1, x1 + p); y1 = Math.min(h - 1, y1 + p);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const rgba = new Uint8ClampedArray(cw * ch * 4);
  const full = kind === 'black' ? 255 - bgL : bgL;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const val = v[(y + y0) * w + x + x0];
    const o = (y * cw + x) * 4, c = kind === 'black' ? 255 : 0;
    rgba[o] = rgba[o + 1] = rgba[o + 2] = c;
    rgba[o + 3] = val <= 2 ? 0 : Math.round(Math.min(1, val / peak) * 255);
  }
  return { rgba, w: cw, h: ch, opacity: peak / full, bg: kind, src: { x: x0, y: y0, W: w, H: h } };
}

// độ mờ chung: trung vị của (J - nền)/((màu - nền)·alphaPNG)
export function fitOpacity(crops, A, C, FW, FH) {
  let m = new Uint8Array(FW * FH);
  for (let i = 0; i < FW * FH; i++) if (A[i] > 0.02) m[i] = 1;
  const fillMask = dilate(m, FW, FH, 2);
  const vals = [];
  for (const J of crops) {
    const I = harmonicFill(J, FW, FH, 3, fillMask, 200);
    for (let i = 0; i < FW * FH; i += 1) {
      if (A[i] < 0.3) continue;
      for (let c = 0; c < 3; c++) {
        const den = (C[i * 3 + c] - I[i * 3 + c]) * A[i];
        if (Math.abs(den) > 25) vals.push((J[i * 3 + c] - I[i * 3 + c]) / den);
      }
    }
  }
  if (vals.length < 50) return null;
  const f = Float32Array.from(vals).sort();
  return Math.max(0.03, Math.min(1, f[f.length >> 1]));
}

export async function learnFromPng({ png, samples, opts = {} }, progress = () => {}) {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const fr = pngFrame(png.rgba, png.w, png.h);
  const { FW, FH, A, C } = fr;
  const det = tightTemplate(A, FW, FH);
  const locs = [];
  for (let k = 0; k < samples.length; k++) {
    progress(`Tìm logo PNG trong ảnh ${k + 1}/${samples.length}`, (k + 1) / samples.length * 0.8); await tick();
    const S = samples[k];
    const L = lumFromRGBA(S.rgba, S.w, S.h);
    const roi = opts.roiFn ? opts.roiFn(S.w, S.h) : { x0: 0, y0: 0, x1: S.w, y1: S.h };
    // logo thường rộng 4%–70% bề ngang ảnh
    const scales = geomScales(0.04 * S.w / png.w, 0.7 * S.w / png.w, 1.08);
    const p = detect(L, S.w, S.h, det.t, det.w, det.h, { roi, scales, minScore: -1, maxPeaks: 1, workMax: 320 })[0];
    locs.push(p ? { fx: p.x - det.ox * p.s, fy: p.y - det.oy * (p.sy || p.s), s: p.s, sy: p.sy || p.s, score: p.score } : null);
  }
  const crops = locs.map((l, k) => (l ? cropFrame(samples[k].rgba, samples[k].w, samples[k].h, l.fx, l.fy, l.s, l.sy, FW, FH) : null));
  const good = crops.filter((c, k) => c && locs[k].score >= 0.2 && !(opts.exclude || []).includes(k));
  progress('Đo độ mờ watermark', 0.9); await tick();
  const fit = good.length ? fitOpacity(good, A, C, FW, FH) : null;
  // độ mờ đo thẳng từ ảnh nền đen/trắng là chính xác nhất; chỉ dùng số đo từ ảnh mẫu nếu không có
  const op = png.opacity || fit || opts.opacity || 0.5;
  const alpha = new Float32Array(FW * FH);
  for (let i = 0; i < FW * FH; i++) alpha[i] = A[i] * op;
  // suy ra kích thước tham chiếu từ các ảnh mẫu
  const refs = locs.map((l, k) => (l && l.score >= 0.2 ? samples[k].w / l.s : 0)).filter(Boolean).sort((a, b) => a - b);
  const refW = refs.length ? refs[refs.length >> 1] : FW * 5;
  progress('Hoàn tất', 1);
  return {
    fw: FW, fh: FH, boxIn: fr.boxIn, refW, alpha, colorPx: C, color: fr.mean, crops, locs, used: good.length,
    png: { alpha: A, opacity: op },
  };
}

// ================= Học thêm từ các khung đã căn chỉnh (sau mỗi lần sửa) =================
// model: model đã prepare; crops: Float32 RGB FW×FH. Trả về {alpha, colorPx, color, opacity?}
export function relearnFromCrops(model, crops, opts = {}) {
  const { fw: FW, fh: FH } = model;
  if (model.pngAlpha) {
    const A = model.pngAlphaF;
    const C = model.colorF;
    const op = fitOpacity(crops, A, C, FW, FH);
    if (op == null) return null;
    const alpha = new Float32Array(FW * FH);
    for (let i = 0; i < FW * FH; i++) alpha[i] = A[i] * op;
    return { alpha, colorPx: C, color: model.baseColor || [255, 255, 255], opacity: op };
  }
  if (crops.length < 3) return null;
  const est = estimate(crops, FW, FH, opts);
  return { alpha: est.alpha, colorPx: est.colorPx, color: est.color };
}

// ---- mã hoá để lưu ----
export function u8ToB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function packModel(res) {
  const N = res.fw * res.fh;
  const a = new Uint8Array(N), c = new Uint8Array(N * 3);
  for (let i = 0; i < N; i++) a[i] = Math.round(Math.max(0, Math.min(1, res.alpha[i])) * 255);
  for (let i = 0; i < N * 3; i++) c[i] = Math.round(Math.max(0, Math.min(255, res.colorPx[i])));
  const out = { fw: res.fw, fh: res.fh, boxIn: res.boxIn, refW: res.refW, alpha: u8ToB64(a), color: u8ToB64(c), baseColor: res.color.map(Math.round) };
  if (res.png) {
    const p = new Uint8Array(N);
    for (let i = 0; i < N; i++) p[i] = Math.round(res.png.alpha[i] * 255);
    out.pngAlpha = u8ToB64(p); out.opacity = res.png.opacity;
  }
  return out;
}

// cập nhật alpha/màu đã học lại vào bản ghi logo (giữ nguyên các trường khác)
export function packAlphaColor(alpha, colorPx, N) {
  const a = new Uint8Array(N), c = new Uint8Array(N * 3);
  for (let i = 0; i < N; i++) a[i] = Math.round(Math.max(0, Math.min(1, alpha[i])) * 255);
  for (let i = 0; i < N * 3; i++) c[i] = Math.round(Math.max(0, Math.min(255, colorPx[i])));
  return { alpha: u8ToB64(a), color: u8ToB64(c) };
}

export { resample, gradMag };
