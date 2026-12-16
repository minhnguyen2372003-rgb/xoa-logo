// imageops.js — các phép xử lý ảnh thuần JS (chạy được cả trong Worker lẫn trang chính)
// Không phụ thuộc thư viện ngoài.

// ---------- Bản đồ cơ bản ----------
export function lumFromRGBA(d, w, h) {
  const n = w * h, L = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) L[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  return L;
}

export function cropF32(src, sw, x0, y0, cw, ch, chn = 1) {
  const out = new Float32Array(cw * ch * chn);
  for (let y = 0; y < ch; y++) {
    const so = ((y0 + y) * sw + x0) * chn;
    out.set(src.subarray(so, so + cw * chn), y * cw * chn);
  }
  return out;
}

// Trọng số nội suy theo 1 trục: thu nhỏ = trung bình vùng (area), phóng to = song tuyến
function axisWeights(sn, dn) {
  const res = new Array(dn);
  const f = sn / dn;
  if (f >= 1) {
    for (let d = 0; d < dn; d++) {
      const a = d * f, b = a + f, idx = [], wt = [];
      let tot = 0;
      for (let i = Math.floor(a); i < Math.ceil(b) && i < sn; i++) {
        const w = Math.min(i + 1, b) - Math.max(i, a);
        if (w > 1e-6) { idx.push(i); wt.push(w); tot += w; }
      }
      for (let k = 0; k < wt.length; k++) wt[k] /= tot;
      res[d] = { idx, wt };
    }
  } else {
    for (let d = 0; d < dn; d++) {
      const x = (d + 0.5) * f - 0.5;
      const i0 = Math.floor(x), t = x - i0;
      const a = Math.min(sn - 1, Math.max(0, i0)), b = Math.min(sn - 1, Math.max(0, i0 + 1));
      res[d] = { idx: [a, b], wt: [1 - t, t] };
    }
  }
  return res;
}

export function resample(src, sw, sh, dw, dh, chn = 1) {
  dw = Math.max(1, Math.round(dw)); dh = Math.max(1, Math.round(dh));
  if (dw === sw && dh === sh) return src.slice ? src.slice() : Float32Array.from(src);
  const ax = axisWeights(sw, dw), ay = axisWeights(sh, dh);
  const tmp = new Float32Array(dw * sh * chn);
  for (let y = 0; y < sh; y++) {
    const row = y * sw;
    for (let x = 0; x < dw; x++) {
      const { idx, wt } = ax[x];
      for (let c = 0; c < chn; c++) {
        let s = 0;
        for (let k = 0; k < idx.length; k++) s += src[(row + idx[k]) * chn + c] * wt[k];
        tmp[(y * dw + x) * chn + c] = s;
      }
    }
  }
  const out = new Float32Array(dw * dh * chn);
  for (let y = 0; y < dh; y++) {
    const { idx, wt } = ay[y];
    for (let x = 0; x < dw; x++) {
      for (let c = 0; c < chn; c++) {
        let s = 0;
        for (let k = 0; k < idx.length; k++) s += tmp[(idx[k] * dw + x) * chn + c] * wt[k];
        out[(y * dw + x) * chn + c] = s;
      }
    }
  }
  return out;
}

export function gradMag(L, w, h) {
  const m = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const yu = y > 0 ? y - 1 : 0, yd = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const xl = x > 0 ? x - 1 : 0, xr = x < w - 1 ? x + 1 : w - 1;
      const gx = L[y * w + xr] - L[y * w + xl];
      const gy = L[yd * w + x] - L[yu * w + x];
      m[y * w + x] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  return m;
}

// ---------- So khớp mẫu (NCC trên biên độ gradient) ----------
export function samplePoints(T, tw, th, maxPts) {
  const n = tw * th;
  let sel;
  if (n <= maxPts) {
    sel = new Int32Array(n); for (let i = 0; i < n; i++) sel[i] = i;
  } else {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => T[b] - T[a]);
    const hi = Math.floor(maxPts * 0.6), lo = maxPts - hi;
    sel = new Int32Array(maxPts);
    for (let i = 0; i < hi; i++) sel[i] = order[i];
    const rest = n - hi, step = rest / lo;
    for (let i = 0; i < lo; i++) sel[hi + i] = order[hi + Math.floor(i * step)];
  }
  const N = sel.length, px = new Int32Array(N), py = new Int32Array(N), tv = new Float32Array(N);
  let mean = 0;
  for (let k = 0; k < N; k++) { const i = sel[k]; px[k] = i % tw; py[k] = (i / tw) | 0; tv[k] = T[i]; mean += T[i]; }
  mean /= N;
  let nrm = 0;
  for (let k = 0; k < N; k++) { tv[k] -= mean; nrm += tv[k] * tv[k]; }
  return { px, py, tv, tnorm: Math.sqrt(nrm) || 1e-6, N };
}

export function nccMap(I, iw, ih, pts, tw, th, x0, y0, x1, y1) {
  const nx = x1 - x0 - tw + 1, ny = y1 - y0 - th + 1;
  if (nx <= 0 || ny <= 0) return null;
  const { px, py, tv, tnorm, N } = pts;
  const off = new Int32Array(N);
  for (let k = 0; k < N; k++) off[k] = py[k] * iw + px[k];
  const map = new Float32Array(nx * ny);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const base = (y0 + y) * iw + x0 + x;
      let s1 = 0, s2 = 0, st = 0;
      for (let k = 0; k < N; k++) {
        const v = I[base + off[k]];
        s1 += v; s2 += v * v; st += v * tv[k];
      }
      const vr = s2 - s1 * s1 / N;
      map[y * nx + x] = vr > 1e-6 ? st / (Math.sqrt(vr) * tnorm) : 0;
    }
  }
  return { map, nx, ny };
}

export function geomScales(a, b, step = 1.1) {
  const out = [];
  if (b < a) [a, b] = [b, a];
  for (let s = a; s <= b * 1.0001; s *= step) out.push(s);
  if (!out.length) out.push(a);
  return out;
}

// Tìm logo: trả về danh sách {x, y, s, score} (toạ độ góc trên-trái của khung mẫu, s = px ảnh / px mẫu)
export function detect(L, W, H, tmplSrc, tw, th, opts) {
  const roi = opts.roi || { x0: 0, y0: 0, x1: W, y1: H };
  const x0 = Math.max(0, Math.floor(roi.x0)), y0 = Math.max(0, Math.floor(roi.y0));
  const x1 = Math.min(W, Math.ceil(roi.x1)), y1 = Math.min(H, Math.ceil(roi.y1));
  const rw = x1 - x0, rh = y1 - y0;
  const scales = opts.scales;
  const workMax = opts.workMax || 256;
  const minScore = opts.minScore ?? 0.3;
  const maxPeaks = opts.maxPeaks || 1;
  if (rw < 8 || rh < 8) return [];
  const minS = Math.min(...scales);
  let d = Math.max(1, Math.max(rw, rh) / workMax);
  // giữ đủ chi tiết nét mảnh (chữ) ở tầng thô: cạnh ngắn của mẫu nhỏ nhất ≥ minDetail px
  d = Math.min(d, Math.max(1, Math.min(tw, th) * minS / (opts.minDetail || 24)));
  const ww = Math.max(1, Math.round(rw / d)), wh = Math.max(1, Math.round(rh / d));
  const dx = rw / ww, dy = rh / wh;
  const Lw = resample(cropF32(L, W, x0, y0, rw, rh), rw, rh, ww, wh);
  const Gw = gradMag(Lw, ww, wh);
  const best = new Float32Array(ww * wh).fill(-2);
  const bestS = new Int16Array(ww * wh).fill(-1);
  const sizes = [];
  for (let si = 0; si < scales.length; si++) {
    const s = scales[si];
    const tww = Math.round(tw * s / dx), thw = Math.round(th * s / dy);
    sizes[si] = [tww, thw];
    if (tww < 6 || thw < 6 || tww > ww || thw > wh) continue;
    const T = gradMag(resample(tmplSrc, tw, th, tww, thw), tww, thw);
    const pts = samplePoints(T, tww, thw, opts.points || 300);
    const r = nccMap(Gw, ww, wh, pts, tww, thw, 0, 0, ww, wh);
    if (!r) continue;
    for (let y = 0; y < r.ny; y++) for (let x = 0; x < r.nx; x++) {
      const v = r.map[y * r.nx + x], i = y * ww + x;
      if (v > best[i]) { best[i] = v; bestS[i] = si; }
    }
  }
  // Chọn đỉnh (non-maximum suppression)
  const cand = [];
  for (let i = 0; i < best.length; i++) if (bestS[i] >= 0 && best[i] >= minScore * 0.7) cand.push(i);
  cand.sort((a, b) => best[b] - best[a]);
  const picked = [];
  for (const i of cand) {
    if (picked.length >= maxPeaks * 3) break;
    const x = i % ww, y = (i / ww) | 0, si = bestS[i];
    const [tww, thw] = sizes[si];
    let ok = true;
    for (const p of picked) {
      if (Math.abs(p.wx - x) < Math.max(tww, p.tww) * 0.6 && Math.abs(p.wy - y) < Math.max(thw, p.thw) * 0.6) { ok = false; break; }
    }
    if (ok) picked.push({ wx: x, wy: y, si, tww, thw, coarse: best[i] });
  }
  // Tinh chỉnh ở độ phân giải gốc
  const out = [];
  for (const p of picked) {
    let r = refine(L, W, H, tmplSrc, tw, th, x0 + p.wx * dx, y0 + p.wy * dy, scales[p.si], Math.ceil(Math.max(dx, dy)) + 2, opts);
    // tinh chỉnh lần 2 thật mịn (quan trọng với logo lớn)
    if (r) {
      const r2 = refine(L, W, H, tmplSrc, tw, th, r.x, r.y, r.s, 2, { ...opts, refineScales: [-0.012, -0.009, -0.006, -0.003, 0, 0.003, 0.006, 0.009, 0.012], refinePoints: 2500 });
      if (r2 && r2.score >= r.score) r = r2;
    }
    if (r && r.score >= minScore) {
      let dup = false;
      for (const o of out) {
        if (Math.abs(o.x - r.x) < tw * r.s * 0.5 && Math.abs(o.y - r.y) < th * r.s * 0.5) { dup = true; break; }
      }
      if (!dup) out.push(r);
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, maxPeaks);
}

export function refine(L, W, H, tmplSrc, tw, th, sx, sy, s, rad, opts = {}) {
  const sf = opts.refineScales || [-0.045, -0.03, -0.015, 0, 0.015, 0.03, 0.045];
  const sMax = s * (1 + Math.max(...sf));
  const wx0 = Math.max(0, Math.floor(sx - rad - 2)), wy0 = Math.max(0, Math.floor(sy - rad - 2));
  const wx1 = Math.min(W, Math.ceil(sx + rad + tw * sMax + 3)), wy1 = Math.min(H, Math.ceil(sy + rad + th * sMax + 3));
  const lw = wx1 - wx0, lh = wy1 - wy0;
  if (lw < 4 || lh < 4) return null;
  const G = gradMag(cropF32(L, W, wx0, wy0, lw, lh), lw, lh);
  let best = null;
  for (const f of sf) {
    const s2 = s * (1 + f);
    const tW = Math.round(tw * s2), tH = Math.round(th * s2);
    if (tW < 4 || tH < 4 || tW > lw || tH > lh) continue;
    const T = gradMag(resample(tmplSrc, tw, th, tW, tH), tW, tH);
    const pts = samplePoints(T, tW, tH, opts.refinePoints || 1500);
    const ax0 = Math.max(0, Math.floor(sx - rad) - wx0), ay0 = Math.max(0, Math.floor(sy - rad) - wy0);
    const ax1 = Math.min(lw, Math.ceil(sx + rad) - wx0 + tW), ay1 = Math.min(lh, Math.ceil(sy + rad) - wy0 + tH);
    const r = nccMap(G, lw, lh, pts, tW, tH, ax0, ay0, ax1, ay1);
    if (!r) continue;
    for (let y = 0; y < r.ny; y++) for (let x = 0; x < r.nx; x++) {
      const v = r.map[y * r.nx + x];
      if (!best || v > best.score) best = { x: wx0 + ax0 + x, y: wy0 + ay0 + y, s: tW / tw, sy: tH / th, score: v };
    }
  }
  return best;
}

// ---------- Mặt nạ ----------
export function dilate(mask, w, h, r) {
  if (r <= 0) return mask.slice();
  let cur = mask;
  for (let it = 0; it < r; it++) {
    const out = cur.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (cur[i]) continue;
      if ((x > 0 && cur[i - 1]) || (x < w - 1 && cur[i + 1]) || (y > 0 && cur[i - w]) || (y < h - 1 && cur[i + w])) out[i] = 1;
    }
    cur = out;
  }
  return cur;
}

export function erode(mask, w, h, r) {
  const inv = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) inv[i] = mask[i] ? 0 : 1;
  const d = dilate(inv, w, h, r);
  for (let i = 0; i < d.length; i++) d[i] = d[i] ? 0 : 1;
  return d;
}

export function removeSmall(mask, w, h, minSize) {
  const lab = new Int32Array(w * h), out = new Uint8Array(w * h);
  const stack = [];
  let id = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i]) continue;
    id++; const comp = []; stack.push(i); lab[i] = id;
    while (stack.length) {
      const p = stack.pop(); comp.push(p);
      const x = p % w, y = (p / w) | 0;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) if (q >= 0 && mask[q] && !lab[q]) { lab[q] = id; stack.push(q); }
    }
    if (comp.length >= minSize) for (const p of comp) out[p] = 1;
  }
  return out;
}

