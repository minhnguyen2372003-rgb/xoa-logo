// feedback.js — mỗi lần bạn sửa tay là một lần web HỌC để lần sau tự làm tốt hơn.
//  • Tô cọ lên chỗ còn sót quanh logo  → ghi nhớ vùng đó, lần sau tự vẽ lại.
//  • Khoanh vùng logo bị bỏ sót/sai   → thêm ảnh mẫu, học lại hình/độ mờ, nới vùng quét & cỡ logo, hạ ngưỡng nếu cần.
//  • Báo "Không có logo ở đây"        → nâng ngưỡng để bớt nhận nhầm.
// Mọi lần học đều có thể "Quên lần học vừa rồi".
import { saveLogo } from './store.js';
import { prepareModel, dilate, anchorKey, rulePeaks } from './imageops.js';
import { cropFrame, relearnFromCrops, packAlphaColor, u8ToB64 } from './learn.js';

const undoStack = [];
const strip = ({ source, ...r }) => r;
const dec = (b64) => { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
const bump = (logo, k) => ({ ...(logo.stats || {}), [k]: ((logo.stats || {})[k] || 0) + 1 });

async function commit(prev, next, label) {
  undoStack.push({ prev: strip(prev), label });
  if (undoStack.length > 30) undoStack.shift();
  await saveLogo({ ...strip(next), updatedAt: Date.now() });
}
export const canUndo = () => undoStack.length > 0;
export async function undoLast() {
  const u = undoStack.pop();
  if (!u) return null;
  await saveLogo({ ...u.prev, updatedAt: Date.now() });
  return u.label;
}

// độ giống nhau giữa 2 hình vết (tương quan sau khi làm mờ 3×3)
function patSim(a, b, w, h) {
  const bl = (A) => { const o = new Float32Array(w * h); for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += A[(y + dy) * w + x + dx]; o[y * w + x] = s / 9; } return o; };
  const A = bl(a), B = bl(b);
  let n = A.length, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < n; i++) { sa += A[i]; sb += B[i]; saa += A[i] * A[i]; sbb += B[i] * B[i]; sab += A[i] * B[i]; }
  const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
  return va > 1e-9 && vb > 1e-9 ? (sab - sa * sb / n) / Math.sqrt(va * vb) : 0;
}

