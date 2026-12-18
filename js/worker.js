// worker.js — xử lý ảnh chạy nền, nhiều luồng song song
import { prepareModel, processImage, inpaintPatch } from './imageops.js';
import { encodePng, copyMeta, isPng, pngInfo } from './fileio.js';

let models = [];

async function decode(buf, mime) {
  const bmp = await createImageBitmap(new Blob([buf], { type: mime }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none', imageOrientation: 'from-image' });
  const cv = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const id = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { cv, ctx, id };
}

async function thumb(src, maxW, box) {
  const sx = box ? box.x : 0, sy = box ? box.y : 0, sw = box ? box.w : src.width, sh = box ? box.h : src.height;
  const k = Math.min(1, maxW / Math.max(sw, sh));
  const tw = Math.max(1, Math.round(sw * k)), th = Math.max(1, Math.round(sh * k));
  const c = new OffscreenCanvas(tw, th);
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, sx, sy, sw, sh, 0, 0, tw, th);
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

function outType(mime, fmt) {
  if (fmt === 'png') return 'image/png';
  if (fmt === 'webp') return 'image/webp';
  if (fmt === 'jpeg') return 'image/jpeg';
  if (mime === 'image/png' || mime === 'image/webp') return mime;
  return 'image/jpeg';
}

// nhờ trang chính (AI LaMa) vẽ lại các vùng huy hiệu: gửi mảnh nhỏ quanh vùng, nhận lại mảnh đã vẽ và dán vào ảnh
const aiWait = new Map();
let aiKey = 0;
const blur3 = (A, cw, ch) => { const o = new Float32Array(cw * ch); for (let y = 1; y < ch - 1; y++) for (let x = 1; x < cw - 1; x++) { const i = y * cw + x; let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += A[i + dy * cw + dx]; o[i] = s / 9; } return o; };
// so 1 bản đồ "độ sáng thêm" với từng kiểu vết đã học (lệch tối đa 2px) → kiểu giống nhất
function bestPattern(Ls, mk, cw, ch, x0, y0, pl) {
  let best = { ncc: -1, dx: 0, dy: 0, P: null };
  for (const pt of pl ? pl.list : []) {
    const P = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const X = x0 + x - pl.X0, Y = y0 + y - pl.Y0;
      if (X >= 0 && Y >= 0 && X < pl.BW && Y < pl.BH) P[y * cw + x] = pt[Y * pl.BW + X] / 255;
    }
    const Ps = blur3(P, cw, ch);
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let y = 3; y < ch - 3; y++) for (let x = 3; x < cw - 3; x++) {
        const i = y * cw + x; if (!mk[i]) continue;
        const a = Ls[i], q = Ps[(y - dy) * cw + x - dx];
        n++; sa += a; sb += q; saa += a * a; sbb += q * q; sab += a * q;
      }
      if (n < 20) continue;
      const va = saa - sa * sa / n, vb = sbb - sb * sb / n, cab = sab - sa * sb / n;
      const ncc = va > 1e-9 && vb > 1e-9 ? cab / Math.sqrt(va * vb) : -1;
      if (ncc > best.ncc) best = { ncc, dx, dy, k: vb > 1e-9 ? cab / vb : 0, P };
    }
  }
  return best;
}
async function aiRefine(rgba, W, H, mask, boxes, pat = null) {
  // 1) cắt mảnh cho từng vùng; vùng nào có mảnh chồng lên mảnh của vùng trước thì phải chờ vùng đó vẽ xong
  //    (để lấy đúng nền đã sạch), còn lại GỬI CÙNG LÚC → AI ghép được nhiều mảnh vào 1 lượt chạy
  const jobs = boxes.map((b, bi) => {
    const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
    // vùng vừa (≤160px) → mảnh 256px (ghép 4 mảnh/lần chạy AI); vùng lớn → mảnh rộng gấp 2.2 lần
    const big = Math.max(bw, bh);
    const side = big <= 160 ? 256 : Math.round(big * 2.2);
    const cw = Math.min(W, side), ch = Math.min(H, side);
    const x0 = Math.max(0, Math.min(W - cw, Math.round((b.x0 + b.x1) / 2 - cw / 2)));
    const y0 = Math.max(0, Math.min(H - ch, Math.round((b.y0 + b.y1) / 2 - ch / 2)));
    return { b, lab: Math.min(255, bi + 1), cw, ch, x0, y0, wave: 0 };
  });
  for (let j = 0; j < jobs.length; j++) for (let i = 0; i < j; i++) {
    const a = jobs[i], c = jobs[j];
    if (a.x0 < c.x0 + c.cw && c.x0 < a.x0 + a.cw && a.y0 < c.y0 + c.ch && c.y0 < a.y0 + a.ch) c.wave = Math.max(c.wave, a.wave + 1);
  }
  const nWave = jobs.reduce((m, j) => Math.max(m, j.wave + 1), 0);
  for (let wv = 0; wv < nWave; wv++) {
    const wave = jobs.filter((j) => j.wave === wv);
    const sent = [];
    for (const J of wave) {
      const { b, lab, cw, ch, x0, y0 } = J;
      const crop = new Uint8ClampedArray(cw * ch * 4), mk = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        crop.set(rgba.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x0 + cw) * 4), y * cw * 4);
        for (let x = 0; x < cw; x++) mk[y * cw + x] = mask[(y0 + y) * W + x0 + x] === lab ? 1 : 0;
      }
      const orig = b.verify ? crop.slice() : null;
      const pl = b.verify ? (b.pats || (pat ? { X0: 0, Y0: 0, BW: W, BH: H, list: [pat] } : null)) : null;
      if (b.verify) b.dbg = [];
      const key = ++aiKey;
      const mSend = mk.slice(); // giữ lại mk để dán
      const p = new Promise((res) => { aiWait.set(key, res); });
      self.postMessage({ type: 'ai', key, w: cw, h: ch, buf: crop.buffer, mask: mSend.buffer }, [crop.buffer, mSend.buffer]);
      sent.push({ J, mk, orig, pl, p });
    }
    const backs = await Promise.all(sent.map((s) => s.p));
    if (backs.some((x) => !x)) return false; // AI không chạy được → giữ kết quả chép texture
    for (let si = 0; si < sent.length; si++) {
      const { J, mk, orig, pl } = sent[si], { b, cw, ch, x0, y0 } = J;
      const out = new Uint8ClampedArray(backs[si]);
      if (!finishBox(rgba, W, out, mk, orig, pl, b, cw, ch, x0, y0)) continue;
    }
  }
  return true;
}