export function maskBBox(mask, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

// ---------- Poisson (CG) dựng lại hình logo từ gradient ----------
export function poissonCG(div, w, h, iters = 600, tol = 1e-5) {
  const n = w * h;
  const Ax = (u, out) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let s = 4 * u[i];
      if (x > 0) s -= u[i - 1]; if (x < w - 1) s -= u[i + 1];
      if (y > 0) s -= u[i - w]; if (y < h - 1) s -= u[i + w];
      out[i] = s;
    }
  };
  const u = new Float32Array(n), r = new Float32Array(n), p = new Float32Array(n), Ap = new Float32Array(n);
  for (let i = 0; i < n; i++) { r[i] = -div[i]; p[i] = r[i]; }
  let rr = 0; for (let i = 0; i < n; i++) rr += r[i] * r[i];
  const r0 = rr || 1;
  for (let it = 0; it < iters && rr > tol * tol * r0; it++) {
    Ax(p, Ap);
    let pAp = 0; for (let i = 0; i < n; i++) pAp += p[i] * Ap[i];
    if (pAp <= 0) break;
    const a = rr / pAp;
    let rr2 = 0;
    for (let i = 0; i < n; i++) { u[i] += a * p[i]; r[i] -= a * Ap[i]; rr2 += r[i] * r[i]; }
    const b = rr2 / rr; rr = rr2;
    for (let i = 0; i < n; i++) p[i] = r[i] + b * p[i];
  }
  return u;
}

// Lấp vùng mask bằng nội suy điều hoà (mượt) — dùng để ước lượng nền phía sau logo
export function harmonicFill(img, w, h, chn, mask, iters = 400) {
  const out = Float32Array.from(img);
  const idx = [];
  for (let i = 0; i < w * h; i++) if (mask[i]) idx.push(i);
  if (!idx.length) return out;
  // khởi tạo bằng lan toả "bóc vỏ hành"
  const known = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) known[i] = mask[i] ? 0 : 1;
  let remaining = idx.slice(), guard = 0;
  while (remaining.length && guard++ < 4000) {
    const next = [], setNow = [];
    for (const i of remaining) {
      const x = i % w, y = (i / w) | 0;
      let cnt = 0; const acc = new Float32Array(chn);
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const q of nb) if (q >= 0 && known[q]) { cnt++; for (let c = 0; c < chn; c++) acc[c] += out[q * chn + c]; }
      if (cnt) { for (let c = 0; c < chn; c++) out[i * chn + c] = acc[c] / cnt; setNow.push(i); } else next.push(i);
    }
    for (const i of setNow) known[i] = 1;
    if (!setNow.length) break;
    remaining = next;
  }
  // làm mượt Gauss-Seidel SOR
  const om = 1.8;
  for (let it = 0; it < iters; it++) {
    for (const i of idx) {
      const x = i % w, y = (i / w) | 0;
      for (let c = 0; c < chn; c++) {
        let s = 0, k = 0;
        if (x > 0) { s += out[(i - 1) * chn + c]; k++; }
        if (x < w - 1) { s += out[(i + 1) * chn + c]; k++; }
        if (y > 0) { s += out[(i - w) * chn + c]; k++; }
        if (y < h - 1) { s += out[(i + w) * chn + c]; k++; }
        const v = out[i * chn + c];
        out[i * chn + c] = v + om * (s / k - v);
      }
    }
  }
  return out;
}

// ---------- Vẽ lại vùng: PatchMatch đa tầng, chép mảnh texture thật xung quanh ----------
function downMasked(img, mask, w, h, chn) {
  const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
  const out = new Float32Array(nw * nh * chn), m = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
    let cnt = 0, any = 0; const acc = [0, 0, 0, 0];
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const sx = Math.min(w - 1, 2 * x + dx), sy = Math.min(h - 1, 2 * y + dy), si = sy * w + sx;
      if (mask[si]) { any = 1; continue; }
      cnt++; for (let c = 0; c < chn; c++) acc[c] += img[si * chn + c];
    }
    const o = y * nw + x;
    m[o] = any;
    if (cnt) for (let c = 0; c < chn; c++) out[o * chn + c] = acc[c] / cnt;
  }
  return { img: out, mask: m, w: nw, h: nh };
}

// lấp nhanh bằng loang màu mượt từ viền (dùng tạm trước khi AI vẽ lại)
export function quickFill(rgba, W, H, mask) {
  const bb = maskBBox(mask, W, H);
  if (!bb) return;
  const m = 4, x0 = Math.max(0, bb.x0 - m), y0 = Math.max(0, bb.y0 - m), x1 = Math.min(W, bb.x1 + m), y1 = Math.min(H, bb.y1 + m);
  const w = x1 - x0, h = y1 - y0, img = new Float32Array(w * h * 3), mk = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((y0 + y) * W + x0 + x), o = y * w + x;
    mk[o] = mask[s] ? 1 : 0;
    for (let c = 0; c < 3; c++) img[o * 3 + c] = rgba[s * 4 + c];
  }
  const out = harmonicFill(img, w, h, 3, mk, 150);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * w + x; if (!mk[o]) continue;
    const s = ((y0 + y) * W + x0 + x) * 4;
    for (let c = 0; c < 3; c++) rgba[s + c] = Math.max(0, Math.min(255, Math.round(out[o * 3 + c])));
  }
}