// 1) học từ nét cọ: mask (Uint8 W*H) trong ảnh, inst = vị trí logo trong ảnh đó
export async function learnFromBrush(logo, inst, mask, W, H, before = null, after = null) {
  const m = prepareModel(logo);
  const { fw, fh } = m;
  let fp = new Uint8Array(fw * fh);
  for (let i = 0; i < fw * fh; i++) if (m.alphaF[i] > 0.005) fp[i] = 1;
  fp = dilate(fp, fw, fh, 4); // chỉ học trong phạm vi logo (+ viền), bỏ qua chỗ tô linh tinh xa logo
  const s = inst.s, sy = inst.sy || inst.s;
  const hits = logo.fix ? dec(logo.fix.hits) : new Uint8Array(fw * fh);
  let n = 0;
  for (let v = 0; v < fh; v++) for (let u = 0; u < fw; u++) {
    const j = v * fw + u;
    if (!fp[j]) continue;
    const px = Math.round(inst.x + (u + 0.5) * s - 0.5), py = Math.round(inst.y + (v + 0.5) * sy - 0.5);
    if (px < 0 || py < 0 || px >= W || py >= H || !mask[py * W + px]) continue;
    hits[j] = Math.min(255, hits[j] + 1); n++;
  }
  // VÙNG QUANH LOGO (khung logo nới rộng 60% mỗi phía): vết sót NGOÀI hình logo — mũi ✦ bị khuyết lòi ra ngoài huy hiệu,
  // ✦ mờ thứ 2 chồng lệch… Nhớ theo vị trí so với logo → ảnh sau tự cho AI vẽ lại chỗ đó (chỉ khi chỗ đó thật sự còn vết sáng).
  // Nhớ cả HÌNH DẠNG VẾT (chỗ ảnh trước khi tô sáng hơn sau khi tô = lớp phủ trắng bạn vừa xoá), không chỉ chỗ tô:
  // ảnh sau chỉ xoá khi ở đó có vết GIỐNG hình này → không xoá nhầm vân đá, ron gạch… nằm trong vùng đã tô.
  const M = logo.halo?.m ?? Math.round(0.6 * Math.max(fw, fh)), HW = fw + 2 * M, HH = fh + 2 * M;
  const pat = new Uint8Array(HW * HH); // hình vết của LẦN TÔ NÀY
  let n2 = 0;
  if (before && after) {
    for (let v = 0; v < HH; v++) for (let u = 0; u < HW; u++) {
      const px = Math.round(inst.x + (u - M + 0.5) * s - 0.5), py = Math.round(inst.y + (v - M + 0.5) * sy - 0.5);
      if (px < 0 || py < 0 || px >= W || py >= H || !mask[py * W + px]) continue;
      const k = (py * W + px) * 4;
      let lo = 9, sum = 0;
      for (let c = 0; c < 3; c++) { const a = (before[k + c] - after[k + c]) / (256 - after[k + c]); lo = Math.min(lo, a); sum += a; }
      const a = lo > -0.01 ? sum / 3 : 0;
      if (a < 0.02) continue;
      const j = v * HW + u, q = Math.min(255, Math.round(a * 255));
      if (q > pat[j]) pat[j] = q;
      n2++;
    }
  }
  if (n < 3 && n2 < 3) return 0;
  const next = { ...logo, stats: bump(logo, 'brush') };
  if (n >= 3) next.fix = { hits: u8ToB64(hits), sessions: (logo.fix?.sessions || 0) + 1 };
  if (n2 >= 3) {
    // mỗi KIỂU vết nhớ riêng: giống 1 kiểu đã có (cùng chỗ, cùng hình) → gộp vào kiểu đó; khác → thêm kiểu mới (tối đa 8)
    const same = logo.halo && logo.halo.m === M;
    const pats = same ? (logo.halo.pats || []).map(dec) : [];
    let bi = -1, bs = 0.55;
    for (let i = 0; i < pats.length; i++) { const c = patSim(pats[i], pat, HW, HH); if (c > bs) { bs = c; bi = i; } }
    if (bi >= 0) { const q = pats[bi]; for (let j = 0; j < q.length; j++) if (pat[j] > q[j]) q[j] = pat[j]; pats.push(pats.splice(bi, 1)[0]); }
    else { pats.push(pat); if (pats.length > 8) pats.shift(); }
    next.halo = { m: M, pats: pats.map(u8ToB64), sessions: (logo.halo?.sessions || 0) + 1 };
    if (same && logo.halo.pat) next.halo.pat = logo.halo.pat; // vết học từ bản cũ (gộp chung) vẫn giữ để dùng
  }
  await commit(logo, next, `nét tô sửa của "${logo.name}"`);
  return Math.max(n, n2);
}

function decodeCrop(url, fw, fh) {
  return new Promise((res) => {
    const im = new Image();
    im.onload = () => {
      const c = document.createElement('canvas'); c.width = fw; c.height = fh;
      const x = c.getContext('2d'); x.drawImage(im, 0, 0, fw, fh);
      const d = x.getImageData(0, 0, fw, fh).data, out = new Float32Array(fw * fh * 3);
      for (let i = 0; i < fw * fh; i++) { out[i * 3] = d[i * 4]; out[i * 3 + 1] = d[i * 4 + 1]; out[i * 3 + 2] = d[i * 4 + 2]; }
      res(out);
    };
    im.onerror = () => res(null);
    im.src = url;
  });
}
function cropURL(f32, fw, fh) {
  const c = document.createElement('canvas'); c.width = fw; c.height = fh;
  const x = c.getContext('2d'); const id = x.createImageData(fw, fh);
  for (let i = 0; i < fw * fh; i++) { id.data[i * 4] = f32[i * 3]; id.data[i * 4 + 1] = f32[i * 3 + 1]; id.data[i * 4 + 2] = f32[i * 3 + 2]; id.data[i * 4 + 3] = 255; }
  x.putImageData(id, 0, 0); return c.toDataURL('image/jpeg', 0.95);
}