function finishBox(rgba, W, out, mk, orig, pl, b, cw, ch, x0, y0) {
  {
    if (orig) {
      // vùng đã học từ nét tô: chỉ giữ chỗ ảnh thật SÁNG + TRẮNG hơn nền AI dựng (lớp phủ trắng của watermark),
      // tính trung bình 3×3, bỏ đốm lẻ; chỗ sạch hoặc tối hơn giữ nguyên ảnh thật
      const lift = new Float32Array(cw * ch);
      for (let i = 0; i < cw * ch; i++) {
        if (!mk[i]) continue;
        let lo = 9, s = 0;
        for (let c = 0; c < 3; c++) { const bg = out[i * 4 + c], a = (orig[i * 4 + c] - bg) / (256 - bg); lo = Math.min(lo, a); s += a; }
        lift[i] = lo > -0.01 ? s / 3 : 0;
      }
      const Ls = blur3(lift, cw, ch);
      // so hình vết hiện tại với TỪNG kiểu vết đã học (cho lệch tối đa 2px), lấy kiểu giống nhất —
      // không giống kiểu nào (vân đá, ron gạch…) → giữ nguyên ảnh
      const best = bestPattern(Ls, mk, cw, ch, x0, y0, pl);
      if (b.dbg) b.dbg.push({ ncc: +best.ncc.toFixed(2), k: +(best.k || 0).toFixed(2), dx: best.dx, dy: best.dy, n: pl?.list.length || 0 });
      // không thấy vết giống hình đã học → giữ nguyên ảnh. Hình hơi khác (nền nhiễu) nhưng ĐỘ ĐẬM khớp đúng vết đã học → vẫn tin
      const ok = best.ncc >= 0.45 ? best.k > 0.25 : best.ncc >= 0.38 && best.k >= 0.5 && best.k <= 1.6;
      if (!ok) return false;
      const P = best.P;
      // chỉ vẽ lại đúng hình vết (nới 2px), và chỉ chỗ ảnh thật còn sáng hơn nền
      const keep = new Uint8Array(cw * ch);
      let nk = 0;
      for (let y = 3; y < ch - 3; y++) for (let x = 3; x < cw - 3; x++) {
        const i = y * cw + x; if (!mk[i]) continue;
        if (P[(y - best.dy) * cw + x - best.dx] > 0 && Ls[i] > 0.01) { keep[i] = 1; nk++; }
      }
      if (nk < 6) return false;
      // nới 2px cho kín mép vết; chỉ trong vùng đã học
      let kk = keep;
      for (let it = 0; it < 3; it++) { const nx = kk.slice(); for (let y = 1; y < ch - 1; y++) for (let x = 1; x < cw - 1; x++) { const i = y * cw + x; if (!kk[i] && mk[i] && (kk[i - 1] || kk[i + 1] || kk[i - cw] || kk[i + cw])) nx[i] = 1; } kk = nx; }
      mk.set(kk);
    }
    // chỉ dán lại phần quanh vùng của logo này (vùng + viền 8px), phần còn lại của mảnh giữ nguyên
    let near = new Uint8Array(cw * ch); near.set(mk);
    for (let it = 0; it < (orig ? 1 : 8); it++) { const nx = near.slice(); for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const i = y * cw + x; if (near[i]) continue; if ((x > 0 && near[i - 1]) || (x < cw - 1 && near[i + 1]) || (y > 0 && near[i - cw]) || (y < ch - 1 && near[i + cw])) nx[i] = 1; } near = nx; }
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const i = y * cw + x; if (!near[i]) continue;
      const d = ((y0 + y) * W + x0 + x) * 4; rgba[d] = out[i * 4]; rgba[d + 1] = out[i * 4 + 1]; rgba[d + 2] = out[i * 4 + 2];
    }
  }
  return true;
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'ai-done') { const r = aiWait.get(msg.key); aiWait.delete(msg.key); r?.(msg.buf || null); return; }
  try {
    if (msg.type === 'models') {
      models = msg.models.map(prepareModel);
      self.postMessage({ type: 'ready' });
      return;
    }
    if (msg.type === 'process') {
      const t0 = performance.now();
      const tm = {}; let tq = t0; const lap = (k) => { const n = performance.now(); tm[k] = Math.round(n - tq); tq = n; };
      const { cv, ctx, id } = await decode(msg.buf, msg.mime);
      const W = id.width, H = id.height;
      const before = new OffscreenCanvas(W, H);
      before.getContext('2d').putImageData(id, 0, 0);
      const use = msg.logoIds ? models.filter((m) => msg.logoIds.includes(m.id)) : models;
      const st = { ...(msg.settings || {}) };
      if (st.ai) st.aiMask = new Uint8Array(W * H);
      const id0 = id.data.slice();
      lap('decode');
      const inst = processImage(id.data, W, H, use, st);
      lap('detect');
      let ai = false;
      if (st.ai && st.aiBoxes?.length) ai = await aiRefine(id.data, W, H, st.aiMask, st.aiBoxes, st.aiPat);
      // AI không chạy được → làm lại bước chép texture cho các huy hiệu đã lấp tạm
      if (!ai && st.pmPending) for (const p of st.pmPending) inpaintPatch(id.data, W, H, p.fill, p.opts);
      // vết đã học quanh logo: có vết giống hình đã học không (để xem lại khi cần)
      const vb = (st.aiBoxes || []).filter((b) => b.verify && b.dbg?.length);
      if (vb.length && inst[0]) inst[0].halo = vb.map((b) => b.dbg[0]);
      lap('ai');
      ctx.putImageData(id, 0, 0);
      const type = outType(msg.mime, msg.settings?.format);
      const orig = new Uint8Array(msg.buf);
      // kiểm tra: chỉ vùng logo bị đổi, phần còn lại giữ nguyên từng điểm ảnh
      let changed = 0; const d0 = id0;
      for (let i = 0; i < W * H; i++) { const p = i * 4; if (d0[p] !== id.data[p] || d0[p + 1] !== id.data[p + 1] || d0[p + 2] !== id.data[p + 2] || d0[p + 3] !== id.data[p + 3]) changed++; }
      const quality = { changedPct: +(100 * changed / (W * H)).toFixed(3), notes: [] };
      let blob, outMime = type;
      if (changed === 0) {
        // không đổi điểm ảnh nào (không có logo) → trả lại ĐÚNG file gốc từng byte, không lưu lại lần nào
        blob = new Blob([orig], { type: msg.mime }); outMime = msg.mime;
      } else if (type === 'image/png') {
        // PNG: tự mã hoá từ đúng điểm ảnh gốc (không qua canvas), kèm hồ sơ màu/DPI/EXIF của file gốc
        blob = new Blob([await encodePng(id.data, W, H, isPng(orig) ? orig : null)], { type });
        const pi = pngInfo(orig); if (pi?.depth === 16) quality.notes.push('ảnh gốc 16-bit → lưu 8-bit');
      } else {
        const b = await cv.convertToBlob({ type, quality: msg.settings?.quality ?? 1 });
        blob = new Blob([copyMeta(orig, new Uint8Array(await b.arrayBuffer()), W, H)], { type });
      }
      lap('encode');
      let zoomBox = null;
      if (inst.length) {
        const b = inst[0].box, p = Math.round(Math.max(b.w, b.h) * 0.25);
        zoomBox = { x: Math.max(0, b.x - p), y: Math.max(0, b.y - p) };
        zoomBox.w = Math.min(W, b.x + b.w + p) - zoomBox.x; zoomBox.h = Math.min(H, b.y + b.h + p) - zoomBox.y;
      }
      const res = {
        type: 'done', id: msg.id, blob, mime: outMime, W, H, instances: inst, ai, quality, tm,
        tBefore: await thumb(before, 360), tAfter: await thumb(cv, 360),
        zBefore: zoomBox ? await thumb(before, 480, zoomBox) : null,
        zAfter: zoomBox ? await thumb(cv, 480, zoomBox) : null,
        ms: (lap('thumb'), Math.round(performance.now() - t0)),
      };
      self.postMessage(res);
      return;
    }
    if (msg.type === 'inpaint') {
      const rgba = new Uint8ClampedArray(msg.buf);
      inpaintPatch(rgba, msg.w, msg.h, new Uint8Array(msg.mask), { patch: msg.patch || 7 });
      self.postMessage({ type: 'inpainted', id: msg.id, buf: rgba.buffer }, [rgba.buffer]);
      return;
    }
    if (msg.type === 'region') {
      // áp dụng thư viện logo trong vùng người dùng khoanh
      const rgba = new Uint8ClampedArray(msg.buf);
      const use = msg.logoIds ? models.filter((m) => msg.logoIds.includes(m.id)) : models;
      const inst = processImage(rgba, msg.w, msg.h, use.map((m) => ({ ...m, maxInst: 1 })), { roiOverride: msg.roi, minScoreOverride: 0.05, edge: msg.edge || 0, gainMode: msg.gainMode });
      self.postMessage({ type: 'region-done', id: msg.id, buf: rgba.buffer, instances: inst }, [rgba.buffer]);
      return;
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, error: String(err && err.message || err) });
  }
};