export function inpaintPatch(rgba, W, H, mask, opts = {}) {
  const bb = maskBBox(mask, W, H);
  if (!bb) return;
  const P = opts.patch || 7, r = P >> 1;
  const bw = bb.x1 - bb.x0, bh = bb.y1 - bb.y0;
  const margin = Math.max(3 * P, Math.round(Math.max(bw, bh) * (opts.context || 0.9)));
  const cx0 = Math.max(0, bb.x0 - margin), cy0 = Math.max(0, bb.y0 - margin);
  const cx1 = Math.min(W, bb.x1 + margin), cy1 = Math.min(H, bb.y1 + margin);
  const cw = cx1 - cx0, ch = cy1 - cy0, chn = 3;
  const img0 = new Float32Array(cw * ch * chn), m0 = new Uint8Array(cw * ch);
  // opts.avoid: vùng KHÔNG được lấy làm mẫu (vd. logo khác chưa xoá nằm sát bên) — không vẽ lại, chỉ không chép từ đó
  const av0 = opts.avoid ? new Uint8Array(cw * ch) : null;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const si = (cy0 + y) * W + cx0 + x, di = y * cw + x;
    m0[di] = mask[si] ? 1 : 0;
    if (av0 && opts.avoid[si] && !mask[si]) av0[di] = 1;
    for (let c = 0; c < 3; c++) img0[di * 3 + c] = rgba[si * 4 + c];
  }
  // opts.smooth: độ sáng/màu tổng thể lấy từ VIỀN xung quanh (nội suy mượt), chỉ lấy CHI TIẾT texture từ mảnh chép
  // (kiểu Healing Brush) — tránh vùng vá bị tối/sáng lệch khi mảnh chép đến từ chỗ có bóng đổ.
  let harm = opts.smooth ? harmonicFill(img0, cw, ch, chn, m0, 300) : null;
  // opts.guide: màu nền thật (nhòe) đã biết ở một phần vùng trống → nét lớn lấy theo đó thay vì chỉ nội suy từ viền
  if (opts.guide) {
    const G = opts.guide, gi = new Float32Array(img0), gm = new Uint8Array(m0);
    let used = 0;
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const di = y * cw + x; if (!m0[di]) continue;
      const gx = cx0 + x - G.x0, gy = cy0 + y - G.y0;
      if (gx < 0 || gy < 0 || gx >= G.w || gy >= G.h || !G.ok[gy * G.w + gx]) continue;
      const k = gy * G.w + gx;
      for (let c = 0; c < 3; c++) gi[di * 3 + c] = G.rgb[k * 3 + c];
      gm[di] = 0; used++;
    }
    if (used > 20) {
      // cân lệch màu chung: màu kính học được không khớp tuyệt đối → dời guide sao cho TRUNG BÌNH khớp nội suy từ viền,
      // chỉ giữ phần chênh sáng/tối tương đối bên trong (chỗ đá vụn tối hơn, chỗ nền phẳng sáng hơn…)
      const hb = harm || harmonicFill(img0, cw, ch, chn, m0, 300);
      const off = [0, 0, 0];
      for (let i = 0; i < cw * ch; i++) if (m0[i] && !gm[i]) for (let c = 0; c < 3; c++) off[c] += hb[i * 3 + c] - gi[i * 3 + c];
      for (let c = 0; c < 3; c++) off[c] /= used;
      for (let i = 0; i < cw * ch; i++) if (m0[i] && !gm[i]) for (let c = 0; c < 3; c++) gi[i * 3 + c] += off[c];
      // lấp chỗ chưa biết (viền bóng, nét chữ) bằng nội suy từ cả viền lẫn phần đã biết
      const gf = harmonicFill(gi, cw, ch, chn, gm, 300);
      harm = gf; opts = { ...opts, smooth: true, _ginit: gf };
    }
  }
  // kim tự tháp
  const pyr = [{ img: img0, mask: m0, w: cw, h: ch, av: av0 }];
  while (true) {
    const t = pyr[pyr.length - 1];
    const mb = maskBBox(t.mask, t.w, t.h);
    if (!mb) break;
    const md = Math.max(mb.x1 - mb.x0, mb.y1 - mb.y0);
    if (md <= P * 1.5 || t.w < P * 4 || t.h < P * 4) break;
    const nx = downMasked(t.img, t.mask, t.w, t.h, chn);
    if (t.av) {
      nx.av = new Uint8Array(nx.w * nx.h);
      for (let y = 0; y < nx.h; y++) for (let x = 0; x < nx.w; x++) {
        let a = 0;
        for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) a |= t.av[Math.min(t.h - 1, 2 * y + dy) * t.w + Math.min(t.w - 1, 2 * x + dx)];
        nx.av[y * nx.w + x] = a;
      }
    }
    pyr.push(nx);
  }
  let rng = 12345;
  const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
  let nnfX = null, nnfY = null, prevW = 0, prevH = 0, prevImg = null;
  for (let L = pyr.length - 1; L >= 0; L--) {
    const { img, mask: m, w, h, av } = pyr[L];
    // điểm nguồn hợp lệ: cả mảnh nằm trong ảnh, không chạm vùng cần xoá và không chạm logo khác
    const md = dilate(m, w, h, r);
    const ma = av ? dilate(av, w, h, r) : null;
    const srcList = [];
    for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) if (!md[y * w + x] && !(ma && ma[y * w + x])) srcList.push(y * w + x);
    if (!srcList.length && ma) for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) if (!md[y * w + x]) srcList.push(y * w + x);
    if (!srcList.length) for (let i = 0; i < w * h; i++) if (!m[i]) srcList.push(i);
    if (!srcList.length) return;
    const srcOK = new Uint8Array(w * h); for (const i of srcList) srcOK[i] = 1;
    const tgt = []; for (let i = 0; i < w * h; i++) if (m[i]) tgt.push(i);
    // khởi tạo giá trị vùng trống
    if (L === pyr.length - 1 && opts._ginit && L > 0) {
      // khởi tạo theo màu nền thật nhìn xuyên kính → mảnh chép được chọn đúng loại nền (đá vụn, gạch…) thay vì mảng phẳng
      const G = opts._ginit;
      for (const i of tgt) {
        const x = i % w, y = (i / w) | 0;
        const xa = Math.floor(x * cw / w), xb = Math.max(xa + 1, Math.floor((x + 1) * cw / w));
        const ya = Math.floor(y * ch / h), yb = Math.max(ya + 1, Math.floor((y + 1) * ch / h));
        for (let c = 0; c < 3; c++) {
          let s = 0, n = 0;
          for (let yy = ya; yy < Math.min(ch, yb); yy++) for (let xx = xa; xx < Math.min(cw, xb); xx++) { s += G[(yy * cw + xx) * 3 + c]; n++; }
          img[i * 3 + c] = n ? s / n : img[i * 3 + c];
        }
      }
    } else if (L === pyr.length - 1) {
      const f = harmonicFill(img, w, h, chn, m, 30);
      img.set(f);
    } else {
      for (const i of tgt) {
        const x = i % w, y = (i / w) | 0;
        const px = Math.min(prevW - 1, x >> 1), py = Math.min(prevH - 1, y >> 1);
        for (let c = 0; c < chn; c++) img[i * chn + c] = prevImg[(py * prevW + px) * chn + c];
      }
    }
    const nx = new Int32Array(w * h), ny = new Int32Array(w * h), nd = new Float32Array(w * h);
    const randSrc = () => srcList[(rand() * srcList.length) | 0];
    // opts.texture: phạt mảnh nguồn có "độ gồ ghề" khác hẳn xung quanh chỗ trống — nếu không, thuật toán hay chọn
    // mảnh phẳng (khớp dễ với vùng đang mờ) → vá ra một mảng mịn lì giữa nền đá vụn/bê tông
    let ES = null, SS = null;
    const lam = opts.texture === true ? 3 : (opts.texture || 0);
    if (lam) {
      const lum = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) lum[i] = 0.299 * img[i * 3] + 0.587 * img[i * 3 + 1] + 0.114 * img[i * 3 + 2];
      SS = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let s = 0, s2 = 0, n = 0;
        for (let dy = -r; dy <= r; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -r; dx <= r; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; const v = lum[yy * w + xx]; s += v; s2 += v * v; n++; } }
        const mu = s / n; SS[y * w + x] = Math.sqrt(Math.max(0, s2 / n - mu * mu));
      }
      ES = harmonicFill(SS, w, h, 1, md, 200);
    }
    const dist0 = (tx, ty, sx, sy, cut) => {
      if (!ES) return dist1(tx, ty, sx, sy, cut);
      const e = ES[ty * w + tx] - SS[sy * w + sx], pen = lam * e * e;
      if (pen >= cut) return Infinity;
      const d = dist1(tx, ty, sx, sy, cut - pen);
      return d + pen;
    };
    const dist1 = (tx, ty, sx, sy, cut) => {
      let d = 0, cnt = 0;
      const cutSum = cut * P * P; // tổng vượt ngưỡng này thì trung bình chắc chắn tệ hơn
      for (let dy = -r; dy <= r; dy++) {
        const yy = ty + dy, ys = sy + dy;
        if (yy < 0 || yy >= h || ys < 0 || ys >= h) continue;
        for (let dx = -r; dx <= r; dx++) {
          const xx = tx + dx, xs = sx + dx;
          if (xx < 0 || xx >= w || xs < 0 || xs >= w) continue;
          const a = (yy * w + xx) * 3, b = (ys * w + xs) * 3;
          const e0 = img[a] - img[b], e1 = img[a + 1] - img[b + 1], e2 = img[a + 2] - img[b + 2];
          d += e0 * e0 + e1 * e1 + e2 * e2; cnt++;
          if (d > cutSum) return Infinity;
        }
      }
      return cnt ? d / cnt : Infinity;
    };
    for (const i of tgt) {
      const x = i % w, y = (i / w) | 0;
      let s = -1;
      if (nnfX && L < pyr.length - 1) {
        const px = Math.min(prevW - 1, x >> 1), py = Math.min(prevH - 1, y >> 1);
        const sx = Math.min(w - 1, nnfX[py * prevW + px] * 2 + (x & 1)), sy = Math.min(h - 1, nnfY[py * prevW + px] * 2 + (y & 1));
        if (srcOK[sy * w + sx]) s = sy * w + sx;
      }
      if (s < 0) s = randSrc();
      nx[i] = s % w; ny[i] = (s / w) | 0;
      nd[i] = dist0(x, y, nx[i], ny[i], Infinity);
    }
    const emIters = L === 0 ? (opts.itersFine || 3) : (opts.iters || 5);
    const maxR = Math.max(w, h);
    for (let em = 0; em < emIters; em++) {
      for (let pass = 0; pass < 2; pass++) {
        const fwd = pass % 2 === 0;
        const order = fwd ? tgt : tgt.slice().reverse();
        const st = fwd ? -1 : 1;
        for (const i of order) {
          const x = i % w, y = (i / w) | 0;
          let bx = nx[i], by = ny[i], bd = nd[i];
          // lan truyền
          for (const q of [i + st, i + st * w]) {
            if (q < 0 || q >= w * h || !m[q]) continue;
            const qx = q % w, qy = (q / w) | 0;
            if (Math.abs(qx - x) + Math.abs(qy - y) !== 1) continue;
            const cx = nx[q] + (x - qx), cy = ny[q] + (y - qy);
            if (cx < 0 || cy < 0 || cx >= w || cy >= h || !srcOK[cy * w + cx]) continue;
            const d = dist0(x, y, cx, cy, bd);
            if (d < bd) { bd = d; bx = cx; by = cy; }
          }
          // tìm ngẫu nhiên
          for (let R = maxR; R >= 1; R = (R / 2) | 0) {
            const cx = Math.round(bx + (rand() * 2 - 1) * R), cy = Math.round(by + (rand() * 2 - 1) * R);
            if (cx < 0 || cy < 0 || cx >= w || cy >= h || !srcOK[cy * w + cx]) { if (R === 1) break; continue; }
            const d = dist0(x, y, cx, cy, bd);
            if (d < bd) { bd = d; bx = cx; by = cy; }
            if (R === 1) break;
          }
          nx[i] = bx; ny[i] = by; nd[i] = bd;
        }
      }
      // bỏ phiếu: mỗi điểm trống = trung bình có trọng số của các mảnh phủ lên nó
      let sig = 0, cs = 0;
      for (const i of tgt) if (isFinite(nd[i])) { sig += nd[i]; cs++; }
      sig = cs ? sig / cs + 1 : 1;
      const acc = new Float32Array(w * h * 3), wsum = new Float32Array(w * h);
      for (const q of tgt) {
        if (!isFinite(nd[q])) continue;
        const qx = q % w, qy = (q / w) | 0;
        const wt = Math.exp(-nd[q] / (2 * sig));
        for (let dy = -r; dy <= r; dy++) {
          const ty = qy + dy, sy = ny[q] + dy;
          if (ty < 0 || ty >= h || sy < 0 || sy >= h) continue;
          for (let dx = -r; dx <= r; dx++) {
            const tx = qx + dx, sx = nx[q] + dx;
            if (tx < 0 || tx >= w || sx < 0 || sx >= w) continue;
            const t = ty * w + tx;
            if (!m[t]) continue;
            const s = (sy * w + sx) * 3;
            acc[t * 3] += img[s] * wt; acc[t * 3 + 1] += img[s + 1] * wt; acc[t * 3 + 2] += img[s + 2] * wt;
            wsum[t] += wt;
          }
        }
      }
      for (const i of tgt) if (wsum[i] > 0) {
        img[i * 3] = acc[i * 3] / wsum[i]; img[i * 3 + 1] = acc[i * 3 + 1] / wsum[i]; img[i * 3 + 2] = acc[i * 3 + 2] / wsum[i];
      }
      // lại tính khoảng cách với ảnh mới
      for (const i of tgt) nd[i] = dist0(i % w, (i / w) | 0, nx[i], ny[i], Infinity);
    }
    // tầng mịn nhất: bỏ phiếu trung bình làm nhòe texture (nền bê tông, vải…) → lấy thẳng điểm giữa của mảnh khớp nhất,
    // rồi trộn nhẹ với kết quả bỏ phiếu để không lộ đường nối
    if (L === 0 && opts.sharp) {
      const k = opts.sharp === true ? 0.75 : opts.sharp;
      for (const i of tgt) {
        if (!isFinite(nd[i])) continue;
        const s = (ny[i] * w + nx[i]) * 3;
        for (let c = 0; c < 3; c++) img[i * 3 + c] = img[i * 3 + c] * (1 - k) + img[s + c] * k;
      }
    }
    nnfX = nx; nnfY = ny; prevW = w; prevH = h; prevImg = img;
  }
  // ghi kết quả (có làm mềm mép 1px)
  const img = pyr[0].img;
  if (harm) {
    // kết quả = mảnh chép + (làm mờ(nội suy viền) − làm mờ(mảnh chép)): giữ texture, sửa độ sáng tổng thể
    const rb = Math.max(4, Math.round((opts.smoothR || 1.2) * P));
    const blur = (X) => {
      const o = new Float32Array(cw * ch * 3), S = new Float64Array((cw + 1) * (ch + 1));
      for (let c = 0; c < 3; c++) {
        S.fill(0);
        for (let y = 0; y < ch; y++) { let row = 0; for (let x = 0; x < cw; x++) { row += X[(y * cw + x) * 3 + c]; S[(y + 1) * (cw + 1) + x + 1] = S[y * (cw + 1) + x + 1] + row; } }
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
          if (!m0[y * cw + x]) continue;
          const xa = Math.max(0, x - rb), xb = Math.min(cw, x + rb + 1), ya = Math.max(0, y - rb), yb = Math.min(ch, y + rb + 1);
          o[(y * cw + x) * 3 + c] = (S[yb * (cw + 1) + xb] - S[ya * (cw + 1) + xb] - S[yb * (cw + 1) + xa] + S[ya * (cw + 1) + xa]) / ((xb - xa) * (yb - ya));
        }
      }
      return o;
    };
    const bH = blur(harm), bI = blur(img);
    for (let i = 0; i < cw * ch; i++) if (m0[i]) for (let c = 0; c < 3; c++) img[i * 3 + c] += bH[i * 3 + c] - bI[i * 3 + c];
  }
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const di = y * cw + x;
    if (!m0[di]) continue;
    const si = (cy0 + y) * W + cx0 + x;
    for (let c = 0; c < 3; c++) rgba[si * 4 + c] = Math.max(0, Math.min(255, Math.round(img[di * 3 + c])));
  }
}

// ---------- Gỡ watermark bán trong suốt bằng đảo trộn alpha ----------
function sampleModel(model, inst, W, H) {
  const { fw, fh } = model;
  const s = inst.s, sy = inst.sy || inst.s;
  const bx0 = Math.max(0, Math.floor(inst.x)), by0 = Math.max(0, Math.floor(inst.y));
  const bx1 = Math.min(W, Math.ceil(inst.x + fw * s)), by1 = Math.min(H, Math.ceil(inst.y + fh * sy));
  const bw = bx1 - bx0, bh = by1 - by0;
  if (bw <= 0 || bh <= 0) return null;
  const A = new Float32Array(bw * bh), C = new Float32Array(bw * bh * 3);
  const al = model.alphaF, co = model.colorF;
  for (let y = 0; y < bh; y++) {
    const v = (by0 + y + 0.5 - inst.y) / sy - 0.5;
    const v0 = Math.floor(v), tv = v - v0;
    for (let x = 0; x < bw; x++) {
      const u = (bx0 + x + 0.5 - inst.x) / s - 0.5;
      const u0 = Math.floor(u), tu = u - u0;
      let a = 0; const c = [0, 0, 0]; let wsum = 0;
      for (let k = 0; k < 4; k++) {
        const xx = u0 + (k & 1), yy = v0 + (k >> 1);
        const wt = ((k & 1) ? tu : 1 - tu) * ((k >> 1) ? tv : 1 - tv);
        if (xx < 0 || yy < 0 || xx >= fw || yy >= fh) continue;
        const j = yy * fw + xx;
        a += al[j] * wt; c[0] += co[j * 3] * wt; c[1] += co[j * 3 + 1] * wt; c[2] += co[j * 3 + 2] * wt; wsum += wt;
      }
      const o = y * bw + x;
      A[o] = a;
      if (wsum > 0) { C[o * 3] = c[0] / wsum; C[o * 3 + 1] = c[1] / wsum; C[o * 3 + 2] = c[2] / wsum; }
    }
  }
  return { bx0, by0, bw, bh, A, C };
}

function highpass(X, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, k = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      s += X[yy * w + xx]; k++;
    }
    out[y * w + x] = X[y * w + x] - s / k;
  }
  return out;
}

function corr(a, b, sel) {
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  for (const i of sel) { const x = a[i], y = b[i]; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; n++; }
  if (n < 5) return 0;
  const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
  return va > 1e-9 && vb > 1e-9 ? (sab - sa * sb / n) / Math.sqrt(va * vb) : 0;
}

// Đo "vệt còn sót" sau khi gỡ ngược 1 logo bán trong suốt: so phần lõi logo với vòng nền ngay xung quanh.
//  • lệch sáng/tối (mảng loang) • độ nhiễu/hạt khác hẳn nền (gỡ ở chỗ logo gần đục → nhiễu bị khuếch đại) • còn bóng hình logo
// bad ≥ 1 → nên để AI vẽ lại
function residualScore(rgba, W, H, sm, shape, gain) {
  const { bx0, by0, bw, bh, A } = sm;
  let amax = 0; for (let i = 0; i < A.length; i++) if (A[i] > amax) amax = A[i];
  if (amax <= 0) return null;
  const pad = Math.max(4, Math.round(Math.min(bw, bh) * 0.25));
  const x0 = Math.max(1, bx0 - pad), y0 = Math.max(1, by0 - pad), x1 = Math.min(W - 1, bx0 + bw + pad), y1 = Math.min(H - 1, by0 + bh + pad);
  const lum = (x, y) => { const k = (y * W + x) * 4; return 0.299 * rgba[k] + 0.587 * rgba[k + 1] + 0.114 * rgba[k + 2]; };
  let nI = 0, sI = 0, ssI = 0, hI = 0, nR = 0, sR = 0, ssR = 0, hR = 0, nE = 0, hE = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const ax = x - bx0, ay = y - by0;
    const a = ax >= 0 && ay >= 0 && ax < bw && ay < bh ? A[ay * bw + ax] : 0;
    const v = lum(x, y);
    const hp = Math.abs(4 * v - lum(x - 1, y) - lum(x + 1, y) - lum(x, y - 1) - lum(x, y + 1));
    if (a > 0.6 * amax) { nI++; sI += v; ssI += v * v; hI += hp; }
    else if (a < 0.01) { nR++; sR += v; ssR += v * v; hR += hp; }
    else { nE++; hE += hp; } // viền logo: gỡ lệch nhẹ → để lại đường viền sáng/tối
  }
  if (nI < 20 || nR < 20) return null;
  const mI = sI / nI, mR = sR / nR, sdR = Math.sqrt(Math.max(0, ssR / nR - mR * mR));
  const dMean = Math.abs(mI - mR) / (sdR + 6);          // mảng sáng/tối lệch nền
  const noise = (hI / nI + 2) / (hR / nR + 2);           // >1: nhiễu hơn nền, <1: mịn lì hơn nền
  const nz = noise > 1 ? noise - 1 : 1 / noise - 1;
  // logo đóng gần đục (độ đậm thật ≥ 45%) → gỡ ngược phải khuếch đại nhiễu/nén ảnh gấp 2–3 lần → để AI vẽ lại
  const aEff = amax * (gain || 1);
  const edge = nE > 10 ? (hE / nE + 2) / (hR / nR + 2) : 1;   // >1: viền logo còn nét hơn nền
  const bad = Math.max(dMean / 1.2, nz / 0.6, Math.abs(shape) / 0.15, aEff / 0.45, (edge - 1) / 0.35);
  return { bad: +bad.toFixed(2), edge: +edge.toFixed(2), dMean: +dMean.toFixed(2), noise: +noise.toFixed(2), shape: +shape.toFixed(2), aEff: +aEff.toFixed(2) };
}