// 2) học từ vùng khoanh: origRGBA = ảnh GỐC (chưa xóa), wasDetected = lần chạy tự động đã thấy logo này chưa
// primary: logo cùng loại đã có ở chỗ khác trên CÙNG ảnh → lần khoanh này là logo LẶP LẠI (vd. 2 ngôi sao ✦)
export async function learnFromRegion(logo, inst, origRGBA, W, H, wasDetected, primary = null) {
  const m = prepareModel(logo);
  const { fw, fh, boxIn } = m;
  const s = inst.s, sy = inst.sy || inst.s;
  const crop = cropFrame(origRGBA, W, H, inst.x, inst.y, s, sy, fw, fh);
  const crops = (await Promise.all((logo.samples || []).map((u) => decodeCrop(u, fw, fh)))).filter(Boolean);
  crops.push(crop);
  const next = { ...logo, samples: [...(logo.samples || []), cropURL(crop, fw, fh)].slice(-60), stats: bump(logo, 'region') };
  const re = relearnFromCrops(m, crops.slice(-60));
  if (re) {
    Object.assign(next, packAlphaColor(re.alpha, re.colorPx, fw * fh), { baseColor: re.color.map(Math.round) });
    if (re.opacity) next.opacity = re.opacity;
  }
  // logo nằm ngoài vùng quét → ghi nhớ thêm "điểm quét phụ" quanh vị trí đó (không quét cả ảnh cho nhanh)
  const lx0 = (inst.x + boxIn.x * s) / W, ly0 = (inst.y + boxIn.y * sy) / H;
  const lx1 = (inst.x + (boxIn.x + boxIn.w) * s) / W, ly1 = (inst.y + (boxIn.y + boxIn.h) * sy) / H;
  const roi = logo.roi || { x0: 0.5, y0: 0.5, x1: 1, y1: 1 };
  const inside = (r) => lx0 >= r.x0 && ly0 >= r.y0 && lx1 <= r.x1 && ly1 <= r.y1;
  let grew = false;
  const extras = (logo.extraRois || []).map((r) => ({ ...r }));
  if (primary) {
    // logo lặp lại quanh logo chính: học "tỉ lệ cỡ so với logo chính" + cho phép xoá thêm logo/ảnh,
    // KHÔNG ghi đè vị trí cố định (đó là chỗ của logo chính)
    const ratio = s / primary.s, cr = logo.companionScale || [0.6, 1.7];
    next.companionScale = [Math.min(cr[0], ratio * 0.9), Math.max(cr[1], ratio * 1.1)];
    next.companionMax = Math.max(logo.companionMax ?? 3, 2);
    next.maxInst = Math.max(logo.maxInst || 1, 2);
    if (!wasDetected && inst.score >= 0.25) next.companionScore = Math.max(0.3, Math.min(logo.companionScore ?? 0.5, inst.score - 0.03));
    next.stats = bump(next, 'companion');
    await commit(logo, next, `logo lặp lại của "${logo.name}"`);
    return { grew: false, relearned: !!re, threshold: false, companion: true };
  }
  if (!inside(roi) && !extras.some(inside)) {
    // chừa chỗ cho logo to gấp đôi / lệch vị trí / ảnh khác tỉ lệ khung
    const mw = (lx1 - lx0) * 1.0 + 0.06, mh = (ly1 - ly0) * 1.5 + 0.08;
    const nr = { x0: Math.max(0, lx0 - mw), y0: Math.max(0, ly0 - mh), x1: Math.min(1, lx1 + mw), y1: Math.min(1, ly1 + mh) };
    const ov = extras.find((r) => !(nr.x1 < r.x0 || nr.x0 > r.x1 || nr.y1 < r.y0 || nr.y0 > r.y1));
    if (ov) { ov.x0 = Math.min(ov.x0, nr.x0); ov.y0 = Math.min(ov.y0, nr.y0); ov.x1 = Math.max(ov.x1, nr.x1); ov.y1 = Math.max(ov.y1, nr.y1); }
    else extras.push(nr);
    next.extraRois = extras.slice(-6); grew = true;
  }
  // nhớ vị trí cố định cho cỡ ảnh này (ảnh cùng cỡ lần sau xoá đúng chỗ, kể cả khi logo chìm vào nền)
  // …nhưng KHÔNG ghi đè khi chỗ khoanh lệch cỡ quá nhiều so với vị trí đã nhớ / quy luật chung
  // (thường là khoanh nhầm logo khác hoặc 1 logo lặp lại) — vẫn học hình logo như trên.
  const key = anchorKey(W, H), old = logo.anchors?.[key];
  const exp = old || rulePeaks(prepareModel(logo), W, H).sort((a, b) => Math.abs(a.s / s - 1) - Math.abs(b.s / s - 1))[0];
  const keepAnchor = exp && Math.abs(s / exp.s - 1) > 0.3;
  if (!keepAnchor) next.anchors = { ...(logo.anchors || {}), [key]: { x: inst.x, y: inst.y, s, sy, n: 1, by: 'tay' } };
  // nới khoảng kích thước
  const rel = s / (W / logo.refW);
  if (rel < (logo.scaleMin ?? 0.4)) next.scaleMin = rel * 0.85;
  if (rel > (logo.scaleMax ?? 2.5)) next.scaleMax = rel * 1.15;
  // bị bỏ sót vì điểm khớp thấp hơn ngưỡng → hạ ngưỡng vừa đủ
  if (!wasDetected && inst.score >= 0.15 && inst.score < (logo.minScore ?? 0.3)) {
    next.minScore = Math.max(0.15, inst.score - 0.03);
    next.flagScore = Math.max(logo.flagScore ?? 0.5, next.minScore + 0.15);
  }
  await commit(logo, next, `ảnh mẫu mới của "${logo.name}"`);
  return { grew, relearned: !!re, threshold: next.minScore !== logo.minScore };
}

