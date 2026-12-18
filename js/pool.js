// pool.js — nhóm luồng xử lý ảnh chạy nền + hàng đợi AI LaMa vẽ lại (dùng chung cho web và bộ ảnh chuẩn kiểm tra)
import { lamaInpaint, lamaInpaintTiles, lamaReady, TILE } from './lama.js';

const base = new URL('.', import.meta.url);
export const aiStat = { count: 0 };

const pools = [];
// số luồng còn đang dò logo (có thể sắp gửi thêm mảnh cho AI) — không tính luồng đang chờ AI vẽ xong
const producing = () => pools.reduce((s, p) => s + p.workers.filter((w) => w.job && !w.aiWait).length, 0);

export class Pool {
  constructor(n) {
    this.workers = []; this.idle = []; this.queue = []; pools.push(this);
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('worker.js', base), { type: 'module' });
      w.onmessage = (e) => this.done(w, e.data);
      w.onerror = (e) => { const j = w.job; w.job = null; this.idle.push(w); j?.rej(new Error(e.message || 'Lỗi worker')); this.pump(); };
      this.workers.push(w); this.idle.push(w);
    }
  }
  setModels(models) { for (const w of this.workers) w.postMessage({ type: 'models', models }); }
  run(msg, transfer = []) { return new Promise((res, rej) => { this.queue.push({ msg, transfer, res, rej }); this.pump(); }); }
  pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop(), j = this.queue.shift();
      w.job = j; w.postMessage(j.msg, j.transfer);
    }
  }
  done(w, d) {
    if (d.type === 'ready') return;
    // worker nhờ AI (LaMa, chạy ở trang chính) vẽ lại 1 vùng huy hiệu, rồi tự làm tiếp
    if (d.type === 'ai') {
      w.aiWait = (w.aiWait || 0) + 1;
      aiRedraw(d).then((buf) => { w.aiWait--; w.postMessage({ type: 'ai-done', key: d.key, buf }, buf ? [buf] : []); });
      return;
    }
    const j = w.job; w.job = null; this.idle.push(w);
    if (j) { if (d.type === 'error') j.rej(new Error(d.error)); else j.res(d); }
    this.pump();
  }
}

// AI LaMa vẽ lại vùng huy hiệu. Mỗi vùng là 1 mảnh nhỏ quanh huy hiệu; mảnh nhỏ (≤256px) được GHÉP 4 MẢNH / 1 LẦN CHẠY.
// Máy nhiều lõi CPU → chạy 2–3 "bộ AI" song song (bộ chính ở trang + bộ phụ ở luồng nền), cùng mô hình, cùng cách vẽ,
// chia đều lõi CPU cho các bộ → cả lô nhanh hơn mà kết quả vẽ lại vẫn như cũ.
const cores = navigator.hardwareConcurrency || 4;
export const aiPlan = (() => {
  const want = Number(self.__aiEngines) || (cores >= 20 ? 3 : cores >= 12 ? 2 : 1);
  const engines = Math.max(1, Math.min(4, want));
  return { engines, threads: Math.max(1, Math.min(8, Math.floor((cores - 1) / engines))) };
})();
self.__lamaThreads ||= aiPlan.threads; // bộ AI chính (lama.js) đọc số luồng này khi nạp

