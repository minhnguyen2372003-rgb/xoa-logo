// lama.js — vẽ lại bằng AI (mô hình LaMa chạy ngay trong trình duyệt, miễn phí, không gửi ảnh đi đâu)
// Tải mô hình 1 lần (~200MB) rồi lưu bộ nhớ đệm trên thiết bị.
import { resample, maskBBox, dilate } from './imageops.js';

const ORT_VER = '1.20.1';
// bản có WebGPU: chạy mô hình trên card đồ hoạ (nhanh hơn CPU hàng chục lần); máy không có thì tự lùi về CPU
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VER}/dist/`;
export const DEFAULT_MODEL_URL = 'https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx';
const SIZE = 512;
let session = null, loading = null, backend = '';
export const lamaBackend = () => backend;

// chạy được cả trong luồng nền (worker không có document): tải mã rồi chạy trực tiếp
async function loadScript(src) {
  if (typeof document === 'undefined') { const r = await fetch(src); if (!r.ok) throw new Error('Không tải được ' + src); (0, eval)(await r.text() + '\n;if (typeof ort !== "undefined") self.ort = ort;'); return; }
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('Không tải được ' + src));
    document.head.appendChild(s);
  });
}

async function fetchCached(url, onProgress) {
  const cache = 'caches' in self ? await caches.open('xoa-logo-models') : null;
  if (cache) {
    const hit = await cache.match(url);
    if (hit) { onProgress?.(1, 'Đã có mô hình trong máy'); return new Uint8Array(await hit.arrayBuffer()); }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error('Tải mô hình thất bại: HTTP ' + r.status);
  const total = +r.headers.get('content-length') || 0;
  const reader = r.body.getReader();
  const parts = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    onProgress?.(total ? got / total : 0, `Đang tải mô hình AI ${(got / 1048576).toFixed(0)}${total ? '/' + (total / 1048576).toFixed(0) : ''} MB`);
  }
  const buf = new Uint8Array(got); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  if (cache) { try { await cache.put(url, new Response(buf)); } catch { /* bộ nhớ đầy: bỏ qua */ } }
  return buf;
}

export function lamaReady() { return !!session; }

export async function loadLama(url = DEFAULT_MODEL_URL, onProgress) {
  if (session) return session;
  if (loading) return loading;
  loading = (async () => {
    // (mô hình LaMa dùng phép FFT mà bản WebGPU của onnxruntime chưa chạy được → dùng CPU nhiều luồng)
    if (!self.ort) await loadScript(ORT_BASE + 'ort.min.js');
    self.ort.env.wasm.wasmPaths = ORT_BASE;
    // trang ở chế độ "cách ly" (service worker / máy chủ đặt header COOP+COEP) → chạy nhiều luồng, nhanh hơn ~3 lần
    const cores = navigator.hardwareConcurrency || 2;
    self.ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(cores - 1, Number(self.__lamaThreads) || 8)) : 1;
    // chạy trong luồng nền riêng → trang không bị đứng khi AI đang vẽ
    self.ort.env.wasm.proxy = !!self.crossOriginIsolated && typeof document !== 'undefined';
    const buf = await fetchCached(url, onProgress);
    onProgress?.(1, 'Đang khởi động mô hình…');
    session = await self.ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
    backend = self.crossOriginIsolated ? `cpu×${self.ort.env.wasm.numThreads}` : 'cpu×1';
    return session;
  })();
  try { return await loading; } finally { loading = null; }
}

async function runRaw(imgT, mT) {
  const ort = self.ort;
  const [nImg, nMask] = session.inputNames;
  const out = await session.run({ [nImg]: new ort.Tensor('float32', imgT, [1, 3, SIZE, SIZE]), [nMask]: new ort.Tensor('float32', mT, [1, 1, SIZE, SIZE]) });
  const data = out[session.outputNames[0]].data;
  let mx = 0; for (let i = 0; i < 2000; i++) mx = Math.max(mx, data[i * 37 % data.length]);
  return { data, k: mx > 2 ? 1 : 255 };
}

// VẼ 4 VÙNG CÙNG LÚC: mô hình chỉ nhận khung 512×512 → ghép tối đa 4 mảnh 256×256 (mỗi mảnh quanh 1 huy hiệu)
// vào 1 khung, chạy 1 lần → nhanh gấp ~4 lần, và giữ đúng độ phân giải gốc (không phóng to mảnh nhỏ).
// tiles: [{ rgba (Uint8ClampedArray w*h*4, sửa trực tiếp), mask (Uint8Array w*h), w, h }] với w,h ≤ 256
export const TILE = SIZE / 2;
export async function lamaInpaintTiles(tiles) {
  if (!session) throw new Error('Chưa tải mô hình AI');
  const n = SIZE * SIZE, imgT = new Float32Array(3 * n).fill(0.5), mT = new Float32Array(n);
  const mds = tiles.map((t) => dilate(t.mask, t.w, t.h, 3));
  tiles.forEach((t, k) => {
    const ox = (k % 2) * TILE, oy = (k >> 1) * TILE;
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
      // mảnh nhỏ hơn 256 → lặp gương cho kín ô (không để lộ nền xám giả)
      const sx = x < t.w ? x : Math.max(0, 2 * t.w - 1 - x), sy = y < t.h ? y : Math.max(0, 2 * t.h - 1 - y);
      const si = sy * t.w + sx, di = (oy + y) * SIZE + ox + x;
      for (let c = 0; c < 3; c++) imgT[c * n + di] = t.rgba[si * 4 + c] / 255;
      mT[di] = x < t.w && y < t.h && mds[k][si] ? 1 : 0;
    }
  });
  const { data, k: sc } = await runRaw(imgT, mT);
  tiles.forEach((t, k) => {
    const ox = (k % 2) * TILE, oy = (k >> 1) * TILE, md = mds[k];
    for (let y = 0; y < t.h; y++) for (let x = 0; x < t.w; x++) {
      const si = y * t.w + x; if (!md[si]) continue;
      const di = (oy + y) * SIZE + ox + x, blend = t.mask[si] ? 1 : 0.5;
      for (let c = 0; c < 3; c++) t.rgba[si * 4 + c] = Math.max(0, Math.min(255, Math.round(blend * data[c * n + di] * sc + (1 - blend) * t.rgba[si * 4 + c])));
    }
  });
}

// rgba: Uint8ClampedArray W*H*4 (sửa trực tiếp), mask: Uint8Array W*H
export async function lamaInpaint(rgba, W, H, mask) {
  if (!session) throw new Error('Chưa tải mô hình AI');
  const bb = maskBBox(mask, W, H);
  if (!bb) return;
  const bw = bb.x1 - bb.x0, bh = bb.y1 - bb.y0;
  let side = Math.max(256, Math.round(Math.max(bw, bh) * 2.2));
  side = Math.min(side, Math.max(W, H));
  const cx = (bb.x0 + bb.x1) / 2, cy = (bb.y0 + bb.y1) / 2;
  const cw = Math.min(W, side), ch = Math.min(H, side);
  const x0 = Math.max(0, Math.min(W - cw, Math.round(cx - cw / 2))), y0 = Math.max(0, Math.min(H - ch, Math.round(cy - ch / 2)));
  const crop = new Float32Array(cw * ch * 3), mcrop = new Float32Array(cw * ch);
  const md = dilate(mask, W, H, 3);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const si = (y0 + y) * W + x0 + x, di = y * cw + x;
    for (let c = 0; c < 3; c++) crop[di * 3 + c] = rgba[si * 4 + c];
    mcrop[di] = md[si] ? 1 : 0;
  }
  const img512 = resample(crop, cw, ch, SIZE, SIZE, 3);
  const m512 = resample(mcrop, cw, ch, SIZE, SIZE, 1);
  const n = SIZE * SIZE;
  const imgT = new Float32Array(3 * n), mT = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) imgT[c * n + i] = img512[i * 3 + c] / 255;
    mT[i] = m512[i] > 0.01 ? 1 : 0;
  }
  const ort = self.ort;
  const [nImg, nMask] = session.inputNames;
  const feeds = { [nImg]: new ort.Tensor('float32', imgT, [1, 3, SIZE, SIZE]), [nMask]: new ort.Tensor('float32', mT, [1, 1, SIZE, SIZE]) };
  const out = await session.run(feeds);
  const data = out[session.outputNames[0]].data;
  let mx = 0; for (let i = 0; i < 2000; i++) mx = Math.max(mx, data[i * 37 % data.length]);
  const k = mx > 2 ? 1 : 255;
  const res512 = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) res512[i * 3 + c] = data[c * n + i] * k;
  const back = resample(res512, SIZE, SIZE, cw, ch, 3);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const si = (y0 + y) * W + x0 + x;
    if (!md[si]) continue;
    const blend = mask[si] ? 1 : 0.5;
    for (let c = 0; c < 3; c++) {
      const v = back[(y * cw + x) * 3 + c];
      rgba[si * 4 + c] = Math.max(0, Math.min(255, Math.round(blend * v + (1 - blend) * rgba[si * 4 + c])));
    }
  }
}