// Trả về mặt nạ cần vẽ lại (Uint8 W*H) cho phần logo đặc/viền khó.
export function removeInstance(rgba, W, H, model, inst, opts = {}) {
  const aMax = opts.aMax ?? 0.9;
  // khung lớn hơn 1px để thử dịch lệch dưới 1 pixel
  const base = sampleModel(model, { ...inst, x: inst.x - 1, y: inst.y - 1, s: inst.s * (1 + 2 / (model.fw * inst.s)), sy: (inst.sy || inst.s) * (1 + 2 / (model.fh * (inst.sy || inst.s))) }, W, H);
  if (!base) return null;
  const { bx0, by0, bw, bh } = base;
  const J = new Float32Array(bw * bh * 3), JL = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const si = ((by0 + y) * W + bx0 + x) * 4, o = (y * bw + x) * 3;
    J[o] = rgba[si]; J[o + 1] = rgba[si + 1]; J[o + 2] = rgba[si + 2];
    JL[y * bw + x] = 0.299 * J[o] + 0.587 * J[o + 1] + 0.114 * J[o + 2];
  }
  // lấy alpha/màu của model đặt đúng vào khung (bw×bh) với độ lệch dx, dy, tỉ lệ k
  const place = (dx, dy, k) => {
    const s = inst.s * k, sy = (inst.sy || inst.s) * k;
    const sm = sampleModel(model, { x: inst.x + dx, y: inst.y + dy, s, sy }, W, H);
    const A = new Float32Array(bw * bh), C = new Float32Array(bw * bh * 3);
    if (!sm) return { A, C };
    for (let y = 0; y < sm.bh; y++) for (let x = 0; x < sm.bw; x++) {
      const X = sm.bx0 - bx0 + x, Y = sm.by0 - by0 + y;
      if (X < 0 || Y < 0 || X >= bw || Y >= bh) continue;
      const o = Y * bw + X, i = y * sm.bw + x;
      A[o] = sm.A[i]; C[o * 3] = sm.C[i * 3]; C[o * 3 + 1] = sm.C[i * 3 + 1]; C[o * 3 + 2] = sm.C[i * 3 + 2];
    }
    return { A, C };
  };
  let P = place(0, 0, 1);
  // điểm đánh giá: vùng logo + viền 1px (lấy mẫu thưa nếu quá lớn)
  let selM = new Uint8Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) if (P.A[i] > 0.01) selM[i] = 1;
  selM = dilate(selM, bw, bh, 2);
  let sel = [];
  for (let y = 1; y < bh - 1; y++) for (let x = 1; x < bw - 1; x++) if (selM[y * bw + x]) sel.push(y * bw + x);
  if (sel.length > 30000) { const st = sel.length / 30000; sel = Array.from({ length: 30000 }, (_, i) => sel[Math.floor(i * st)]); }
  const R = new Float32Array(bw * bh);
  // năng lượng chi tiết thừa (|thông cao|²) sau khi gỡ — càng nhỏ càng sạch
  const energy = (Pp, g) => {
    const A = Pp.A, C = Pp.C;
    for (let i = 0; i < bw * bh; i++) {
      const a = Math.min(A[i] * g, aMax);
      if (a <= 0.003) { R[i] = JL[i]; continue; }
      const cl = 0.299 * C[i * 3] + 0.587 * C[i * 3 + 1] + 0.114 * C[i * 3 + 2];
      R[i] = (JL[i] - a * cl) / (1 - a);
    }
    let e = 0;
    for (const i of sel) {
      const v = 8 * R[i] - (R[i - 1] + R[i + 1] + R[i - bw] + R[i + bw] + R[i - bw - 1] + R[i - bw + 1] + R[i + bw - 1] + R[i + bw + 1]);
      e += Math.abs(v);
    }
    return e;
  };
  // cường độ: chọn sao cho phần còn lại KHÔNG tương quan với hình logo (không sót, không trừ lố)
  const all = [];
  for (let i = 0; i < bw * bh; i++) all.push(i);
  const residCorr = (Pp, g) => {
    energy(Pp, g); // tính R
    const hpA = highpass(Pp.A, bw, bh), hpR = highpass(R, bw, bh);
    return Math.abs(corr(hpR, hpA, all));
  };
  const bestGain = (Pp, lo, hi, step, g0) => {
    let bg = g0, bc = Infinity;
    for (let g = lo; g <= hi + 1e-9; g += step) { const c = residCorr(Pp, g); if (c < bc) { bc = c; bg = g; } }
    return bg;
  };
  let gain = opts.gain || 1;
  if (opts.autoGain !== false && sel.length > 20) {
    const fixed = opts.gainMode !== 'auto'; // mặc định: giữ độ đậm đã học
    let bestG = fixed ? 1 : bestGain(P, opts.gainLo ?? 0.6, 1.45, 0.05, 1);
    // dịch lệch dưới 1 pixel (chọn theo năng lượng vệt sót ở cùng cường độ)
    let bestE = energy(P, bestG), bdx = 0, bdy = 0;
    for (const dy of [-0.5, -0.25, 0, 0.25, 0.5]) for (const dx of [-0.5, -0.25, 0, 0.25, 0.5]) {
      if (!dx && !dy) continue;
      const Q = place(dx, dy, 1), e = energy(Q, bestG);
      if (e < bestE) { bestE = e; bdx = dx; bdy = dy; P = Q; }
    }
    for (const k of [0.994, 1.006]) {
      const Q = place(bdx, bdy, k), e = energy(Q, bestG);
      if (e < bestE) { bestE = e; P = Q; }
    }
    if (!fixed) bestG = bestGain(P, bestG - 0.06, bestG + 0.06, 0.01, bestG);
    gain = bestG * (opts.gain || 1);
  }
  // Đo ĐỘ ĐẬM thật của logo trong ảnh này (cùng 1 logo có thể lúc mờ 30%, lúc gần đặc 85%)
  // so màu ảnh với nền ước lượng từ xung quanh: (J − nền) / ((màu logo − nền)·α)
  let aMaxEff = aMax, strength = 1, kRaw = null;
  if (opts.strength !== false && sel.length > 20) {
    let am = 0; const m1 = new Uint8Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) { if (P.A[i] > 0.01) m1[i] = 1; if (P.A[i] > am) am = P.A[i]; }
    if (am > 0.02) {
      const I = harmonicFill(J, bw, bh, 3, dilate(m1, bw, bh, 2), 250);
      const vals = [];
      for (let i = 0; i < bw * bh; i++) {
        if (P.A[i] < am * 0.6) continue;
        for (let c = 0; c < 3; c++) {
          const den = (P.C[i * 3 + c] - I[i * 3 + c]) * P.A[i] * gain;
          if (Math.abs(den) > 8) vals.push((J[i * 3 + c] - I[i * 3 + c]) / den);
        }
      }
      if (vals.length > 40) {
        const f = Float32Array.from(vals).sort();
        const k = f[f.length >> 1]; kRaw = k;
        if (k > 1.15 || k < 0.85) {
          // nền nhiều hoa văn làm số đo lệch → chỉ đổi độ đậm khi phần còn lại thật sự sạch hơn
          const kk = Math.max(0.4, Math.min(k, 0.98 / (am * gain)));
          const hpA = boxHighpass(P.A, bw, bh, Math.max(2, Math.round(Math.min(bw, bh) / 6)));
          const sres = (g) => { energy(P, g); return Math.abs(signedCorr(null, R, bw, bh, hpA)); };
          let best = 1, bc = sres(gain);
          for (const c of [Math.sqrt(kk), kk]) { const v = sres(gain * c); if (v < bc * 0.8 && bc - v > 0.04) { bc = v; best = c; } }
          strength = best; gain *= strength;
        }
      }
      // logo gần như đặc: gỡ ngược sẽ khuếch đại nhiễu JPEG → phần đặc chép texture xung quanh vào
      if (am * gain > 0.72) aMaxEff = Math.min(aMax, 0.72);
    }
  }
  const A = P.A, C = P.C;
  const fill = new Uint8Array(W * H);
  let nFill = 0;
  if (model.solid && opts.solid !== false) {
    // logo đặc: vẽ lại cả vùng logo + viền (không gỡ ngược). Huy hiệu kiểu "kính mờ" thường có viền bóng tối mảnh
    // KHÔNG thấy trên nền đen (nơi học mẫu) nhưng lộ rõ trên nền trắng → nới viền ~5% bề rộng logo (≥ 3px)
    let mk = new Uint8Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) if (A[i] * gain > 0.02) mk[i] = 1;
    const pad = Math.max(3, Math.round(model.fw * inst.s * (model.solidPad ?? 0.05)));
    // khung lấy mẫu có thể nhỏ hơn vùng nới → vẽ trực tiếp trên toàn ảnh
    const big = new Uint8Array(W * H);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (mk[y * bw + x]) big[(by0 + y) * W + bx0 + x] = 1;
    const x0 = Math.max(0, bx0 - pad), y0 = Math.max(0, by0 - pad), x1 = Math.min(W, bx0 + bw + pad), y1 = Math.min(H, by0 + bh + pad);
    const cw = x1 - x0, ch = y1 - y0, loc = new Uint8Array(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) loc[y * cw + x] = big[(y0 + y) * W + x0 + x];
    const dl = dilate(loc, cw, ch, pad);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (dl[y * cw + x]) { fill[(y0 + y) * W + x0 + x] = 1; nFill++; }
    // "nhìn xuyên kính mờ": nền phía sau huy hiệu vẫn hiện mờ qua lớp kính → gỡ ngược màu kính để lấy lại
    // MÀU/ĐỘ SÁNG thật của nền (bị nhòe, nên chỉ dùng làm nét lớn; chi tiết texture vẫn chép từ xung quanh)
    let guide = null;
    if (opts.guide !== false) {
      const rgb = new Float32Array(bw * bh * 3);
      let ok = new Uint8Array(bw * bh);
      let n = 0, bad = 0;
      // chỉ dùng phần "thân kính" đều màu: bỏ nét chữ (màu khác hẳn) và mép (độ mờ đổi nhanh)
      const al = [], cl = [];
      for (let i = 0; i < bw * bh; i++) { const a = A[i] * gain; if (a >= 0.1 && a <= 0.85) { al.push(a); cl.push(0.299 * C[i * 3] + 0.587 * C[i * 3 + 1] + 0.114 * C[i * 3 + 2]); } }
      const med = (v) => { const s = v.slice().sort((p, q) => p - q); return s[s.length >> 1] ?? 0; };
      const aMed = med(al), cMed = med(cl);
      for (let i = 0; i < bw * bh; i++) {
        const a = A[i] * gain;
        if (a < 0.1 || a > 0.85 || Math.abs(a - aMed) > 0.08) continue;
        if (Math.abs(0.299 * C[i * 3] + 0.587 * C[i * 3 + 1] + 0.114 * C[i * 3 + 2] - cMed) > 25) continue;
        let clip = 0;
        for (let c = 0; c < 3; c++) {
          const v = (J[i * 3 + c] - a * C[i * 3 + c]) / (1 - a);
          if (v < -25 || v > 280) clip++;
          rgb[i * 3 + c] = Math.max(0, Math.min(255, v));
        }
        n++; if (clip) bad++; else ok[i] = 1;
      }
      // co vào 2px: mép thân kính lẫn với viền/chữ
      const inv = new Uint8Array(bw * bh); for (let i = 0; i < bw * bh; i++) inv[i] = ok[i] ? 0 : 1;
      const er = dilate(inv, bw, bh, 2); for (let i = 0; i < bw * bh; i++) if (er[i]) ok[i] = 0;
      if (n > 30 && bad / n < 0.25) guide = { x0: bx0, y0: by0, w: bw, h: bh, rgb, ok };
    }
    return { fill: nFill ? fill : null, gain, strength, kRaw, solid: true, guide, box: { x: bx0, y: by0, w: bw, h: bh } };
  }
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const i = y * bw + x, a = A[i] * gain;
    if (a <= 0.003) continue;
    const si = ((by0 + y) * W + bx0 + x) * 4;
    if (a >= aMaxEff) { fill[(by0 + y) * W + bx0 + x] = 1; nFill++; continue; }
    for (let c = 0; c < 3; c++) {
      const v = (J[i * 3 + c] - a * C[i * 3 + c]) / (1 - a);
      rgba[si + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
    }
  }
  // làm sạch viền: chỉ vẽ lại những điểm ở mép logo CÒN SÓT vệt (so với độ chi tiết tự nhiên của nền)
  const edge = opts.edge || 0;
  if (edge > 0) {
    const G = gradMag(A, bw, bh);
    const RL = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const si = ((by0 + y) * W + bx0 + x) * 4;
      RL[y * bw + x] = 0.299 * rgba[si] + 0.587 * rgba[si + 1] + 0.114 * rgba[si + 2];
    }
    const hpR = highpass(RL, bw, bh), hpJ = highpass(JL, bw, bh);
    const bgv = [];
    for (let i = 0; i < bw * bh; i++) if (A[i] < 0.005) bgv.push(Math.abs(hpJ[i]));
    bgv.sort((p, q) => p - q);
    const nat = bgv.length ? bgv[Math.floor(bgv.length * 0.9)] : 4; // mức chi tiết tự nhiên của nền
    const fac = edge === 1 ? 1.6 : edge === 2 ? 1.0 : 0;
    const thr = Math.max(3, nat * fac);
    let em = new Uint8Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) {
      if (A[i] < 0.01 || G[i] * gain < 0.04) continue;
      if (edge >= 3 || Math.abs(hpR[i]) > thr) em[i] = 1;
    }
    // nới rộng dải chỉ khi logo được phóng to (nét dày) — logo nhỏ giữ dải mảnh để không mất chi tiết
    em = dilate(em, bw, bh, edge >= 2 && inst.s >= 0.9 ? 1 : 0);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (em[y * bw + x]) { fill[(by0 + y) * W + bx0 + x] = 1; nFill++; }
  }
  // vùng đã học từ các lần người dùng tô sửa → tự vẽ lại luôn
  let fixN = 0;
  if (model.fixOn && opts.useFix !== false) {
    const s = inst.s, sy = inst.sy || inst.s, fw = model.fw, fh = model.fh, fo = model.fixOn;
    for (let y = 0; y < bh; y++) {
      const v = (by0 + y + 0.5 - inst.y) / sy - 0.5;
      for (let x = 0; x < bw; x++) {
        const u = (bx0 + x + 0.5 - inst.x) / s - 0.5;
        let on = 0;
        for (const uu of [Math.floor(u), Math.ceil(u)]) for (const vv of [Math.floor(v), Math.ceil(v)]) {
          if (uu >= 0 && vv >= 0 && uu < fw && vv < fh && fo[vv * fw + uu]) on = 1;
        }
        if (on) { fill[(by0 + y) * W + bx0 + x] = 1; nFill++; fixN++; }
      }
    }
  }
  return { fill: nFill ? fill : null, fixN, gain, strength, kRaw, box: { x: bx0, y: by0, w: bw, h: bh } };
}