// 3) báo nhận nhầm
export async function learnReject(logo, inst, W, H) {
  const next = { ...logo, stats: bump(logo, 'reject') };
  let raised = false;
  if (inst.companion) {
    // xoá nhầm "logo lặp lại" → quét quanh logo chính chặt hơn
    next.companionScore = Math.min(0.8, Math.max(logo.companionScore ?? 0.5, inst.score + 0.05));
    raised = true;
  } else if (inst.anchored && W && logo.anchors?.[anchorKey(W, H)]) {
    // xoá theo vị trí đã nhớ mà sai → quên vị trí đó cho cỡ ảnh này
    const a = { ...logo.anchors }; delete a[anchorKey(W, H)]; next.anchors = a; raised = true;
  } else if (inst.score < (logo.flagScore ?? 0.5)) {
    next.minScore = Math.min(0.6, Math.max(logo.minScore ?? 0.3, inst.score + 0.03));
    next.flagScore = Math.max(logo.flagScore ?? 0.5, next.minScore + 0.15);
    raised = next.minScore !== logo.minScore;
  }
  await commit(logo, next, `báo nhận nhầm "${logo.name}"`);
  return raised;
}

// 4) tự học vị trí từ lần xoá hàng loạt: logo khớp rất rõ ở cỡ ảnh chưa có vị trí → nhớ luôn
//    found: [{ W, H, inst }] (chỉ những lần khớp ≥ 0.75, không phải theo vị trí đã nhớ)
//    Mỗi lần chạy đều là 1 lần học: cỡ ảnh mới → nhớ vị trí; cỡ ảnh đã nhớ → tinh chỉnh vị trí cho chuẩn hơn
//    (trung bình có trọng số, bỏ qua kết quả lệch xa); đồng thời đếm số ảnh đã xử lý.
export async function learnAnchors(logo, found, nImages = 0) {
  const by = {};
  for (const f of found) (by[anchorKey(f.W, f.H)] ||= []).push(f.inst);
  const anchors = { ...(logo.anchors || {}) };
  let added = 0, refined = 0;
  for (const [k, list] of Object.entries(by)) {
    const med = (fn) => list.map(fn).sort((a, b) => a - b)[list.length >> 1];
    const cur = { x: med((i) => i.x), y: med((i) => i.y), s: med((i) => i.s), sy: med((i) => i.sy || i.s) };
    const old = anchors[k];
    if (!old) { anchors[k] = { ...cur, n: list.length, by: 'tự học' }; added++; continue; }
    const tol = Math.max(3, logo.fw * old.s * 0.06);
    if (Math.abs(cur.x - old.x) > tol || Math.abs(cur.y - old.y) > tol || Math.abs(cur.s / old.s - 1) > 0.05) continue; // lệch xa → không tin
    const n = Math.min(old.n || 1, 50), w = list.length;
    const mix = (a, b) => (a * n + b * w) / (n + w);
    anchors[k] = { ...old, x: mix(old.x, cur.x), y: mix(old.y, cur.y), s: mix(old.s, cur.s), sy: mix(old.sy || old.s, cur.sy), n: (old.n || 1) + w };
    refined++;
  }
  if (!added && !refined && !nImages) return { added: 0, refined: 0 };
  const stats = { ...(logo.stats || {}), images: ((logo.stats || {}).images || 0) + nImages, runs: ((logo.stats || {}).runs || 0) + (nImages ? 1 : 0) };
  await commit(logo, { ...logo, anchors, stats }, added ? `vị trí logo "${logo.name}" ở cỡ ảnh mới` : `lần chạy ${nImages} ảnh của "${logo.name}"`);
  return { added, refined };
}