const aiQ = [];
const engines = [{ name: 'chính', busy: false, ready: true, run: mainRun }];
let extraStarted = false;
function aiRedraw(d) {
  return new Promise((res) => { aiQ.push({ d, res }); aiPump(); });
}
async function mainRun(tiles, single) {
  if (single) await lamaInpaint(tiles[0].rgba, tiles[0].w, tiles[0].h, tiles[0].mask);
  else await lamaInpaintTiles(tiles);
}
// bộ AI phụ: chỉ khởi động khi bộ chính đã sẵn sàng (mô hình đã nằm trong máy → bộ phụ đọc lại, không tải mạng lần 2)
function startExtraEngines() {
  if (extraStarted || aiPlan.engines < 2 || !lamaReady() || !self.crossOriginIsolated) return;
  extraStarted = true;
  for (let i = 1; i < aiPlan.engines; i++) {
    const w = new Worker(new URL('lama-worker.js', base), { type: 'module' });
    const eng = { name: 'phụ ' + i, busy: false, ready: false, wait: new Map(), key: 0 };
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') { eng.ready = true; aiPump(); return; }
      const cb = eng.wait.get(m.key); eng.wait.delete(m.key);
      if (m.type === 'error' && !eng.ready) { engines.splice(engines.indexOf(eng), 1); return; }
      cb?.(m);
    };
    w.onerror = () => { const k = engines.indexOf(eng); if (k > 0) engines.splice(k, 1); for (const cb of eng.wait.values()) cb({ type: 'error' }); eng.wait.clear(); };
    eng.run = (tiles, single) => new Promise((res, rej) => {
      const key = ++eng.key;
      eng.wait.set(key, (m) => {
        if (m.type !== 'done') return rej(new Error(m.error || 'Bộ AI phụ lỗi'));
        m.bufs.forEach((b, i) => { tiles[i].rgba = new Uint8ClampedArray(b); });
        res();
      });
      const bufs = tiles.map((t) => t.rgba.buffer);
      w.postMessage({ type: 'run', key, single, tiles: tiles.map((t) => ({ buf: t.rgba.buffer, mask: t.mask.buffer, w: t.w, h: t.h })) }, bufs);
    });
    engines.push(eng);
    w.postMessage({ type: 'init', threads: aiPlan.threads });
  }
}
function aiPump() {
  startExtraEngines();
  for (const eng of engines) if (eng.ready && !eng.busy && aiQ.length) runOn(eng);
}
async function runOn(eng) {
  eng.busy = true;
  try {
    // chờ các luồng khác kịp gửi mảnh → ghép đủ 4 (mỗi lượt AI tốn gần như nhau dù 1 hay 4 mảnh).
    // Không còn luồng nào đang dò logo → chạy luôn, khỏi chờ.
    if (aiQ.length < 4) await new Promise((r) => setTimeout(r, 300));
    for (let t = 0; t < 40 && aiQ.length < 4 && producing() > 0; t++) await new Promise((r) => setTimeout(r, 50));
    if (!aiQ.length) return;
    const first = aiQ[0];
    let jobs;
    if (first.d.w <= TILE && first.d.h <= TILE) {
      jobs = []; for (let i = 0; i < aiQ.length && jobs.length < 4;) { const q = aiQ[i]; if (q.d.w <= TILE && q.d.h <= TILE) { jobs.push(q); aiQ.splice(i, 1); } else i++; }
    } else jobs = [aiQ.shift()];
    const single = jobs.length === 1 && (jobs[0].d.w > TILE || jobs[0].d.h > TILE);
    const mk = () => jobs.map((q) => ({ rgba: new Uint8ClampedArray(q.d.buf.slice(0)), mask: new Uint8Array(q.d.mask.slice(0)), w: q.d.w, h: q.d.h }));
    try {
      if (!lamaReady()) throw new Error('AI chưa sẵn sàng');
      const t0 = performance.now();
      let tiles = mk();
      try { await eng.run(tiles, single); } catch (err) {
        if (eng.run === mainRun) throw err;
        console.warn('Bộ AI phụ lỗi → chạy lại bằng bộ chính', err);
        tiles = mk(); await mainRun(tiles, single);
      }
      aiStat.count += jobs.length;
      (self.__aiLog ||= []).push(`${eng.name}: ${jobs.length}×${jobs.map((q) => q.d.w + 'x' + q.d.h).join(',')} ${Math.round(performance.now() - t0)}ms`);
      jobs.forEach((q, i) => q.res(tiles[i].rgba.buffer));
    } catch (err) {
      console.warn('AI vẽ lại lỗi, giữ kết quả chép texture', err);
      jobs.forEach((q) => q.res(null));
    }
  } finally { eng.busy = false; aiPump(); }
}
export const nThreads = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
// luồng đang chờ AI vẽ xong thì gần như không dùng CPU → có nhiều bộ AI thì mở thêm vài luồng dò logo cho AI luôn đủ việc
export const poolSize = nThreads + (aiPlan.engines >= 2 ? 2 * aiPlan.engines : 0);