// Mẫu nhận diện "bó sát" logo (bỏ lề) — để logo sát mép ảnh vẫn khớp được
export function tightTemplate(alphaF, fw, fh, pad = 3) {
  let x0 = fw, y0 = fh, x1 = -1, y1 = -1;
  for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) if (alphaF[y * fw + x] > 0.02) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = fw - 1; y1 = fh - 1; }
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(fw - 1, x1 + pad); y1 = Math.min(fh - 1, y1 + pad);
  const w = x1 - x0 + 1, h = y1 - y0 + 1, t = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) t[y * w + x] = alphaF[(y0 + y) * fw + x0 + x] * 255;
  return { t, ox: x0, oy: y0, w, h };
}

// Tìm logo theo model, trả về vị trí KHUNG model (đã quy đổi từ mẫu bó sát)
export function detectModel(L, W, H, m, opts) {
  const d = m.det;
  const peaks = detect(L, W, H, d.t, d.w, d.h, opts);
  return peaks.map((p) => ({ ...p, x: p.x - d.ox * p.s, y: p.y - d.oy * (p.sy || p.s) }));
}

// Giải mã model từ JSON (base64) sang mảng số
export function prepareModel(m) {
  const dec = (b64) => {
    if (typeof atob === 'function') { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  };
  const a = dec(m.alpha), c = dec(m.color);
  const alphaF = new Float32Array(a.length), colorF = new Float32Array(c.length);
  for (let i = 0; i < a.length; i++) alphaF[i] = a[i] / 255;
  for (let i = 0; i < c.length; i++) colorF[i] = c[i];
  const tmpl = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) tmpl[i] = alphaF[i] * 255;
  const out = { ...m, alphaF, colorF, tmpl, det: tightTemplate(alphaF, m.fw, m.fh) };
  // logo đặc (độ đục TB ≥ 50%, vd. huy hiệu nền xám có chữ) → gỡ ngược không chính xác, vẽ lại toàn bộ bằng texture xung quanh
  if (m.solid == null) {
    let s = 0, n = 0; for (const a of alphaF) if (a > 0.05) { s += a; n++; }
    out.solid = n > 0 && s / n >= 0.5;
  }
  if (m.pngAlpha) { const p = dec(m.pngAlpha); out.pngAlphaF = Float32Array.from(p, (v) => v / 255); }
  // vùng người dùng hay phải tô sửa → tự vẽ lại ở lần sau
  if (m.fix && m.fix.sessions > 0) {
    const h = dec(m.fix.hits), need = Math.max(1, Math.ceil(m.fix.sessions * 0.34));
    out.fixOn = Uint8Array.from(h, (v) => (v >= need ? 1 : 0));
  }
  // vùng quanh logo người dùng từng tô (vết sót ngoài hình logo) — 1 lần tô là nhớ; lúc xoá AI chỉ vẽ lại chỗ còn vết sáng thật
  // Mỗi KIỂU vết được nhớ riêng (✦ mờ lệch phải, mũi ✦ lòi lên trên…) — gộp chung thì hình vết bị nhoè, so không ra
  if (m.halo && m.halo.sessions > 0 && (m.halo.pats?.length || m.halo.pat)) {
    out.haloM = m.halo.m;
    out.haloPats = [...(m.halo.pats || []), ...(m.halo.pat ? [m.halo.pat] : [])].map(dec); // độ phủ của vết (0–255) theo vị trí quanh logo
  }
  // điểm viền + pháp tuyến của hình logo (logo bán trong suốt) — để chấm "trong viền sáng hơn ngoài viền"
  if (!out.solid) {
    let mx = 0; for (const v of alphaF) mx = Math.max(mx, v);
    const A = Float32Array.from(alphaF, (v) => v / (mx || 1)), fw = m.fw, fh = m.fh, E = [];
    for (let y = 1; y < fh - 1; y++) for (let x = 1; x < fw - 1; x++) {
      const gx = (A[y * fw + x + 1] - A[y * fw + x - 1]) / 2, gy = (A[(y + 1) * fw + x] - A[(y - 1) * fw + x]) / 2, g = Math.hypot(gx, gy);
      const a = A[y * fw + x];
      if (g > 0.15 && a > 0.25 && a < 0.75) E.push(x + 0.5, y + 0.5, gx / g, gy / g);
    }
    out.edgePts = Float32Array.from(E);
    const cl = 0.299 * (m.baseColor?.[0] ?? 255) + 0.587 * (m.baseColor?.[1] ?? 255) + 0.114 * (m.baseColor?.[2] ?? 255);
    out.edgeSign = cl >= 128 ? 1 : -1;
  }
  return out;
}

// ---- Chấm "viền logo": ngay TRONG viền sáng hơn ngay NGOÀI viền (logo trắng mờ) ----
// Bền với nền có sọc / vân gỗ / bóng đổ: vân nền làm chênh lệch lúc dương lúc âm (~50%), còn logo thật thì gần như
// toàn bộ điểm viền đều dương (~95%), dù logo rất nhạt. f = tỉ lệ điểm dương, t = độ chênh TB / độ lệch chuẩn.
export function edgeContrast(L, W, H, m, p) {
  const E = m.edgePts;
  if (!E || !E.length) return { f: 0, t: 0, n: 0 };
  const s = p.s, sy = p.sy || p.s, dd = Math.max(1.5, 1.6 * s), sg = m.edgeSign || 1;
  let n = 0, pos = 0, sum = 0, ss = 0;
  for (let k = 0; k < E.length; k += 4) {
    const X = p.x + E[k] * s, Y = p.y + E[k + 1] * sy;
    const xi = Math.round(X + E[k + 2] * dd), yi = Math.round(Y + E[k + 3] * dd), xo = Math.round(X - E[k + 2] * dd), yo = Math.round(Y - E[k + 3] * dd);
    if (xi < 0 || yi < 0 || xo < 0 || yo < 0 || xi >= W || xo >= W || yi >= H || yo >= H) continue;
    const a = L[yi * W + xi], b = L[yo * W + xo];
    if (a > 250 && b > 250) continue; // nền trắng cháy: không đo được
    const df = sg * (a - b);
    n++; if (df > 0.5) pos++; sum += df; ss += df * df;
  }
  if (n < 20) return { f: 0, t: 0, n };
  const mu = sum / n, sd = Math.sqrt(Math.max(1e-6, ss / n - mu * mu));
  return { f: pos / n, t: mu / sd, n };
}
// Tìm logo mờ bằng điểm viền (khi so hình thường bị vân nền lấn át): quét thô rồi nhích tinh
export function edgeSearch(L, W, H, m, roi, scales, opts = {}) {
  const fMin = opts.fMin ?? 0.88, tMin = opts.tMin ?? 1.0;
  const b = m.boxIn || { x: 0, y: 0, w: m.fw, h: m.fh };
  let best = null;
  for (const s of scales) {
    const st = Math.max(2, Math.round(2.5 * s));
    // khung logo được phép lòi ra ngoài ảnh một chút (logo sát mép)
    const xa = Math.floor(roi.x0 - b.x * s - b.w * s * 0.3), xb = Math.ceil(roi.x1 - (b.x + b.w * 0.7) * s);
    const ya = Math.floor(roi.y0 - b.y * s - b.h * s * 0.3), yb = Math.ceil(roi.y1 - (b.y + b.h * 0.7) * s);
    for (let y = ya; y <= yb; y += st) for (let x = xa; x <= xb; x += st) {
      const r = edgeContrast(L, W, H, m, { x, y, s });
      if (r.f >= fMin - 0.08 && (!best || r.t > best.t)) best = { x, y, s, ...r };
    }
  }
  if (!best) return null;
  // nhích tinh ±2 bước, ±4% cỡ
  for (let it = 0; it < 2; it++) {
    const c = best, st = Math.max(1, Math.round(1.2 * c.s));
    for (const k of [0.96, 1, 1.04]) for (let dy = -2 * st; dy <= 2 * st; dy += st) for (let dx = -2 * st; dx <= 2 * st; dx += st) {
      const p = { x: c.x + dx, y: c.y + dy, s: c.s * k };
      const r = edgeContrast(L, W, H, m, p);
      if (r.t > best.t) best = { ...p, ...r };
    }
  }
  return best.f >= fMin && best.t >= tMin ? { x: best.x, y: best.y, s: best.s, sy: best.s, ec: { f: best.f, t: best.t } } : null;
}

export function roiPx(roi, W, H) {
  const r = roi || { x0: 0.5, y0: 0.5, x1: 1, y1: 1 };
  return { x0: r.x0 * W, y0: r.y0 * H, x1: r.x1 * W, y1: r.y1 * H };
}

// ---- Vị trí cố định theo kích thước ảnh ----
// Watermark đóng bằng máy (vd. app AI, phần mềm xuất ảnh) luôn nằm đúng 1 chỗ với cùng kích thước ảnh.
// Học được chỗ đó 1 lần → lần sau xoá chính xác kể cả khi watermark gần như chìm vào nền.
export const anchorKey = (W, H) => `${W}x${H}`;
export function anchorScore(L, W, H, m, p) {
  const d = m.det;
  return refine(L, W, H, d.t, d.w, d.h, p.x + d.ox * p.s, p.y + d.oy * (p.sy || p.s), p.s, 0, { refineScales: [0], refinePoints: 2500 })?.score ?? 0;
}
// Tương quan CÓ DẤU giữa ảnh và hình logo tại vị trí inst: >0 còn logo sáng hơn nền, ≈0 sạch,
// <0 = đã trừ lố (tức là chỗ đó vốn không có logo).
export function signedMatch(rgba, W, H, m, inst) {
  const s = inst.s, sy = inst.sy || inst.s;
  const bw = Math.round(m.fw * s), bh = Math.round(m.fh * sy), x0 = Math.round(inst.x), y0 = Math.round(inst.y);
  if (bw < 6 || bh < 6 || x0 < 0 || y0 < 0 || x0 + bw > W || y0 + bh > H) return 0;
  const A = resample(m.alphaF, m.fw, m.fh, bw, bh);
  const P = new Float32Array(bw * bh);
  // logo tối hơn nền (vd. chữ đen) → đổi dấu để ">0 = còn logo"
  const cl = 0.299 * (m.baseColor?.[0] ?? 255) + 0.587 * (m.baseColor?.[1] ?? 255) + 0.114 * (m.baseColor?.[2] ?? 255);
  const sign = cl >= 128 ? 1 : -1;
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const k = ((y0 + y) * W + x0 + x) * 4;
    P[y * bw + x] = sign * (0.299 * rgba[k] + 0.587 * rgba[k + 1] + 0.114 * rgba[k + 2]);
  }
  return signedCorr(A, P, bw, bh);
}
// thông cao bằng trừ trung bình hộp (bán kính ~1/6 logo) — giữ được cả phần ruột logo, không chỉ mép
function boxHighpass(X, bw, bh, r) {
  const S = new Float64Array((bw + 1) * (bh + 1));
  for (let y = 0; y < bh; y++) { let row = 0; for (let x = 0; x < bw; x++) { row += X[y * bw + x]; S[(y + 1) * (bw + 1) + x + 1] = S[y * (bw + 1) + x + 1] + row; } }
  const o = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    const xa = Math.max(0, x - r), xb = Math.min(bw, x + r + 1), ya = Math.max(0, y - r), yb = Math.min(bh, y + r + 1);
    const sum = S[yb * (bw + 1) + xb] - S[ya * (bw + 1) + xb] - S[yb * (bw + 1) + xa] + S[ya * (bw + 1) + xa];
    o[y * bw + x] = X[y * bw + x] - sum / ((xb - xa) * (yb - ya));
  }
  return o;
}
function signedCorr(A, P, bw, bh, hpA) {
  const r = Math.max(2, Math.round(Math.min(bw, bh) / 6));
  const a = hpA || boxHighpass(A, bw, bh, r), p = boxHighpass(P, bw, bh, r);
  let sa = 0, sp = 0, sap = 0;
  for (let i = 0; i < a.length; i++) { sap += a[i] * p[i]; sa += a[i] * a[i]; sp += p[i] * p[i]; }
  return sap / Math.sqrt(sa * sp + 1e-9);
}