// 5) bạn xem lớn và bấm "✓ Đạt" → xác nhận đúng logo, đúng chỗ:
//    nhớ/củng cố vị trí cho cỡ ảnh này; nếu điểm khớp thấp (bị đánh "nghi ngờ") thì lần sau bớt nghi ngờ mức đó.
export async function learnApprove(logo, inst, W, H) {
  const k = anchorKey(W, H), anchors = { ...(logo.anchors || {}) };
  const old = anchors[k];
  if (!old) anchors[k] = { x: inst.x, y: inst.y, s: inst.s, sy: inst.sy || inst.s, n: 2, by: 'bạn duyệt' };
  else anchors[k] = { ...old, n: (old.n || 1) + 2 };
  const next = { ...logo, anchors, stats: bump(logo, 'ok') };
  if (inst.anchored) next.anchorFlag = Math.max(0.03, Math.min(logo.anchorFlag ?? 0.12, inst.score - 0.02));
  else if (inst.score < (logo.flagScore ?? 0.5)) next.flagScore = Math.max((logo.minScore ?? 0.3) + 0.05, inst.score - 0.02);
  await commit(logo, next, `duyệt đạt "${logo.name}"`);
}

export function statsText(logo) {
  const s = logo.stats || {};
  const parts = [];
  if (s.brush) parts.push(`${s.brush} lần tô`);
  if (s.region) parts.push(`${s.region} lần khoanh`);
  if (s.companion) parts.push(`${s.companion} logo lặp lại`);
  if (s.reject) parts.push(`${s.reject} lần báo nhầm`);
  if (s.ok) parts.push(`${s.ok} lần duyệt đạt`);
  if (s.images) parts.push(`${s.images} ảnh đã xóa`);
  return parts.length ? 'Đã học từ ' + parts.join(' · ') : '';
}