// ---- Quy luật vị trí: suy ra chỗ đặt logo cho CỠ ẢNH CHƯA GẶP từ các cỡ ảnh đã nhớ ----
// App đóng dấu thường theo 1 trong 2 kiểu:
//  'px'  : logo cùng cỡ pixel, cách góc dưới-phải cùng số pixel (vd. huy hiệu "AI")
//  'rel' : logo co giãn theo bề ngang ảnh, khoảng cách tới góc cũng co giãn theo
// Có ≥ 2 cỡ ảnh đã nhớ và quy luật khớp đủ sát → dùng được cho mọi cỡ ảnh khác.
//  Có app đổi kiểu theo cỡ ảnh (vd. ảnh nhỏ: logo cỡ cố định; ảnh lớn: logo co giãn) → chia 2 nhóm theo bề ngang.
function fitRule(list, fw) {
  const med = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[s.length >> 1]; };
  let best = null;
  for (const kind of ['px', 'rel']) {
    const k = (a) => (kind === 'px' ? 1 : a.w);
    const sK = med(list.map((a) => a.s / k(a)));
    const rx = med(list.map((a) => (a.w - a.x) / a.s)), ry = med(list.map((a) => (a.h - a.y) / a.s));
    let err = 0, serr = 0;
    for (const a of list) {
      const s = sK * k(a), x = a.w - rx * s, y = a.h - ry * s;
      err = Math.max(err, Math.hypot(x - a.x, y - a.y) / (fw * a.s)); serr = Math.max(serr, Math.abs(s / a.s - 1));
    }
    // 1 cỡ ảnh duy nhất trong nhóm: kiểu 'px' (an toàn hơn khi đoán)
    const f = { kind, sK, rx, ry, err, serr, n: list.length };
    if (!best || err + serr < best.err + best.serr - 1e-9) best = f;
  }
  return best.err < 0.12 && best.serr < 0.06 ? best : null;
}
export function anchorRule(m) {
  const list = Object.entries(m.anchors || {}).map(([k, a]) => { const [w, h] = k.split('x').map(Number); return { w, h, ...a }; })
    .filter((a) => a.w > 0 && a.h > 0 && a.s > 0).sort((a, b) => a.w - b.w);
  if (list.length < 2) return null;
  const one = fitRule(list, m.fw);
  if (one) return { groups: [one] };
  // app có 2 "kiểu đóng dấu" (vd. ✦ nhỏ cỡ cố định / ✦ co giãn theo ảnh) → chia các cỡ ảnh đã nhớ thành 2 nhóm,
  // mỗi nhóm khớp 1 quy luật. Ảnh cỡ mới: thử cả 2, chọn chỗ thật sự có logo.
  const L = list.slice(0, 12), n = L.length;
  let best = null;
  for (let mask = 1; mask < (1 << n) - 1; mask++) {
    if (mask & 1) continue; // bỏ đối xứng
    const A = L.filter((_, i) => mask & (1 << i)), B = L.filter((_, i) => !(mask & (1 << i)));
    if (A.length < 2 || B.length < 2) continue;
    const a = fitRule(A, m.fw), b = fitRule(B, m.fw);
    if (!a || !b) continue;
    const cost = a.err + a.serr + b.err + b.serr;
    if (!best || cost < best.cost) best = { cost, groups: [a, b] };
  }
  if (best) return { groups: best.groups };
  // 1 vị trí "lạc loài" (vd. lần khoanh tay nhầm chỗ) không được làm hỏng quy luật của các cỡ ảnh còn lại
  if (n >= 4) {
    for (let i = 0; i < n; i++) {
      const rest = L.filter((_, j) => j !== i);
      const f = fitRule(rest, m.fw);
      if (f) return { groups: [f], outlier: `${L[i].w}x${L[i].h}` };
    }
  }
  return null;
}
export function rulePeaks(m, W, H) {
  const rr = m._rule === undefined ? (m._rule = anchorRule(m)) : m._rule;
  if (!rr) return [];
  const out = [];
  for (const r of rr.groups) {
    const s = r.sK * (r.kind === 'px' ? 1 : W);
    const x = W - r.rx * s, y = H - r.ry * s;
    if (x < -m.fw * s * 0.2 || y < -m.fh * s * 0.2 || x > W || y > H) continue;
    out.push({ x, y, s, sy: s, rule: r.kind });
  }
  return out;
}

export function anchorPeak(L, W, H, m) {
  let an = m.anchors?.[anchorKey(W, H)];
  // vị trí đã nhớ lệch hẳn quy luật chung (học nhầm) → dùng quy luật thay cho vị trí đó
  if (an) { const rr = m._rule === undefined ? (m._rule = anchorRule(m)) : m._rule; if (rr?.outlier === anchorKey(W, H)) an = null; }
  if (!an) {
    // cỡ ảnh mới: thử vị trí suy ra từ quy luật, nhích tối đa 4px tìm chỗ khớp nhất
    const d = m.det;
    let best = null;
    for (const rp of rulePeaks(m, W, H)) {
      const r = refine(L, W, H, d.t, d.w, d.h, rp.x + d.ox * rp.s, rp.y + d.oy * rp.s, rp.s, 4, { refineScales: [-0.02, 0, 0.02], refinePoints: 2500 });
      const here = anchorScore(L, W, H, m, rp);
      const p = r && r.score > here + 0.03 ? { x: r.x - d.ox * r.s, y: r.y - d.oy * (r.sy || r.s), s: r.s, sy: r.sy || r.s, score: r.score } : { ...rp, score: here };
      p.anchored = true; p.ruled = rp.rule;
      if (!best || p.score > best.score) best = p;
    }
    return best;
  }
  const d = m.det, sy = an.sy || an.s;
  // nhích tối đa 2px / 1% nếu ảnh đủ rõ; nền mờ thì tin vị trí đã học
  const r = refine(L, W, H, d.t, d.w, d.h, an.x + d.ox * an.s, an.y + d.oy * sy, an.s, 2, { refineScales: [-0.01, 0, 0.01], refinePoints: 2500 });
  const here = anchorScore(L, W, H, m, an);
  const p = r && r.score > Math.max(0.6, here + 0.05)
    ? { x: r.x - d.ox * r.s, y: r.y - d.oy * (r.sy || r.s), s: r.s, sy: r.sy || r.s, score: r.score }
    : { x: an.x, y: an.y, s: an.s, sy, score: here };
  p.anchored = true;
  return p;
}

// tâm logo (theo vùng logo thật trong khung) — 2 kết quả cùng tâm = cùng 1 logo
function logoCenter(m, p) {
  const b = m.boxIn || { x: 0, y: 0, w: m.fw, h: m.fh }, sy = p.sy || p.s;
  return { x: p.x + (b.x + b.w / 2) * p.s, y: p.y + (b.y + b.h / 2) * sy, r: Math.min(b.w * p.s, b.h * sy) };
}
function sameSpot(m, a, b) {
  const ca = logoCenter(m, a), cb = logoCenter(m, b);
  return Math.hypot(ca.x - cb.x, ca.y - cb.y) < Math.min(ca.r, cb.r) * 0.35;
}

// Tìm logo bán trong suốt BỊ LOGO ĐẶC CHE MỘT PHẦN: so khớp chỉ trên phần còn lộ ra (bỏ qua điểm nằm dưới huy hiệu).
// cover: Uint8Array W*H (1 = bị che). Trả về danh sách {x,y,s,sy,score,vis}.
function occludedSearch(L, W, H, m, cover, box, scaleList, minScore) {
  const d = m.det, out = [];
  for (const s of scaleList) {
    const tW = Math.round(d.w * s), tH = Math.round(d.h * s);
    if (tW < 6 || tH < 6) continue;
    const x0 = Math.max(0, Math.floor(box.x0 - tW * 0.9)), y0 = Math.max(0, Math.floor(box.y0 - tH * 0.9));
    const x1 = Math.min(W, Math.ceil(box.x1 + tW * 0.9)), y1 = Math.min(H, Math.ceil(box.y1 + tH * 0.9));
    const lw = x1 - x0, lh = y1 - y0;
    if (lw <= tW || lh <= tH) continue;
    const G = gradMag(cropF32(L, W, x0, y0, lw, lh), lw, lh);
    const T = gradMag(resample(d.t, d.w, d.h, tW, tH), tW, tH);
    const pts = samplePoints(T, tW, tH, 700);
    const raw = new Float32Array(pts.N); let rawTot = 0;
    for (let k = 0; k < pts.N; k++) { raw[k] = T[pts.py[k] * tW + pts.px[k]]; rawTot += raw[k]; }
    const scoreAt = (ox, oy) => {
      let n = 0, sv = 0, svv = 0, st = 0, stt = 0, svt = 0, vis = 0;
      for (let k = 0; k < pts.N; k++) {
        const X = ox + pts.px[k], Y = oy + pts.py[k];
        if (cover[(y0 + Y) * W + x0 + X]) continue;
        const v = G[Y * lw + X], t = raw[k];
        n++; sv += v; svv += v * v; st += t; stt += t * t; svt += v * t; vis += t;
      }
      if (n < 30 || vis < rawTot * 0.3) return { sc: -1, vis: vis / rawTot };
      const cv = svt - sv * st / n, vv = svv - sv * sv / n, tt = stt - st * st / n;
      return { sc: vv > 1e-6 && tt > 1e-6 ? cv / Math.sqrt(vv * tt) : 0, vis: vis / rawTot };
    };
    let best = null;
    for (let oy = 0; oy + tH <= lh; oy += 2) for (let ox = 0; ox + tW <= lw; ox += 2) {
      // chỉ xét chỗ logo thật sự chạm vào vùng bị che (chỗ không bị che thì bước quét thường đã lo)
      const gx0 = x0 + ox, gy0 = y0 + oy;
      if (gx0 + tW < box.x0 || gx0 > box.x1 || gy0 + tH < box.y0 || gy0 > box.y1) continue;
      const r = scoreAt(ox, oy);
      if (r.sc > (best?.sc ?? minScore)) best = { ox, oy, ...r };
    }
    if (!best) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const ox = best.ox + dx, oy = best.oy + dy;
      if (ox < 0 || oy < 0 || ox + tW > lw || oy + tH > lh) continue;
      const r = scoreAt(ox, oy); if (r.sc > best.sc) best = { ox, oy, ...r };
    }
    const ss = tW / d.w, ssy = tH / d.h;
    out.push({ x: x0 + best.ox - d.ox * ss, y: y0 + best.oy - d.oy * ssy, s: ss, sy: ssy, score: best.sc, vis: best.vis });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

// Toàn bộ quy trình cho 1 ảnh
export function processImage(rgba, W, H, models, settings = {}) {
  const L0 = lumFromRGBA(rgba, W, H);
  let L = L0;
  const found = [];
  // LOGO CHỒNG NHAU: tìm logo đặc (huy hiệu) TRƯỚC — nét viền/chữ đậm của nó lấn át hình ✦ mờ nằm đè lên.
  // Sau đó "che" vùng huy hiệu (lấp phẳng) rồi mới tìm ✦ → ✦ chỉ còn so phần lộ ra ngoài, vẫn nhận ra được.
  const order = [...models].sort((a, b) => (b.solid ? 1 : 0) - (a.solid ? 1 : 0));
  let covered = false, coverMask = null;
  const solidBoxes = [];
  const coverSolids = () => {
    covered = true;
    const sol = found.filter((f) => f.model.solid);
    if (!sol.length) return;
    L = new Float32Array(L0);
    coverMask = new Uint8Array(W * H);
    for (const f of sol) {
      const b = f.model.boxIn || { x: 0, y: 0, w: f.model.fw, h: f.model.fh }, sy = f.sy || f.s;
      const pad = Math.max(3, Math.round(f.model.fw * f.s * 0.08));
      const bx0 = Math.max(0, Math.floor(f.x + b.x * f.s) - pad), by0 = Math.max(0, Math.floor(f.y + b.y * sy) - pad);
      const bx1 = Math.min(W, Math.ceil(f.x + (b.x + b.w) * f.s) + pad), by1 = Math.min(H, Math.ceil(f.y + (b.y + b.h) * sy) + pad);
      solidBoxes.push({ x0: bx0, y0: by0, x1: bx1, y1: by1 });
      for (let y = by0; y < by1; y++) coverMask.fill(1, y * W + bx0, y * W + bx1);
      const mg = Math.max(4, Math.round((bx1 - bx0) * 0.3));
      const x0 = Math.max(0, bx0 - mg), y0 = Math.max(0, by0 - mg), x1 = Math.min(W, bx1 + mg), y1 = Math.min(H, by1 + mg);
      const cw = x1 - x0, ch = y1 - y0, crop = new Float32Array(cw * ch), mk = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        crop[y * cw + x] = L[(y0 + y) * W + x0 + x];
        const X = x0 + x, Y = y0 + y; if (X >= bx0 && X < bx1 && Y >= by0 && Y < by1) mk[y * cw + x] = 1;
      }
      const f2 = harmonicFill(crop, cw, ch, 1, mk, 200);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (mk[y * cw + x]) L[(y0 + y) * W + x0 + x] = f2[y * cw + x];
    }
  };
  for (const m of order) {
    if (!m.solid && !covered) coverSolids();
    const s0 = W / m.refW;
    let scales = geomScales(s0 * (m.scaleMin ?? 0.5), s0 * (m.scaleMax ?? 2), 1.1);
    // huy hiệu đặc: cỡ điểm ảnh gần như cố định → không quét cỡ quá nhỏ (vừa nhận nhầm chi tiết ảnh vừa chậm)
    const solidMinS = m.minS ?? 0.7;
    if (m.solid) { scales = scales.filter((s) => s >= solidMinS); if (!scales.length) scales = [solidMinS]; }
    const roi = settings.roiOverride || roiPx(settings.roiFrac || m.roi, W, H);
    const minScore = settings.minScoreOverride ?? m.minScore ?? 0.3;
    // logo thứ 2 trở đi trong cùng ảnh phải khớp rõ ràng (tránh xoá nhầm hoa văn giống logo)
    const extraMin = Math.max(minScore, m.extraScore ?? 0.6);
    let an = !settings.roiOverride && !settings.noAnchor ? anchorPeak(L, W, H, m) : null;
    // vị trí suy ra từ quy luật (chưa từng thấy cỡ ảnh này) → chỉ tin khi ở đó thật sự có hình logo
    // Đã kiểm tra đúng chỗ theo quy luật mà không có → không quét toàn ảnh (dễ xoá nhầm hoa văn);
    // vẫn tìm trong vùng quét như thường (logo có thể lệch chỗ).
    let ruleMiss = false;
    if (an?.ruled && !(an.score >= (m.ruleMin ?? 0.4) && signedMatch(rgba, W, H, m, an) >= (m.ruleSigned ?? 0.3))) { an = null; ruleMiss = true; }
    const near = (p, q) => Math.abs(q.x - p.x) < m.fw * p.s * 0.5 && Math.abs(q.y - p.y) < m.fh * p.s * 0.5;
    // huy hiệu đặc là khối lớn, rõ → quét thô ở độ phân giải thấp hơn cho nhanh
    let peaks = detectModel(L, W, H, m, { roi, scales, minScore, maxPeaks: m.maxInst || 1, minDetail: m.solid ? 12 : undefined });
    if (settings.debug) (settings._dbg ||= []).push({ m: m.name, an: an && { ...an }, peaks: detectModel(L, W, H, m, { roi, scales, minScore: 0.2, maxPeaks: 4 }).map((p) => ({ ...p })) });
    if (an) {
      // có vị trí đã học cho cỡ ảnh này: cỡ logo đã biết → chỗ khác chỉ đáng tin nếu CÙNG CỠ (khác cỡ = hoa văn giống logo)
      const sameSize = (p) => Math.abs(p.s / an.s - 1) < 0.25;
      // logo lệch vài chục px so với chỗ đã nhớ nhưng khớp rõ hơn hẳn → tin chỗ khớp
      const close = peaks.filter((p) => sameSize(p) && Math.hypot(p.x - an.x, p.y - an.y) > 2 && p.score >= Math.max(extraMin, an.score + 0.3));
      const others = peaks.filter((p) => (!near(an, p) || close.includes(p)) && sameSize(p));
      const strongElsewhere = others.some((p) => p.score >= Math.max(extraMin, 0.8));
      if (close.length) {
        peaks = [{ ...close[0], moved: true }, ...others.filter((p) => p !== close[0] && p.score >= extraMin && !near(close[0], p))];
      } else if (!strongElsewhere || peaks.some((p) => near(an, p))) {
        // logo bị dời chỗ / đổi cỡ: nếu vị trí đã nhớ hoá ra trống → thử chỗ khớp tốt nhất
        // (kể cả khác cỡ: cùng một app có thể đóng logo to/nhỏ khác nhau)
        const alt = peaks.find((p) => (!near(an, p) || !sameSize(p)) && p.s >= an.s * 0.6 && p.score >= Math.max(minScore, 0.55));
        if (alt) an.alt = alt;
        peaks = [an, ...others.filter((p) => p.score >= extraMin)];
      } else peaks = others.filter((p, i) => i === 0 || p.score >= extraMin);
      peaks = peaks.slice(0, Math.max(1, m.maxInst || 1));
    } else {
      // chỗ theo quy luật đã trống → chỗ khác phải khớp ở mức "chắc chắn" (không xoá các kết quả đáng nghi)
      peaks = peaks.filter((p, i) => (i === 0 && (!ruleMiss || p.score >= (m.flagScore ?? 0.5))) || p.score >= extraMin);
    }
    // các điểm quét phụ đã học từ lần người dùng khoanh logo bị sót
    if (!settings.roiOverride && m.extraRois?.length) {
      for (const er of m.extraRois) {
        for (const p of detectModel(L, W, H, m, { roi: roiPx(er, W, H), scales, minScore, maxPeaks: 1 })) {
          if (!peaks.some((q) => Math.abs(q.x - p.x) < m.fw * p.s * 0.5 && Math.abs(q.y - p.y) < m.fh * p.s * 0.5)) peaks.push(p);
        }
      }
      peaks.sort((a, b) => b.score - a.score);
      peaks = peaks.slice(0, Math.max(m.maxInst || 1, 1 + m.extraRois.length));
    }
    // quét toàn ảnh khi vùng quét không thấy gì — bỏ qua với logo đặc (huy hiệu góc ảnh: nhiều ảnh vốn không có,
    // quét toàn ảnh vừa chậm vừa dễ xoá nhầm)
    if (!peaks.length && settings.fallbackFull && !settings.roiOverride && !m.solid && !ruleMiss) {
      peaks = detectModel(L, W, H, m, { roi: { x0: 0, y0: 0, x1: W, y1: H }, scales, minScore, maxPeaks: m.maxInst || 1, workMax: 320 });
    }
    if (m.solid) peaks = peaks.filter((p) => p.anchored || p.s >= solidMinS * 0.95);
    // LOGO MỜ (✦ trắng nhạt): kiểm tra lại bằng điểm viền
    //  • chỗ khớp yếu mà viền không sáng hơn nền → hoa văn giống logo (túi xách, sọc sàn…) → bỏ, không xoá nhầm
    //  • không còn chỗ nào chắc chắn → tìm lại bằng điểm viền (✦ nhạt trên sàn gỗ sọc, ✦ dời chỗ / đổi cỡ)
    if (!m.solid && m.edgePts?.length && !settings.noEdge) {
      const ecOf = (p) => (p.ec ||= edgeContrast(L0, W, H, m, p));
      peaks = peaks.filter((p) => {
        if (p.score >= 0.7) return true;
        const e = ecOf(p);
        if (e.n < 20) return true; // nền trắng cháy / sát mép: không đo được → giữ như cũ
        if (p.anchored) return p.score >= 0.3 || e.f >= 0.7;
        return e.f >= 0.7;
      });
      const sure = peaks.some((p) => p.score >= 0.6 || (p.ec && p.ec.f >= 0.85));
      if (!sure && !settings.roiOverride) {
        // cỡ logo đã biết cho cỡ ảnh này (vị trí đã nhớ + quy luật) → chỉ dò quanh cỡ đó; cỡ quá nhỏ dễ khớp nhầm vân vải
        // và chỉ dò QUANH CHỖ logo hay nằm (vân áo, sàn ở giữa ảnh cũng có thể "giống viền ✦")
        const exp = rulePeaks(m, W, H);
        const an0 = m.anchors?.[anchorKey(W, H)];
        if (an0) exp.push({ x: an0.x, y: an0.y, s: an0.s, outlier: m._rule?.outlier === anchorKey(W, H) });
        const known = exp.filter((p) => !p.outlier).map((p) => p.s);
        const esc = known.length ? scales.filter((s) => s >= Math.min(...known) * 0.7 && s <= Math.max(...known) * 1.4) : scales;
        let es = null;
        if (exp.length) {
          for (const p of exp) {
            const sz = m.fw * Math.max(p.s, ...known), cx = p.x + m.fw * p.s / 2, cy = p.y + m.fh * p.s / 2;
            const r = { x0: Math.max(roi.x0, cx - 1.5 * sz), y0: Math.max(roi.y0, cy - 1.5 * sz), x1: Math.min(roi.x1, cx + 1.5 * sz), y1: Math.min(roi.y1, cy + 1.5 * sz) };
            if (r.x1 <= r.x0 || r.y1 <= r.y0) continue;
            const c = edgeSearch(L0, W, H, m, r, esc.length ? esc : scales);
            if (c && (!es || c.ec.t > es.ec.t)) es = c;
          }
        } else es = edgeSearch(L0, W, H, m, roi, scales, { fMin: 0.93, tMin: 1.3 }); // chưa biết chỗ quen → đòi chắc chắn hơn
        if (es && !peaks.some((q) => sameSpot(m, q, es))) {
          // chỗ khớp yếu chồng lên chỗ vừa tìm được → thay bằng chỗ chính xác hơn
          peaks = peaks.filter((q) => !(Math.abs(q.x - es.x) < m.fw * es.s * 0.6 && Math.abs(q.y - es.y) < m.fh * es.s * 0.6));
          peaks.unshift({ ...es, score: Math.max(0.5, es.ec.f * 0.8), edgeFound: true, moved: true });
          peaks = peaks.slice(0, Math.max(1, m.maxInst || 1));
        }
      }
    }
    // logo LẶP LẠI quanh logo chính (vd. ảnh qua app AI nhiều lần → 2–3 ngôi sao ✦ chồng lệch, to nhỏ khác nhau):
    // quét kỹ một ô nhỏ quanh logo chính, ngưỡng thấp hơn nhưng mỗi logo thêm đều được kiểm tra trước/sau.
    const maxC = Math.max(m.maxInst || 1, m.companionMax ?? 3);
    if (!m.solid && m.companion !== false && !settings.roiOverride && !settings.noCompanion && peaks.length && peaks.length < maxC) {
      const p0 = peaks[0], s0p = p0.s, sy0 = p0.sy || p0.s;
      const roiC = { x0: p0.x - m.fw * s0p * 1.6, y0: p0.y - m.fh * sy0 * 1.6, x1: p0.x + m.fw * s0p * 2.6, y1: p0.y + m.fh * sy0 * 2.6 };
      // cỡ logo lặp lại không nhỏ hơn 0.55 logo chính (nhỏ hơn = chấm/đốm nhiễu, dễ xoá nhầm)
      const cr = [Math.max(0.55, m.companionScale?.[0] ?? 0.6), Math.min(1.8, m.companionScale?.[1] ?? 1.7)];
      const sc = geomScales(s0p * cr[0], s0p * cr[1], 1.06);
      const cand = detectModel(L, W, H, m, { roi: roiC, scales: sc, minScore: m.companionScore ?? 0.5, maxPeaks: maxC + 2, workMax: 256, minDetail: 10 });
      for (const c of cand) {
        if (peaks.length >= maxC) break;
        if (peaks.some((q) => sameSpot(m, q, c))) continue;
        if (m.edgePts?.length && !settings.noEdge && c.score < 0.7) {
          const e = edgeContrast(L0, W, H, m, c);
          if (e.n >= 20 && e.f < 0.75) continue; // viền không sáng hơn nền → không phải ✦
        }
        peaks.push({ ...c, companion: true });
      }
    }
    // bỏ trùng: cùng 1 logo được khớp ở 2 tỉ lệ (khung lệch nhau nhưng tâm trùng)
    const uniq = [];
    for (const p of peaks) if (!uniq.some((q) => sameSpot(m, q, p))) uniq.push(p);
    for (const p of uniq) found.push({ model: m, ...p });
  }
  // ✦ NẰM ĐÈ LÊN HUY HIỆU: quét riêng quanh mỗi huy hiệu, chỉ so phần ✦ còn lộ ra ngoài
  if (coverMask && !settings.roiOverride && !settings.noOccluded) {
    for (const m of order) {
      if (m.solid || m.occluded === false) continue;
      const sc = new Set();
      const an = m.anchors?.[anchorKey(W, H)];
      if (an) sc.add(an.s);
      for (const p of rulePeaks(m, W, H)) sc.add(p.s);
      for (const f of found) if (f.model === m) sc.add(f.s);
      if (!sc.size) sc.add(W / m.refW);
      const scales = [];
      for (const s of sc) for (const k of [0.92, 1, 1.08]) if (!scales.some((q) => Math.abs(q / (s * k) - 1) < 0.03)) scales.push(s * k);
      for (const bx of solidBoxes) {
        // ✦ đã được tìm thấy chạm vào huy hiệu này → không cần tìm thêm
        if (found.some((f) => f.model === m && f.score >= 0.4 && f.x < bx.x1 && f.x + m.fw * f.s > bx.x0 && f.y < bx.y1 && f.y + m.fh * (f.sy || f.s) > bx.y0)) continue;
        const c = occludedSearch(L0, W, H, m, coverMask, bx, scales, m.occludedScore ?? 0.55)[0];
        if (!c || found.some((f) => f.model === m && f.score >= c.score && sameSpot(m, f, c))) continue;
        // vị trí đã nhớ gần đó nhưng khớp yếu (✦ bị che nên chấm điểm thấp) → thay bằng chỗ vừa tìm được
        for (let i = found.length - 1; i >= 0; i--) if (found[i].model === m && found[i].score < c.score && sameSpot(m, found[i], c)) found.splice(i, 1);
        found.push({ model: m, ...c, occluded: true, moved: true });
      }
    }
  }
  // ẢNH CÓ NHIỀU LOẠI LOGO: gỡ logo bán trong suốt (✦) trước, logo đặc (huy hiệu) sau —
  // để lúc vẽ lại huy hiệu, vùng xung quanh đã sạch ✦; và khi vẽ lại 1 logo thì KHÔNG chép mẫu từ logo khác chưa xoá.
  found.sort((a, b) => (a.model.solid ? 1 : 0) - (b.model.solid ? 1 : 0));
  const logoBox = (f, pad) => {
    const b = f.model.boxIn || { x: 0, y: 0, w: f.model.fw, h: f.model.fh }, sy = f.sy || f.s;
    return { x0: Math.max(0, Math.floor(f.x + b.x * f.s) - pad), y0: Math.max(0, Math.floor(f.y + b.y * sy) - pad),
      x1: Math.min(W, Math.ceil(f.x + (b.x + b.w) * f.s) + pad), y1: Math.min(H, Math.ceil(f.y + (b.y + b.h) * sy) + pad) };
  };
  const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
  // 2 loại logo khác nhau nhận trùng 1 chỗ (vd. nét chữ trong huy hiệu bị nhận là ✦) → giữ kết quả chắc hơn
  {
    const area = (b) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
    const inter = (a, b) => area({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
    const rank = (f) => (f.anchored ? 1 : 0) + f.score;
    // chỉ bỏ kết quả YẾU; 2 logo đều khớp rõ mà chồng lên nhau = logo chồng thật → xoá cả hai
    const weak = (f) => !f.anchored && f.score < (f.model.flagScore ?? 0.5);
    const drop = new Set();
    for (let i = 0; i < found.length; i++) for (let j = i + 1; j < found.length; j++) {
      const a = found[i], b = found[j];
      if (a.model === b.model) continue;
      const ba = logoBox(a, 0), bb = logoBox(b, 0);
      if (inter(ba, bb) <= 0.5 * Math.min(area(ba), area(bb))) continue;
      const lo = rank(a) >= rank(b) ? b : a;
      if (weak(lo)) drop.add(lo);
    }
    if (drop.size) { const keep = found.filter((f) => !drop.has(f)); found.length = 0; found.push(...keep); }
  }
  const avoidFor = (fi) => {
    if (found.length < 2) return null;
    const me = logoBox(found[fi], 0);
    const ctx = { x0: me.x0 - (me.x1 - me.x0) * 2, y0: me.y0 - (me.y1 - me.y0) * 2, x1: me.x1 + (me.x1 - me.x0) * 2, y1: me.y1 + (me.y1 - me.y0) * 2 };
    let av = null;
    for (let j = fi + 1; j < found.length; j++) {
      const b = logoBox(found[j], 3);
      if (!overlaps(ctx, b)) continue;
      av ||= new Uint8Array(W * H);
      for (let y = b.y0; y < b.y1; y++) av.fill(1, y * W + b.x0, y * W + b.x1);
    }
    return av;
  };
  const instances = [];
  for (let fi = 0; fi < found.length; fi++) {
    const f = found[fi];
    // vị trí cố định: kiểm tra trước/sau — nếu chỗ đó vốn không có logo (gỡ xong bị "trừ lố") thì trả lại nguyên ảnh
    let snap = null, s0 = 0;
    // logo đặc bị vẽ lại toàn bộ → xoá nhầm thì hỏng ảnh, nên luôn kiểm tra trước/sau
    if (f.anchored || f.model.solid || f.companion || f.edgeFound) {
      const bw = Math.ceil(f.model.fw * f.s) + 8, bh = Math.ceil(f.model.fh * (f.sy || f.s)) + 8;
      const x0 = Math.max(0, Math.floor(f.x) - 4), y0 = Math.max(0, Math.floor(f.y) - 4);
      snap = { x0, y0, w: Math.min(W - x0, bw), h: Math.min(H - y0, bh) };
      snap.d = new Uint8ClampedArray(snap.w * snap.h * 4);
      for (let y = 0; y < snap.h; y++) snap.d.set(rgba.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x0 + snap.w) * 4), y * snap.w * 4);
      s0 = signedMatch(rgba, W, H, f.model, f);
    }
    // ✦ tìm thấy ở chỗ/cỡ lạ (kiểu đóng dấu khác) thường nhạt hơn độ đậm đã học → tự đo độ đậm trên chính ảnh này
    const odd = f.edgeFound || (!f.anchored && !f.model.solid && f.score < 0.6);
    const r = removeInstance(rgba, W, H, f.model, f, { edge: settings.edge ?? 0, aMax: settings.aMax ?? 0.9, autoGain: settings.autoGain, gainMode: odd ? 'auto' : settings.gainMode, gainLo: odd ? 0.3 : undefined,
      // chỗ hay phải tô lại được học trên các ✦ ở vị trí quen → không áp cho ✦ kiểu khác (nền khác, vết khác)
      useFix: !odd });
    // vị trí dự phòng — bỏ qua nếu chỗ đó đã có trong danh sách (vd. đã được tìm thấy như logo lặp lại) để không xoá 2 lần
    const tryAlt = () => {
      if (!f.alt || f.alt.score < Math.max(f.model.minScore ?? 0.3, 0.45)) return;
      if (found.some((q) => q !== f && q.model === f.model && sameSpot(f.model, q, f.alt))) return;
      found.push({ model: f.model, ...f.alt, moved: true });
    };
    if (!r) { tryAlt(); continue; }
    // AI sẽ vẽ lại huy hiệu → tạm lấp nhanh (loang màu xung quanh), để dành bước chép texture (chậm) cho khi AI lỗi
    // vùng đã học từ nét tô của người dùng (✦) cũng để AI vẽ lại — chép texture ở vùng rộng dễ ra mảng nhòe
    if (r.fill && (r.solid || r.fixN) && settings.aiMask) {
      quickFill(rgba, W, H, r.fill);
      (settings.pmPending ||= []).push({ fill: r.fill, opts: { patch: 7, avoid: avoidFor(fi), smooth: true, guide: settings.noGuide ? null : r.guide, texture: settings.texture ?? 8, sharp: settings.sharp ?? true } });
    } else if (r.fill) inpaintPatch(rgba, W, H, r.fill, { patch: 7, avoid: avoidFor(fi), smooth: !!r.solid, guide: settings.noGuide ? null : r.guide, texture: r.solid ? (settings.texture ?? 8) : settings.texture, sharp: r.solid ? (settings.sharp ?? true) : settings.sharp });
    if (snap) {
      const s1 = signedMatch(rgba, W, H, f.model, f);
      // trừ lố rõ rệt, hoặc đo độ đậm thấy gần như không có logo → chỗ này không có logo
      const solidMiss = f.model.solid && !f.anchored && (r.kRaw == null || r.kRaw < 0.6);
      if (solidMiss || s0 < 0.15 && (s1 < -0.22 || (r.kRaw != null && r.kRaw < (f.model.anchorMinK ?? 0.45)))) {
        for (let y = 0; y < snap.h; y++) rgba.set(snap.d.subarray(y * snap.w * 4, (y + 1) * snap.w * 4), ((snap.y0 + y) * W + snap.x0) * 4);
        tryAlt();
        continue;
      }
    }
    // settings.aiMask: gom vùng cần AI (LaMa, ở trang chính) vẽ lại sau đó — chỉ cho logo đã qua kiểm tra trước/sau
    //  • logo đặc (huy hiệu): toàn bộ vùng đã vẽ lại
    //  • logo bán trong suốt (✦): chỉ khi gỡ ngược xong vẫn còn vệt theo hình logo (nền tối/ướt/bóng loáng)
    let resid = null;
    if (settings.aiMask) {
      let mk = null;
      if (r.fill && r.solid) mk = r.fill;
      else if (!f.model.solid) {
        if (r.fill && r.fixN) mk = r.fill;
        const sm = sampleModel(f.model, f, W, H);
        resid = sm ? residualScore(rgba, W, H, sm, signedMatch(rgba, W, H, f.model, f), r.gain) : null;
        if (resid && resid.bad >= (settings.aiResid ?? 0.8)) {
          {
            let m0 = new Uint8Array(sm.bw * sm.bh);
            for (let i = 0; i < m0.length; i++) if (sm.A[i] > 0.02) m0[i] = 1;
            // nới rộng theo cỡ logo (mũi nhọn mảnh của ✦ dễ lệch 1–2px khi logo to) — vẽ trên khung rộng hơn khung logo
            const rr = Math.max(3, Math.round(2.5 * f.s)), ew = sm.bw + 2 * rr, eh = sm.bh + 2 * rr;
            let me = new Uint8Array(ew * eh);
            for (let y = 0; y < sm.bh; y++) for (let x = 0; x < sm.bw; x++) if (m0[y * sm.bw + x]) me[(y + rr) * ew + x + rr] = 1;
            me = dilate(me, ew, eh, rr);
            mk = mk || new Uint8Array(W * H);
            for (let y = 0; y < eh; y++) for (let x = 0; x < ew; x++) {
              const X = sm.bx0 + x - rr, Y = sm.by0 + y - rr;
              if (me[y * ew + x] && X >= 0 && Y >= 0 && X < W && Y < H) mk[Y * W + X] = 1;
            }
          }
        }
      }
      if (mk) {
        // đánh số từng vùng (1, 2, …) → mỗi lần AI vẽ chỉ đụng vào đúng vùng của logo đó, không lấn sang logo bên cạnh
        const lab = Math.min(255, (settings.aiBoxes?.length || 0) + 1);
        let x0 = W, y0 = H, x1 = 0, y1 = 0;
        for (let i = 0; i < W * H; i++) if (mk[i]) { settings.aiMask[i] = lab; const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 >= x0) (settings.aiBoxes ||= []).push({ x0, y0, x1: x1 + 1, y1: y1 + 1 });
      }
      // VẾT SÓT QUANH LOGO đã học từ nét tô (✦ khuyết lòi ra ngoài huy hiệu, ✦ mờ chồng lệch…):
      // gửi AI vẽ lại vùng đó, nhưng worker chỉ dán lại chỗ ảnh thật SÁNG HƠN nền AI dựng (dấu hiệu lớp phủ trắng)
      // → ảnh nào chỗ đó vốn sạch thì giữ nguyên.
      if (f.model.haloPats?.length && !f.companion) {
        const M = f.model.haloM, HW = f.model.fw + 2 * M, HH = f.model.fh + 2 * M, hps = f.model.haloPats;
        // vùng AI vẽ = hợp các kiểu vết đã học (nới 3 ô cho vết lệch 1–2px giữa các ảnh)
        let on = new Uint8Array(HW * HH);
        for (const hp of hps) for (let i = 0; i < on.length; i++) if (hp[i]) on[i] = 1;
        on = dilate(on, HW, HH, 3);
        const s = f.s, sy = f.sy || f.s, lab = Math.min(255, (settings.aiBoxes?.length || 0) + 1);
        const X0 = Math.max(0, Math.floor(f.x - M * s)), Y0 = Math.max(0, Math.floor(f.y - M * sy));
        const X1 = Math.min(W, Math.ceil(f.x + (f.model.fw + M) * s)), Y1 = Math.min(H, Math.ceil(f.y + (f.model.fh + M) * sy));
        const BW = X1 - X0, BH = Y1 - Y0;
        // mỗi kiểu vết thành 1 ảnh mẫu riêng trong khung (worker so lần lượt, lấy kiểu giống nhất)
        const pats = hps.map(() => new Uint8Array(Math.max(0, BW * BH)));
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (let Y = Y0; Y < Y1; Y++) for (let X = X0; X < X1; X++) {
          const u = Math.floor((X + 0.5 - f.x) / s) + M, v = Math.floor((Y + 0.5 - f.y) / sy) + M;
          if (u < 0 || v < 0 || u >= HW || v >= HH || !on[v * HW + u]) continue;
          const i = Y * W + X; if (settings.aiMask[i]) continue;
          settings.aiMask[i] = lab;
          for (let j = 0; j < hps.length; j++) pats[j][(Y - Y0) * BW + X - X0] = hps[j][v * HW + u];
          if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
        }
        if (x1 >= x0) (settings.aiBoxes ||= []).push({ x0, y0, x1: x1 + 1, y1: y1 + 1, verify: true, pats: { X0, Y0, BW, BH, list: pats } });
      }
    }
    // gỡ xong vẫn còn dấu hiệu vệt nhưng chưa tới mức gửi AI (vd. ✦ thứ 2 rất mờ chồng lệch lên ✦ chính) → báo "Nghi ngờ" để người dùng xem lại
    const faint = !!resid && resid.bad >= (settings.residFlag ?? 0.7) && resid.bad < (settings.aiResid ?? 0.8);
    const lowScore = f.ruled ? f.score < 0.5 : f.anchored ? f.score < (f.model.anchorFlag ?? 0.12) : f.score < (f.model.flagScore ?? 0.5);
    instances.push({ logo: f.model.name, id: f.model.id, x: f.x, y: f.y, s: f.s, sy: f.sy || f.s, score: f.score, gain: r.gain, resid, box: r.box, anchored: !!f.anchored, ruled: f.ruled || null, moved: !!f.moved, companion: !!f.companion, flag: lowScore || faint, faint });
  }
  return instances;
}
