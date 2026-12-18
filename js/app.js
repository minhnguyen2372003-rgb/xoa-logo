// app.js — giao diện
import { allLogos, saveLogo, deleteLogo, exportLibrary, exportLearning, mergeLearned, isAdmin, localLogos } from './store.js';
import { ADMIN_HASH, BRAND } from './config.js';
import { learnLogo, learnFromPng, relearnFromCrops, packModel, logoFromPlainBg } from './learn.js';
import { prepareModel, removeInstance, inpaintPatch, anchorRule } from './imageops.js';

// "📐 Quy luật vị trí": web tự suy ra chỗ đặt logo cho mọi cỡ ảnh từ các cỡ ảnh đã nhớ
function ruleText(m) {
  let r = null;
  try { r = anchorRule(m); } catch { r = null; }
  if (!r) return Object.keys(m.anchors || {}).length === 1
    ? '<div class="small muted">📐 Gặp thêm 1 cỡ ảnh nữa là web tự suy ra vị trí logo cho mọi cỡ ảnh</div>' : '';
  const g = r.groups.map((x) => (x.kind === 'px' ? 'logo cùng cỡ pixel, cách góc dưới-phải cố định' : 'logo co giãn theo bề ngang ảnh'));
  const txt = r.groups.length > 1 ? `2 kiểu đóng dấu: ${g[0]} / ${g[1]}` : g[0];
  return `<div class="small learned">📐 Đã học quy luật vị trí → tự xóa được cả cỡ ảnh chưa gặp <span class="muted">(${txt})</span></div>`
    + (r.outlier ? `<div class="small warn">⚠ Vị trí đã nhớ cho cỡ ${r.outlier} lệch hẳn quy luật (có thể do lần khoanh tay nhầm chỗ) — web đang dùng quy luật thay cho vị trí này. <button class="btn sm ghost clr-outlier" data-k="${r.outlier}">quên riêng cỡ ${r.outlier}</button></div>` : '');
}
import { loadLama, lamaInpaint, lamaInpaintTiles, lamaReady, TILE } from './lama.js';
import { encodePng, copyMeta, isPng } from './fileio.js';
import { learnFromBrush, learnFromRegion, learnReject, learnAnchors, learnApprove, undoLast, canUndo, statsText } from './feedback.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const ROI = {
  br: { label: 'Góc dưới phải', r: { x0: 0.5, y0: 0.5, x1: 1, y1: 1 } },
  bl: { label: 'Góc dưới trái', r: { x0: 0, y0: 0.5, x1: 0.5, y1: 1 } },
  tr: { label: 'Góc trên phải', r: { x0: 0.5, y0: 0, x1: 1, y1: 0.5 } },
  tl: { label: 'Góc trên trái', r: { x0: 0, y0: 0, x1: 0.5, y1: 0.5 } },
  bottom: { label: 'Dải dưới', r: { x0: 0, y0: 0.55, x1: 1, y1: 1 } },
  center: { label: 'Giữa ảnh', r: { x0: 0.2, y0: 0.2, x1: 0.8, y1: 0.8 } },
  full: { label: 'Toàn ảnh', r: { x0: 0, y0: 0, x1: 1, y1: 1 } },
};
const MAX_LEARN_SIDE = 2000;
// vùng quét: preset, hoặc vùng "tùy chỉnh" mà web đã tự nới ra từ các lần sửa
const roiOf = (preset, logo) => (ROI[preset] ? ROI[preset].r : (logo?.roi || ROI.br.r));

const state = {
  logos: [], results: [], running: false,
  set: loadSettings(),
};

function loadSettings() {
  const def = { autoRun: '1', aiFill: '1', roiMode: 'logo',fallbackFull: '1', edge: '2', gainMode: 'fixed', format: 'same', quality: '1', filter: 'all', view: 'zoom', tool: 'brush', engine: 'fast', disabled: [] };
  try { return { ...def, ...JSON.parse(localStorage.getItem('xoa-logo-settings') || '{}') }; } catch { return def; }
}
function saveSettings() { try { localStorage.setItem('xoa-logo-settings', JSON.stringify(state.set)); } catch { /* bỏ qua */ } }

function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------- Segmented buttons ----------
function bindSeg(name, onChange, initial) {
  const el = $(`.seg[data-name="${name}"]`);
  if (!el) return;
  const setOn = (v) => el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  if (initial != null) setOn(String(initial));
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    setOn(b.dataset.v); onChange(b.dataset.v);
  });
  return { get: () => el.querySelector('button.on')?.dataset.v, set: setOn };
}

// ---------- Tabs ----------
$$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
function showTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'editor') setTimeout(fitEditor, 0);
}

// ---------- Worker pool ----------
class Pool {
  constructor(n) {
    this.workers = []; this.idle = []; this.queue = [];
    for (let i = 0; i < n; i++) {
      const w = new Worker('js/worker.js', { type: 'module' });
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
      aiRedraw(d).then((buf) => w.postMessage({ type: 'ai-done', key: d.key, buf }, buf ? [buf] : []));
      return;
    }
    const j = w.job; w.job = null; this.idle.push(w);
    if (j) { if (d.type === 'error') j.rej(new Error(d.error)); else j.res(d); }
    this.pump();
  }
}
// AI LaMa vẽ lại vùng huy hiệu: lần lượt từng vùng (1 mô hình dùng chung), mỗi vùng chỉ là 1 mảnh nhỏ quanh huy hiệu
// Hàng đợi: mảnh nhỏ (≤256px) được GHÉP 4 MẢNH / 1 LẦN CHẠY (nhanh ~4 lần); mảnh lớn chạy riêng.
let aiCount = 0, aiBusy = false;
const aiQ = [];
function aiRedraw(d) {
  return new Promise((res) => { aiQ.push({ d, res }); aiPump(); });
}
async function aiPump() {
  if (aiBusy || !aiQ.length) return;
  aiBusy = true;
  try {
    // chờ rất ngắn để các luồng khác kịp gửi mảnh → ghép đủ 4
    if (aiQ.length < 4) await new Promise((r) => setTimeout(r, 300));
    const first = aiQ[0];
    let jobs;
    if (first.d.w <= TILE && first.d.h <= TILE) {
      jobs = []; for (let i = 0; i < aiQ.length && jobs.length < 4;) { const q = aiQ[i]; if (q.d.w <= TILE && q.d.h <= TILE) { jobs.push(q); aiQ.splice(i, 1); } else i++; }
    } else jobs = [aiQ.shift()];
    try {
      if (!lamaReady()) throw new Error('AI chưa sẵn sàng');
      const tiles = jobs.map((q) => ({ rgba: new Uint8ClampedArray(q.d.buf), mask: new Uint8Array(q.d.mask), w: q.d.w, h: q.d.h }));
      const t0 = performance.now();
      if (jobs.length === 1 && (jobs[0].d.w > TILE || jobs[0].d.h > TILE)) await lamaInpaint(tiles[0].rgba, tiles[0].w, tiles[0].h, tiles[0].mask);
      else await lamaInpaintTiles(tiles);
      aiCount += jobs.length;
      (self.__aiLog ||= []).push(`${jobs.length}×${jobs.map((q) => q.d.w + 'x' + q.d.h).join(',')} ${Math.round(performance.now() - t0)}ms`);
      jobs.forEach((q, i) => q.res(tiles[i].rgba.buffer));
    } catch (err) {
      console.warn('AI vẽ lại lỗi, giữ kết quả chép texture', err);
      jobs.forEach((q) => q.res(null));
    }
  } finally { aiBusy = false; if (aiQ.length) aiPump(); }
}
const nThreads = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 4) - 1));
const pool = new Pool(nThreads);
$('#appStatus').textContent = `${nThreads} luồng xử lý · chạy offline trên máy`;

function modelsForWorker() {
  return state.logos.map(({ samples, preview, ...m }) => m);
}
async function refreshLogos() {
  state.logos = await allLogos();
  pool.setModels(modelsForWorker());
  renderLogoList(); renderBatchLogos(); renderBackupNote();
}

// ---------- Tiện ích ảnh ----------
async function fileToImageData(file, maxSide = 0) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  let w = bmp.width, h = bmp.height;
  if (maxSide && Math.max(w, h) > maxSide) { const k = maxSide / Math.max(w, h); w = Math.round(w * k); h = Math.round(h * k); }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  const ow = bmp.width, oh = bmp.height;
  x.drawImage(bmp, 0, 0, w, h); bmp.close();
  const id = x.getImageData(0, 0, w, h);
  id.ow = ow; id.oh = oh; // kích thước gốc (để nhớ vị trí logo đúng theo ảnh gốc)
  return id;
}
function rgbToCanvas(f32, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d'); const id = x.createImageData(w, h);
  for (let i = 0; i < w * h; i++) { id.data[i * 4] = f32[i * 3]; id.data[i * 4 + 1] = f32[i * 3 + 1]; id.data[i * 4 + 2] = f32[i * 3 + 2]; id.data[i * 4 + 3] = 255; }
  x.putImageData(id, 0, 0); return c;
}
function imgToRGB(img, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data, out = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { out[i * 3] = d[i * 4]; out[i * 3 + 1] = d[i * 4 + 1]; out[i * 3 + 2] = d[i * 4 + 2]; }
  return out;
}
const loadImg = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
function shapePreview(alpha, color, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d'); const id = x.createImageData(w, h);
  const lum = 0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2];
  const show = lum > 128 ? [30, 41, 59] : [255, 255, 255]; // hiển thị tương phản để dễ nhìn
  for (let i = 0; i < w * h; i++) {
    id.data[i * 4] = show[0]; id.data[i * 4 + 1] = show[1]; id.data[i * 4 + 2] = show[2];
    id.data[i * 4 + 3] = Math.min(255, alpha[i] * 255 * 1.6);
  }
  x.putImageData(id, 0, 0); return c;
}
const uid = () => 'logo-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// ================== THƯ VIỆN ==================
function renderLogoList() {
  const el = $('#logoList');
  if (!state.logos.length) {
    el.innerHTML = '<div class="card muted">Chưa có logo nào. Bấm <b>+ Dạy logo mới</b> để bắt đầu.</div>';
    return;
  }
  el.innerHTML = '';
  for (const m of state.logos) {
    const card = document.createElement('div'); card.className = 'logo-card';
    const src = m.source === 'local' ? '<span class="badge warn">MÁY NÀY</span>' : m.source === 'web' ? '<span class="badge ok">WEB</span>' : '<span class="badge ok">WEB</span><span class="badge warn">ĐÃ SỬA</span>';
    card.innerHTML = `
      <div class="prev">${m.preview ? `<img src="${m.preview}" alt="">` : ''}</div>
      <div class="row between"><b>${escapeHtml(m.name)}</b><span>${src}</span></div>
      <div class="muted small">${m.pngAlpha ? `Từ file PNG gốc · độ mờ ${Math.round((m.opacity || 0) * 100)}% · ` : ''}${m.samples?.length || 0} ảnh mẫu · khung ${m.fw}×${m.fh}px</div>
      ${statsText(m) ? `<div class="small learned">🧠 ${statsText(m)}</div>` : ''}
      ${Object.keys(m.anchors || {}).length ? `<div class="small learned">📍 Nhớ vị trí cố định cho ${Object.keys(m.anchors).length} cỡ ảnh <span class="muted">(${Object.keys(m.anchors).slice(0, 4).join(', ')}${Object.keys(m.anchors).length > 4 ? '…' : ''})</span> <button class="btn sm ghost clr-anchor" title="Logo của bạn không cố định 1 chỗ? Bấm để quên các vị trí đã nhớ">quên</button></div>` : ''}
      ${Object.keys(m.anchors || {}).length ? `<details class="small anchor-list"><summary>Xem / quên từng cỡ ảnh</summary>${Object.entries(m.anchors).map(([k, a]) => `<div class="row gap" style="margin:3px 0">📍 <b>${k}</b><span class="muted">${a.by === 'tay' ? '✋ học từ lần khoanh tay' : `học từ ${a.n || 1} ảnh`}</span><button class="btn sm ghost clr-one" data-k="${k}">quên cỡ này</button></div>`).join('')}</details>` : ''}
      ${ruleText(m)}
      <div class="opt-label">Vùng quét${m.extraRois?.length ? ` <span class="badge">+${m.extraRois.length} điểm quét đã học</span> <button class="btn sm ghost clr-extra">xóa điểm học</button>` : ''}</div>
      <div class="seg wrap roi"></div>
      <div class="opt-label">Độ nhạy nhận diện</div>
      <div class="seg sens"><button data-v="0.22">Cao</button><button data-v="0.3">Vừa</button><button data-v="0.4">Chặt</button></div>
      <div class="row gap wrap" style="margin-top:10px">
        <button class="btn sm more">+ Học thêm ảnh</button>
        <button class="btn sm ghost rename">Đổi tên</button>
        <button class="btn sm ghost del">Xóa</button>
      </div>`;
    const roiEl = card.querySelector('.roi');
    for (const [k, v] of Object.entries(ROI)) {
      const b = document.createElement('button'); b.dataset.v = k; b.textContent = v.label;
      if ((m.roiPreset || 'br') === k) b.classList.add('on');
      roiEl.appendChild(b);
    }
    roiEl.addEventListener('click', async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      await updateLogo(m, { roiPreset: b.dataset.v, roi: ROI[b.dataset.v].r });
    });
    const sens = card.querySelector('.sens');
    const cur = String(m.minScore ?? 0.3);
    sens.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === cur));
    sens.addEventListener('click', async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const v = +b.dataset.v; await updateLogo(m, { minScore: v, flagScore: v + 0.2 });
    });
    card.querySelector('.more').onclick = () => openLearn(m);
    const clr = card.querySelector('.clr-extra');
    if (clr) clr.onclick = () => updateLogo(m, { extraRois: [] });
    const ca = card.querySelector('.clr-anchor');
    if (ca) ca.onclick = () => updateLogo(m, { anchors: {} });
    const co = card.querySelector('.clr-outlier');
    if (co) co.onclick = () => { const a = { ...(m.anchors || {}) }; delete a[co.dataset.k]; updateLogo(m, { anchors: a }); };
    card.querySelectorAll('.clr-one').forEach((b) => b.onclick = async () => {
      if (!confirm(`Quên vị trí logo đã nhớ cho ảnh cỡ ${b.dataset.k}?\nLần sau web sẽ tự tìm lại logo ở cỡ ảnh này (và tự nhớ lại vị trí đúng).`)) return;
      const a = { ...(m.anchors || {}) }; delete a[b.dataset.k]; await updateLogo(m, { anchors: a }); toast(`Đã quên vị trí cho cỡ ${b.dataset.k}`);
    });
    card.querySelector('.rename').onclick = async () => {
      const n = prompt('Tên mới cho logo:', m.name); if (n && n.trim()) await updateLogo(m, { name: n.trim() });
    };
    card.querySelector('.del').onclick = async () => {
      if (!confirm(`Xóa logo "${m.name}" khỏi trình duyệt này?` + (m.source !== 'local' ? '\n(Logo đã đóng gói trên web sẽ vẫn còn cho tới khi bạn xuất lại thư viện và cập nhật web.)' : ''))) return;
      await deleteLogo(m.id); await refreshLogos(); toast('Đã xóa logo');
    };
    el.appendChild(card);
  }
}
async function updateLogo(m, patch) {
  const { source, ...rest } = m;
  await saveLogo({ ...rest, ...patch, updatedAt: Date.now() });
  await refreshLogos();
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

$('#btnExport').onclick = () => {
  if (!state.logos.length) return toast('Thư viện đang trống');
  const blob = new Blob([exportLibrary(state.logos)], { type: 'application/json' });
  download(blob, 'library.json');
  localStorage.setItem('xl-lastExport', String(Date.now()));
  renderBackupNote();
  toast('Đã xuất library.json — chép file này vào thư mục library/ của web rồi cập nhật web để mọi máy dùng chung.', 6000);
};
// NHẮC SAO LƯU: những gì web học thêm chỉ nằm trong trình duyệt máy này → xoá dữ liệu trình duyệt là mất
function renderBackupNote() {
  let el = $('#backupNote');
  if (!el) { el = document.createElement('div'); el.id = 'backupNote'; $('#btnExport').closest('.btns').after(el); }
  const last = +localStorage.getItem('xl-lastExport') || 0;
  const pend = state.logos.filter((m) => m.source !== 'web' && (m.updatedAt || 0) > last);
  const sb = $('#btnSendLearn');
  if (sb) { sb.textContent = pend.length ? `📤 Gửi dữ liệu học (${pend.length} logo có học mới)` : '📤 Gửi dữ liệu học'; sb.classList.toggle('primary', !!pend.length); }
  if (!pend.length) { el.className = 'hidden'; el.innerHTML = ''; return; }
  const days = last ? Math.floor((Date.now() - last) / 864e5) : null;
  el.className = 'small warn backup-note';
  el.innerHTML = `💾 Web đã học thêm ở <b>${pend.length} logo</b> (${pend.map((m) => escapeHtml(m.name)).join(', ')}) ${last ? `kể từ lần xuất cách đây ${days ? days + ' ngày' : 'hôm nay'}` : 'mà chưa từng sao lưu'} — những gì đã học chỉ nằm trong trình duyệt máy này. <button class="btn sm primary" id="btnBackupNow">Sao lưu ngay</button>`;
  $('#btnBackupNow').onclick = () => $('#btnExport').click();
}
$('#inpImport').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    let n = 0;
    if (j.type === 'learning') {
      // dữ liệu học gửi về từ máy thường → GỘP THÊM vào logo gốc (không thay hình logo, không đổi ngưỡng)
      const mine = await localLogos();
      for (const x of j.logos || []) {
        const cur = state.logos.find((m) => m.id === x.id); if (!cur) continue;
        const base = mine.find((m) => m.id === x.id) || (({ source, ...r }) => r)(cur);
        await saveLogo({ ...mergeLearned(base, x), updatedAt: Date.now() }); n++;
      }
      await refreshLogos(); toast(n ? `Đã gộp dữ liệu học của ${n} logo. Nhớ "Xuất thư viện" rồi cập nhật web để mọi máy nhận.` : 'File không có logo nào trùng với thư viện', 7000);
    } else {
      for (const m of j.logos || []) { const { source, baseAt, ...rest } = m; await saveLogo({ ...rest, updatedAt: Date.now() }); n++; }
      await refreshLogos(); toast(`Đã nhập ${n} logo`);
    }
  } catch (err) { toast('File không hợp lệ: ' + err.message); }
  e.target.value = '';
};
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- Dạy logo ----------
const L = { samples: [], cur: 0, editing: null, result: null, exclude: new Set(), color: 'auto', multi: '0', roi: 'br', maxInst: '2', drag: null };
const segLearnColor = bindSeg('learnColor', (v) => (L.color = v));
const segLearnMulti = bindSeg('learnMulti', (v) => (L.multi = v));
const segLearnMax = bindSeg('learnMaxInst', (v) => (L.maxInst = v));
(() => {
  const el = $('.seg[data-name="learnRoi"]');
  for (const [k, v] of Object.entries(ROI)) { const b = document.createElement('button'); b.dataset.v = k; b.textContent = v.label; if (k === 'br') b.classList.add('on'); el.appendChild(b); }
})();
const segLearnRoi = bindSeg('learnRoi', (v) => (L.roi = v));

$('#btnNewLogo').onclick = () => openLearn(null);
$('#btnLearnClose').onclick = () => { $('#learnPanel').classList.add('hidden'); L.samples = []; };

function openLearn(existing) {
  L.samples = []; L.cur = 0; L.editing = existing; L.result = null; L.exclude = new Set();
  $('#learnPanel').classList.remove('hidden');
  $('#learnResult').classList.add('hidden');
  $('#learnTitle').textContent = existing ? `Học thêm ảnh cho "${existing.name}"` : 'Dạy logo mới';
  $('#learnName').value = existing ? existing.name : `Logo ${state.logos.length + 1}`;
  $('#learnName').disabled = !!existing;
  L.roi = existing?.roiPreset || 'br'; segLearnRoi.set(L.roi);
  L.maxInst = String(existing?.maxInst || 2); segLearnMax.set(L.maxInst);
  L.color = 'auto'; segLearnColor.set('auto'); L.multi = '0'; segLearnMulti.set('0');
  L.png = null; $('#pngPrev').innerHTML = ''; $('#pngField').classList.toggle('hidden', !!existing);
  $('#learnHint').textContent = existing
    ? `Thêm ảnh mới có logo này. AI sẽ tự tìm logo (đã có ${existing.samples?.length || 0} ảnh mẫu cũ). Có thể khoanh tay nếu AI tìm sai.`
    : 'Bước 1: thêm ảnh mẫu. Bước 2: kéo chuột khoanh sát quanh logo trên ảnh đầu tiên (ảnh có viền xanh).';
  renderLearnThumbs(); drawLearn(); updateLearnBtn();
  $('#learnPanel').scrollIntoView({ behavior: 'smooth' });
}

setupDrop($('#learnDrop'), addLearnFiles);
$('#learnFiles').onchange = (e) => { addLearnFiles([...e.target.files]); e.target.value = ''; };
async function addLearnFiles(files) {
  files = files.filter((f) => f.type.startsWith('image/'));
  const room = 40 - L.samples.length;
  if (files.length > room) toast('Tối đa 40 ảnh mẫu mỗi lần học');
  for (const f of files.slice(0, room)) {
    try {
      const id = await fileToImageData(f, MAX_LEARN_SIDE);
      L.samples.push({ name: f.name, id, url: URL.createObjectURL(f), boxes: [] });
    } catch { toast('Không đọc được ảnh ' + f.name); }
  }
  renderLearnThumbs(); drawLearn(); updateLearnBtn();
}
function renderLearnThumbs() {
  const el = $('#learnThumbs'); el.innerHTML = '';
  L.samples.forEach((s, i) => {
    const d = document.createElement('div'); d.className = 't' + (i === L.cur ? ' cur' : '');
    const nb = s.boxes.length;
    d.innerHTML = `<img src="${s.url}" alt=""><span class="x" title="Bỏ ảnh">✕</span>${nb ? `<span class="b">${nb > 1 ? `${nb} logo` : 'đã khoanh'}</span>` : ''}`;
    d.onclick = (e) => {
      if (e.target.classList.contains('x')) { URL.revokeObjectURL(s.url); L.samples.splice(i, 1); L.cur = Math.min(L.cur, L.samples.length - 1); if (L.cur < 0) L.cur = 0; renderLearnThumbs(); drawLearn(); updateLearnBtn(); return; }
      L.cur = i; renderLearnThumbs(); drawLearn();
    };
    el.appendChild(d);
  });
}
// file PNG gốc của logo (nền trong suốt) → hình dạng chính xác tuyệt đối, không cần khoanh
$('#learnPng').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const id = await fileToImageData(f);
    let transparent = 0; for (let i = 3; i < id.data.length; i += 4) if (id.data[i] < 250) transparent++;
    let note = 'không cần khoanh, chỉ cần vài ảnh mẫu để đo độ mờ';
    if (transparent < id.width * id.height * 0.05) {
      // không trong suốt → thử coi là "watermark trên nền đen/trắng trơn" (đo được độ mờ thật, chính xác nhất)
      const ex = logoFromPlainBg(id);
      if (!ex) { toast('File này không có nền trong suốt, cũng không phải nền đen/trắng trơn — hãy dùng PNG đã tách nền, hoặc ảnh logo đóng trên nền đen.', 7000); return; }
      L.png = ex;
      note = `tách từ nền ${ex.bg === 'black' ? 'đen' : 'trắng'} · độ mờ thật ${Math.round(ex.opacity * 100)}% — chỉ cần vài ảnh mẫu để đo vị trí/kích thước`;
    } else L.png = { rgba: id.data, w: id.width, h: id.height };
    const pv = document.createElement('canvas'); pv.width = L.png.w; pv.height = L.png.h;
    pv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(L.png.rgba), L.png.w, L.png.h), 0, 0);
    $('#pngPrev').innerHTML = `<img src="${pv.toDataURL()}" alt="" style="background:#475569"> <span class="small">${L.png.w}×${L.png.h}px ✓ — ${note}</span> <button class="btn sm ghost" id="pngClear">Bỏ</button>`;
    $('#pngClear').onclick = () => { L.png = null; $('#pngPrev').innerHTML = ''; updateLearnBtn(); };
    updateLearnBtn();
  } catch { toast('Không đọc được file PNG'); }
};
function updateLearnBtn() {
  const ok = L.editing || L.png ? L.samples.length > 0 : (L.samples.length > 0 && L.samples[0].boxes.length > 0);
  $('#btnLearn').disabled = !ok;
  const s = L.samples[L.cur], nb = s ? s.boxes.length : 0;
  $('#boxBar').classList.toggle('hidden', !s);
  $('#boxCount').textContent = nb ? `Ảnh này: ${nb} vùng khoanh${nb > 1 ? ' (ảnh có nhiều logo)' : ''}` : 'Ảnh này chưa khoanh — AI sẽ tự tìm';
  $('#btnBoxUndo').disabled = $('#btnBoxClear').disabled = !nb;
  if (!L.editing && !L.png && L.samples.length && !L.samples[0].boxes.length) $('#learnMsg').textContent = 'Hãy khoanh logo trên ảnh đầu tiên';
  else if (L.samples.length && L.samples.length < 3) $('#learnMsg').textContent = 'Nên thêm ít nhất 3 ảnh (tốt nhất 8+)';
  else $('#learnMsg').textContent = L.samples.length ? `${L.samples.length} ảnh mẫu` : '';
}
const lc = $('#learnCanvas'), lx = lc.getContext('2d');
function drawLearn() {
  const s = L.samples[L.cur];
  if (!s) { lc.width = 600; lc.height = 200; lx.clearRect(0, 0, 600, 200); lx.fillStyle = '#94a3b8'; lx.font = '16px system-ui'; lx.fillText('Chưa có ảnh mẫu', 230, 105); return; }
  lc.width = s.id.width; lc.height = s.id.height;
  lx.putImageData(s.id, 0, 0);
  // mọi vùng đã khoanh (đánh số) + vùng đang kéo
  const all = [...s.boxes]; if (L.drag?.box && L.drag.i === L.cur) all.push(L.drag.box);
  const lw = Math.max(2, s.id.width / 400), fs = Math.max(14, Math.round(s.id.width / 45));
  all.forEach((b, i) => {
    lx.lineWidth = lw; lx.strokeStyle = '#e4572e'; lx.setLineDash([lw * 4, lw * 2]);
    lx.strokeRect(b.x, b.y, b.w, b.h); lx.setLineDash([]);
    if (all.length > 1 || s.boxes.length) {
      const t = String(i + 1); lx.font = `bold ${fs}px system-ui`;
      const tw = lx.measureText(t).width + fs * 0.6, ty = Math.max(0, b.y - fs * 1.3);
      lx.fillStyle = '#e4572e'; lx.fillRect(b.x, ty, tw, fs * 1.25);
      lx.fillStyle = '#fff'; lx.fillText(t, b.x + fs * 0.3, ty + fs * 1.02);
    }
  });
  if (!L.editing && L.cur === 0) { lx.lineWidth = Math.max(3, s.id.width / 250); lx.strokeStyle = '#16a34a'; lx.strokeRect(0, 0, lc.width, lc.height); }
}
const canvasPt = (cv, e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left) * cv.width / r.width, y: (e.clientY - r.top) * cv.height / r.height }; };
lc.addEventListener('pointerdown', (e) => {
  if (!L.samples[L.cur]) return;
  try { lc.setPointerCapture(e.pointerId); } catch { /* bỏ qua */ }
  const p = canvasPt(lc, e); L.drag = { i: L.cur, x: p.x, y: p.y, box: null };
});
lc.addEventListener('pointermove', (e) => {
  if (!L.drag) return;
  const p = canvasPt(lc, e);
  L.drag.box = { x: Math.min(p.x, L.drag.x), y: Math.min(p.y, L.drag.y), w: Math.abs(p.x - L.drag.x), h: Math.abs(p.y - L.drag.y) };
  drawLearn();
});
lc.addEventListener('pointerup', () => {
  if (!L.drag) return;
  const b = L.drag.box; L.drag = null;
  if (b && b.w > 6 && b.h > 6) {
    const s = L.samples[L.cur];
    s.boxes.push(b); L.exclude = new Set();
    toast(s.boxes.length > 1 ? `Đã khoanh logo thứ ${s.boxes.length} trên ảnh này` : 'Đã khoanh vùng logo — ảnh có thêm logo thì khoanh tiếp');
  }
  renderLearnThumbs(); drawLearn(); updateLearnBtn();
});
$('#btnBoxUndo').onclick = () => { const s = L.samples[L.cur]; if (!s) return; s.boxes.pop(); L.exclude = new Set(); renderLearnThumbs(); drawLearn(); updateLearnBtn(); };
$('#btnBoxClear').onclick = () => { const s = L.samples[L.cur]; if (!s) return; s.boxes = []; L.exclude = new Set(); renderLearnThumbs(); drawLearn(); updateLearnBtn(); };

$('#btnLearn').onclick = () => runLearn();
$('#btnRelearn').onclick = () => runLearn();
async function runLearn() {
  $('#btnLearn').disabled = true;
  const bar = $('#learnBar'), msg = $('#learnMsg');
  try {
    let prev = null;
    if (L.editing) {
      const m = prepareModel(L.editing);
      const crops = [];
      for (const url of L.editing.samples || []) { try { crops.push(imgToRGB(await loadImg(url), m.fw, m.fh)); } catch { /* bỏ */ } }
      prev = { fw: m.fw, fh: m.fh, boxIn: m.boxIn, refW: m.refW, tmpl: m.tmpl, alphaF: m.alphaF, crops };
    }
    const color = L.color === 'white' ? [255, 255, 255] : L.color === 'black' ? [0, 0, 0] : null;
    const roiR = roiOf(L.roi, L.editing);
    const opts = {
      color, multiColor: L.multi === '1', exclude: [...L.exclude],
      roiFn: (w, h) => ({ x0: roiR.x0 * w, y0: roiR.y0 * h, x1: roiR.x1 * w, y1: roiR.y1 * h }),
    };
    // ảnh có nhiều vùng khoanh → mỗi logo là 1 mẫu học riêng (cùng ảnh)
    L.virt = [];
    L.samples.forEach((s, si) => {
      if (s.boxes.length) s.boxes.forEach((box, bi) => L.virt.push({ si, bi, box, n: s.boxes.length }));
      else L.virt.push({ si, bi: 0, box: null, n: 0 });
    });
    const samples = L.virt.map((v) => { const s = L.samples[v.si]; return { rgba: s.id.data, w: s.id.width, h: s.id.height, box: v.box }; });
    const prog = (t, p) => { msg.textContent = t; bar.style.width = (p * 100).toFixed(0) + '%'; };
    let res;
    if (L.png && !L.editing) {
      res = await learnFromPng({ png: L.png, samples, opts }, prog);
    } else {
      res = await learnLogo({ samples, prev, opts }, prog);
      if (L.editing?.pngAlpha) {
        // logo từ PNG: giữ nguyên hình gốc, chỉ đo lại độ mờ từ toàn bộ ảnh mẫu
        const m = prepareModel(L.editing);
        const all = [...prev.crops, ...res.crops.filter((c, k) => c && !L.exclude.has(k))];
        const re = relearnFromCrops(m, all);
        if (re) Object.assign(res, { alpha: re.alpha, colorPx: re.colorPx, color: re.color, png: { alpha: m.pngAlphaF, opacity: re.opacity } });
      }
    }
    L.result = res;
    await showLearnResult(res);
  } catch (err) {
    console.error(err); toast('Lỗi khi học: ' + err.message, 5000); msg.textContent = 'Lỗi: ' + err.message;
  } finally { $('#btnLearn').disabled = false; }
}
async function showLearnResult(res) {
  $('#learnResult').classList.remove('hidden');
  const sc = $('#shapeCanvas'), pv = shapePreview(res.alpha, res.color, res.fw, res.fh);
  sc.width = res.fw; sc.height = res.fh; sc.getContext('2d').drawImage(pv, 0, 0);
  let mean = 0, cnt = 0; for (const a of res.alpha) if (a > 0.02) { mean += a; cnt++; }
  $('#shapeInfo').textContent = `Màu watermark ≈ rgb(${res.color.map(Math.round).join(', ')}) · độ đục trung bình ${(cnt ? mean / cnt * 100 : 0).toFixed(0)}% · dùng ${res.used} ảnh để học`;
  const model = prepareModel({ ...packModel(res) });
  const box = $('#learnTests'); box.innerHTML = '';
  for (let k = 0; k < L.virt.length; k++) {
    const v = L.virt[k], s = L.samples[v.si], loc = res.locs[k];
    const nm = escapeHtml(s.name) + (v.n > 1 ? ` · logo ${v.bi + 1}/${v.n}` : '');
    const d = document.createElement('div'); d.className = 'test';
    if (!loc) { d.innerHTML = `<div class="muted small">${nm}: không tìm thấy logo</div>`; box.appendChild(d); continue; }
    const W = s.id.width, H = s.id.height;
    const copy = new Uint8ClampedArray(s.id.data);
    const r = removeInstance(copy, W, H, model, { x: loc.fx, y: loc.fy, s: loc.s, sy: loc.sy }, { edge: +state.set.edge, gainMode: state.set.gainMode });
    if (r?.fill) inpaintPatch(copy, W, H, r.fill);
    const pad = Math.round(Math.max(res.fw * loc.s, res.fh * loc.sy) * 0.15);
    const bx = { x: Math.max(0, Math.round(loc.fx) - pad), y: Math.max(0, Math.round(loc.fy) - pad) };
    bx.w = Math.min(W, Math.round(loc.fx + res.fw * loc.s) + pad) - bx.x; bx.h = Math.min(H, Math.round(loc.fy + res.fh * loc.sy) + pad) - bx.y;
    const a = cropToURL(s.id.data, W, bx), b = cropToURL(copy, W, bx);
    const sc2 = loc.manual ? 'khoanh tay' : `khớp ${(loc.score * 100).toFixed(0)}%`;
    d.innerHTML = `<div class="pair"><img src="${a}" alt="trước"><img src="${b}" alt="sau"></div>
      <label><input type="checkbox" ${L.exclude.has(k) ? '' : 'checked'}> ${nm} · ${sc2}</label>`;
    d.querySelector('input').onchange = (e) => { if (e.target.checked) L.exclude.delete(k); else L.exclude.add(k); };
    box.appendChild(d);
  }
  $('#learnResult').scrollIntoView({ behavior: 'smooth' });
}
function cropToURL(data, W, b) {
  const c = document.createElement('canvas'); c.width = b.w; c.height = b.h;
  const x = c.getContext('2d'); const id = x.createImageData(b.w, b.h);
  for (let y = 0; y < b.h; y++) id.data.set(data.subarray(((b.y + y) * W + b.x) * 4, ((b.y + y) * W + b.x + b.w) * 4), y * b.w * 4);
  x.putImageData(id, 0, 0); return c.toDataURL('image/jpeg', 0.9);
}

$('#btnSaveLogo').onclick = async () => {
  const res = L.result; if (!res) return;
  const packed = packModel(res);
  const samples = [...(L.editing?.samples || [])];
  res.crops.forEach((c, k) => { if (c && !L.exclude.has(k)) samples.push(rgbToCanvas(c, res.fw, res.fh).toDataURL('image/jpeg', 0.95)); });
  const pv = shapePreview(res.alpha, res.color, res.fw, res.fh).toDataURL('image/png');
  const now = Date.now();
  const base = L.editing ? (({ source, ...r }) => r)(L.editing) : {
    id: uid(), name: $('#learnName').value.trim() || 'Logo', createdAt: now,
    scaleMin: 0.4, scaleMax: 2.5, minScore: 0.3, flagScore: 0.5, enabled: true,
  };
  // vị trí cố định theo cỡ ảnh (từ các ảnh mẫu khớp rõ hoặc khoanh tay)
  const anchors = { ...(L.editing?.anchors || {}) }, byK = {};
  res.locs.forEach((l, k) => {
    // vị trí cố định chỉ lấy logo thứ nhất của mỗi ảnh (logo thêm được tìm bằng quét)
    if (!l || L.exclude.has(k) || L.virt[k].bi > 0 || !(l.manual || l.score >= 0.55)) return;
    // ảnh mẫu lớn được thu nhỏ khi học → quy đổi về kích thước gốc
    const s = L.samples[L.virt[k].si], ow = s.id.ow || s.id.width, oh = s.id.oh || s.id.height, f = ow / s.id.width;
    (byK[`${ow}x${oh}`] ||= []).push({ fx: l.fx * f, fy: l.fy * f, s: l.s * f, sy: (l.sy || l.s) * f });
  });
  for (const [k, ls] of Object.entries(byK)) {
    const med = (f) => ls.map(f).sort((a, b) => a - b)[ls.length >> 1];
    anchors[k] = { x: med((l) => l.fx), y: med((l) => l.fy), s: med((l) => l.s), sy: med((l) => l.sy), n: ls.length, by: 'ảnh mẫu' };
  }
  // logo khoanh nằm ngoài vùng quét (vd. ảnh có 2 logo ở 2 góc) → thêm điểm quét phụ để lần sau tự tìm
  const roiF = roiOf(L.roi, L.editing), extras = (L.editing?.extraRois || []).map((r) => ({ ...r }));
  L.virt.forEach((v, k) => {
    if (!v.box || L.exclude.has(k)) return;
    const s = L.samples[v.si], W = s.id.width, H = s.id.height, b = v.box;
    const lx0 = b.x / W, ly0 = b.y / H, lx1 = (b.x + b.w) / W, ly1 = (b.y + b.h) / H;
    const inside = (r) => lx0 >= r.x0 && ly0 >= r.y0 && lx1 <= r.x1 && ly1 <= r.y1;
    if (inside(roiF) || extras.some(inside)) return;
    const mw = (lx1 - lx0) + 0.06, mh = (ly1 - ly0) * 1.5 + 0.08;
    extras.push({ x0: Math.max(0, lx0 - mw), y0: Math.max(0, ly0 - mh), x1: Math.min(1, lx1 + mw), y1: Math.min(1, ly1 + mh) });
  });
  const m = { ...base, ...packed, anchors, extraRois: extras.slice(-6), roiPreset: L.roi, roi: roiF,
    // ảnh mẫu có N logo → cho phép xóa ít nhất N logo / ảnh
    maxInst: Math.max(+L.maxInst, ...L.samples.map((s) => s.boxes.length)), samples: samples.slice(-60), preview: pv, updatedAt: now };
  if (res.png && !L.editing) { m.scaleMin = 0.5; m.scaleMax = 2; }
  await saveLogo(m); await refreshLogos();
  toast(`Đã lưu "${m.name}". Nhớ "Xuất thư viện" để đưa lên web cho mọi thiết bị.`, 5000);
  $('#learnPanel').classList.add('hidden');
};

// ================== XÓA HÀNG LOẠT ==================
function renderBatchLogos() {
  const el = $('#batchLogos'); el.innerHTML = '';
  if (!state.logos.length) { el.innerHTML = '<span class="muted small">Chưa có logo — hãy dạy ở tab 1</span>'; }
  for (const m of state.logos) {
    const b = document.createElement('button'); b.className = 'chip' + (state.set.disabled.includes(m.id) ? '' : ' on'); b.textContent = m.name;
    b.onclick = () => {
      const i = state.set.disabled.indexOf(m.id);
      if (i >= 0) state.set.disabled.splice(i, 1); else state.set.disabled.push(m.id);
      saveSettings(); renderBatchLogos();
    };
    el.appendChild(b);
  }
  updateRunBtn();
  if ($('#setSummary')) updateSetSummary();
}
(() => {
  const el = $('.seg[data-name="roiMode"]');
  const b0 = document.createElement('button'); b0.dataset.v = 'logo'; b0.textContent = 'Theo cài đặt từng logo'; el.appendChild(b0);
  for (const [k, v] of Object.entries(ROI)) { const b = document.createElement('button'); b.dataset.v = k; b.textContent = v.label; el.appendChild(b); }
})();
for (const k of ['autoRun', 'aiFill', 'roiMode', 'fallbackFull', 'edge', 'gainMode', 'format', 'quality']) bindSeg(k, (v) => { state.set[k] = v; saveSettings(); updateSetSummary?.(); }, state.set[k]);
// khung cài đặt thu gọn được (mũi tên ▾) — nhớ lựa chọn, khi gọn hiện tóm tắt 1 dòng
function updateSetSummary() {
  const s = state.set, on = state.logos.filter((m) => !s.disabled.includes(m.id)).length;
  const fmt = { same: 'giữ định dạng gốc', png: 'PNG', webp: 'WebP', jpeg: 'JPG' }[s.format] || s.format;
  const roi = s.roiMode === 'logo' ? 'vùng quét theo logo' : (ROI[s.roiMode]?.label || '').toLowerCase();
  $('#setSummary').textContent = `· ${on}/${state.logos.length} logo · tự xóa ${s.autoRun === '1' ? 'bật' : 'tắt'} · vẽ lại ${s.aiFill === '1' ? 'bằng AI' : 'nhanh'} · ${roi} · ${fmt}${s.format !== 'png' ? ' ' + Math.round(+s.quality * 100) : ''}`;
}
function setSettingsOpen(open) {
  $('#batchSettings').classList.toggle('collapsed', !open);
  $('#setToggle').setAttribute('aria-expanded', String(open));
  $('#setToggle').title = open ? 'Thu gọn cài đặt' : 'Mở cài đặt';
  $('#setAct').textContent = open ? 'Thu gọn' : 'Mở';
  $('#setSummary').classList.toggle('hidden', open);
  updateSetSummary();
}
$('#setToggle').onclick = () => { state.set.setOpen = state.set.setOpen === '0' ? '1' : '0'; saveSettings(); setSettingsOpen(state.set.setOpen !== '0'); };
$('#batchSettings').addEventListener('click', () => setTimeout(updateSetSummary, 0));
setSettingsOpen(state.set.setOpen !== '0');
const filterSeg = bindSeg('filter', (v) => { state.set.filter = v; renderResults(); }, state.set.filter);
bindSeg('view', (v) => { state.set.view = v; saveSettings(); renderResults(); }, state.set.view);
// cỡ ảnh xem trước (thanh trượt) — nhớ lựa chọn
{
  const inp = $('#thumbSize'), saved = +localStorage.getItem('xl-thumb');
  if (saved) inp.value = saved; else if (innerWidth < 700) inp.value = 200;
  const apply = () => $('#results').style.setProperty('--thumb', inp.value + 'px');
  inp.oninput = () => { apply(); localStorage.setItem('xl-thumb', inp.value); };
  apply();
}
// bảng tiến độ: số ảnh theo trạng thái — bấm để lọc nhanh
const fmtDur = (s) => (s = Math.max(0, Math.round(s))) < 60 ? `${s} giây` : `${Math.floor(s / 60)} phút ${s % 60 ? (s % 60) + ' giây' : ''}`.trim();
function renderCounts() {
  const c = (st) => state.results.filter((r) => st.includes(r.status)).length;
  const items = [['ok', '✓ Đạt', c(['ok'])], ['flag', '⚠ Nghi ngờ', c(['flag', 'error'])], ['none', '○ Không thấy logo', c(['none'])], ['all', 'Tất cả', state.results.length]];
  $('#counts').innerHTML = items.map(([k, t, n]) => `<button class="count c-${k}${state.set.filter === k ? ' on' : ''}" data-f="${k}">${t} <b>${n}</b></button>`).join('');
  $('#counts').querySelectorAll('.count').forEach((b) => (b.onclick = () => { state.set.filter = b.dataset.f; filterSeg.set(b.dataset.f); renderResults(); }));
  if (!state.running) {
    const n = state.results.length, done = state.results.filter((r) => !['wait', 'run'].includes(r.status)).length;
    $('#progTitle').textContent = !n ? 'Chưa có ảnh — thả ảnh vào để bắt đầu' : done < n ? `${n - done} ảnh đang chờ` : `Đã xong ${n} ảnh`;
    $('#runBar').classList.toggle('done', !!n && done === n);
  }
}
renderCounts();

setupDrop($('#batchDrop'), addBatchFiles);
$('#batchFiles').onchange = (e) => { addBatchFiles([...e.target.files]); e.target.value = ''; };
$('#batchFolder').onchange = (e) => { addBatchFiles([...e.target.files]); e.target.value = ''; };
function addBatchFiles(files) {
  files = files.filter((f) => /^image\/(jpeg|png|webp|bmp|gif|avif)$/.test(f.type));
  for (const f of files) state.results.push({ id: 'r' + Math.random().toString(36).slice(2), file: f, name: f.webkitRelativePath || f.name, status: 'wait' });
  renderResults(); updateRunBtn();
  if (!files.length) return;
  const active = state.logos.some((m) => !state.set.disabled.includes(m.id));
  if (state.set.autoRun !== '0' && active) {
    toast(`Đã thêm ${files.length} ảnh — đang tự xóa logo…`);
    if (!state.running) runBatch(); // đang chạy thì lượt hiện tại sẽ tự nhận thêm ảnh mới
  } else toast(active ? `Đã thêm ${files.length} ảnh — bấm "Xóa logo" để chạy` : `Đã thêm ${files.length} ảnh — chưa có logo nào, hãy dạy logo ở tab 1`, 4500);
}
// thả ảnh ở BẤT KỲ đâu trên trang (ngoài ô dạy logo / sửa tay) → chuyển sang tab xóa hàng loạt và tự chạy
document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', async (e) => {
  if (e.defaultPrevented || e.target.closest?.('.drop, #tab-editor, #viewer')) return;
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  showTab('batch');
  addBatchFiles([...e.dataTransfer.files]);
});
function updateRunBtn() {
  const active = state.logos.filter((m) => !state.set.disabled.includes(m.id));
  $('#btnRun').disabled = state.running || !active.length || !state.results.some((r) => r.status === 'wait');
  $('#btnZip').disabled = !state.results.some((r) => r.blob);
}
$('#btnClear').onclick = () => {
  if (state.running) return;
  for (const r of state.results) revokeRes(r);
  state.results = []; renderResults(); updateRunBtn(); $('#batchStat').textContent = ''; $('#batchBar').style.width = '0'; renderCounts();
};
function revokeRes(r) { for (const k of ['uBefore', 'uAfter', 'uzBefore', 'uzAfter']) if (r[k]) URL.revokeObjectURL(r[k]); }

$('#btnRun').onclick = () => runBatch();
async function runBatch() {
  if (state.running) return;
  state.running = true; updateRunBtn();
  const ids = state.logos.filter((m) => !state.set.disabled.includes(m.id)).map((m) => m.id);
  const s = state.set;
  const settings = { fallbackFull: s.fallbackFull === '1', edge: +s.edge, gainMode: s.gainMode, format: s.format, quality: +s.quality };
  // AI LaMa vẽ lại vùng huy hiệu: tải mô hình (lần đầu ~200MB, sau đó lấy từ máy); lỗi/mất mạng → dùng cách nhanh
  if (s.aiFill === '1') {
    try {
      if (!lamaReady()) await loadLama(undefined, (p, t) => { $('#progTitle').textContent = 'Đang chuẩn bị AI vẽ lại (chỉ lần đầu)…'; $('#batchBar').style.width = (p > 0 && p < 1 ? p * 100 : 0) + '%'; $('#batchStat').textContent = '🤖 ' + t + (p > 0 && p < 1 ? ` (${(p * 100).toFixed(0)}%)` : ''); });
      settings.ai = true;
    } catch (err) {
      toast('Không tải được AI vẽ lại (' + err.message + ') — lần này dùng cách chép texture', 6000);
    }
  }
  aiCount = 0;
  const todo = state.results.filter((r) => r.status === 'wait');
  let done = 0; const t0 = performance.now();
  $('#runBar').classList.add('running'); $('#runBar').classList.remove('done');
  const upd = () => {
    $('#batchBar').style.width = (done / todo.length * 100).toFixed(1) + '%';
    const el = (performance.now() - t0) / 1000;
    $('#progTitle').textContent = `Đang xóa logo… ${done}/${todo.length} ảnh (${Math.round(done / todo.length * 100)}%)`;
    $('#batchStat').textContent = `đã chạy ${fmtDur(el)}` + (done ? ` · còn khoảng ${fmtDur(el / done * (todo.length - done))} · ${(el / done).toFixed(1)} giây/ảnh` : '') + (aiCount ? ` · 🤖 AI vẽ lại ${aiCount} vùng` : '');
    renderCounts();
  };
  upd();
  let next = 0;
  const one = async (r) => {
    r.status = 'run'; renderOne(r);
    try {
      const buf = await r.file.arrayBuffer();
      const roiOverride = s.roiMode !== 'logo' ? ROI[s.roiMode].r : null;
      const d = await pool.run({ type: 'process', id: r.id, buf, mime: r.file.type, logoIds: ids, settings: { ...settings, roiFrac: roiOverride } }, [buf]);
      Object.assign(r, { blob: d.blob, mime: d.mime, W: d.W, H: d.H, instances: d.instances, ms: d.ms, ai: !!d.ai, quality: d.quality });
      revokeRes(r);
      r.uBefore = URL.createObjectURL(d.tBefore); r.uAfter = URL.createObjectURL(d.tAfter);
      r.uzBefore = d.zBefore ? URL.createObjectURL(d.zBefore) : null; r.uzAfter = d.zAfter ? URL.createObjectURL(d.zAfter) : null;
      r.status = !d.instances.length ? 'none' : d.instances.some((i) => i.flag) ? 'flag' : 'ok';
    } catch (err) { r.status = 'error'; r.error = err.message; }
    done++; upd(); renderOne(r);
  };
  // giới hạn số ảnh nạp vào bộ nhớ cùng lúc
  await Promise.all(Array.from({ length: nThreads + 1 }, async () => { while (next < todo.length) await one(todo[next++]); }));
  state.running = false; updateRunBtn();
  $('#runBar').classList.remove('running');
  { const el = (performance.now() - t0) / 1000; renderCounts(); $('#batchStat').textContent = `${todo.length} ảnh trong ${fmtDur(el)} · ${(el / Math.max(1, todo.length)).toFixed(1)} giây/ảnh` + (aiCount ? ` · 🤖 AI vẽ lại ${aiCount} vùng` : ''); }
  // tự học vị trí cố định từ những ảnh khớp rất rõ (ảnh cùng cỡ lần sau xoá đúng chỗ, kể cả khi logo chìm)
  // mỗi lần chạy là 1 lần học: nhớ vị trí cỡ ảnh mới + tinh chỉnh vị trí đã nhớ từ các ảnh khớp rõ
  let learned = 0, refined = 0;
  for (const m of state.logos) {
    const found = []; let n = 0;
    for (const r of todo) {
      const mine = (r.instances || []).filter((i) => i.id === m.id);
      if (mine.length) n++;
      // chỉ logo chính mới dùng để học vị trí cố định (logo lặp lại quanh nó thì không)
      for (const inst of mine) if (inst.score >= 0.75 && !inst.companion) found.push({ W: r.W, H: r.H, inst });
    }
    if (n) { const o = await learnAnchors(m, found, n); learned += o.added; refined += o.refined; }
  }
  await refreshLogos(); updateForget();
  const c = (st) => state.results.filter((r) => r.status === st).length;
  toast(`Xong: ${c('ok')} đạt · ${c('flag')} nghi ngờ · ${c('none')} không thấy logo` + (learned ? ` · 📍 nhớ vị trí cho ${learned} cỡ ảnh mới` : refined ? ' · 🧠 đã tinh chỉnh vị trí' : '') + ' · bấm ảnh để xem lớn', 6000);
  // ảnh thả vào trong lúc đang chạy → chạy tiếp luôn
  if (state.set.autoRun !== '0' && state.results.some((r) => r.status === 'wait')) runBatch();
}

function outName(r) {
  const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg' }[r.mime] || 'jpg';
  const base = r.name.replace(/\.[^.\/]+$/, '');
  const origExt = (r.name.match(/\.([^.\/]+)$/) || [])[1] || '';
  return base + '.' + (/^jpe?g$/i.test(origExt) && ext === 'jpg' ? origExt : ext);
}
$('#btnZip').onclick = async () => {
  $('#btnZip').disabled = true; toast('Đang đóng gói ZIP…');
  try {
    if (!window.JSZip) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'; s.onload = res; s.onerror = () => rej(new Error('Không tải được JSZip (cần mạng lần đầu)')); document.head.appendChild(s); });
    const zip = new window.JSZip();
    const used = new Set();
    for (const r of state.results) if (r.blob) {
      let n = outName(r), i = 1; while (used.has(n)) n = n.replace(/(\.[^.]+)$/, `_${i++}$1`); used.add(n);
      zip.file(n, r.blob, { compression: 'STORE' });
    }
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    download(blob, `da-xoa-logo-${new Date().toISOString().slice(0, 10)}.zip`);
  } catch (err) { toast(err.message, 5000); }
  updateRunBtn();
};

function statusBadge(r) {
  switch (r.status) {
    case 'ok': return '<span class="badge ok">Đạt</span>';
    case 'flag': return '<span class="badge warn">Nghi ngờ</span>';
    case 'none': return '<span class="badge bad">Không thấy logo</span>';
    case 'run': return '<span class="badge">Đang xử lý…</span>';
    case 'error': return `<span class="badge bad" title="${escapeHtml(r.error || '')}">Lỗi</span>`;
    default: return '<span class="badge">Chờ</span>';
  }
}
function passFilter(r) {
  const f = state.set.filter;
  return f === 'all' || r.status === f || (f === 'flag' && r.status === 'error');
}
function renderResults() {
  const el = $('#results'); el.innerHTML = '';
  for (const r of state.results) { r.el = null; if (passFilter(r)) el.appendChild(renderOne(r, true)); }
  renderCounts();
  document.body.classList.toggle('has-results', state.results.length > 0);
}
function renderOne(r, fresh) {
  if (!fresh && !r.el) { if (passFilter(r)) { r.el = null; $('#results').appendChild(renderOne(r, true)); } return; }
  const d = r.el || document.createElement('div');
  d.className = 'res st-' + r.status + (r.status === 'wait' || r.status === 'run' ? ' pending' : '');
  const zoom = state.set.view === 'zoom' && r.uzBefore;
  const bsrc = zoom ? r.uzBefore : r.uBefore, asrc = zoom ? r.uzAfter : r.uAfter;
  const sc = r.instances?.length ? r.instances.map((i) => `${i.logo} ${i.anchored ? '📍 vị trí đã nhớ' : (i.score * 100).toFixed(0) + '%'}${i.faint ? ' · ⚠ có thể còn vết mờ quanh logo — bấm Sửa tay tô 1 lần, web sẽ nhớ' : ''}`).join(', ') : '';
  d.innerHTML = `
    <div class="imgs">
      <div class="cap">${bsrc ? `<img src="${bsrc}" alt="">` : '<img alt="">'}<span>Trước</span></div>
      <div class="cap">${asrc ? `<img src="${asrc}" alt="">` : '<img alt="">'}<span>Sau</span></div>
    </div>
    <div class="meta">
      <span class="name" title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</span>${statusBadge(r)}
      <div class="row gap" style="width:100%">
        <span class="muted small" style="flex:1">${sc}${r.ms ? ` · ${(r.ms / 1000).toFixed(1)}s` : ''}${r.quality ? `<br><span title="Chỉ vùng logo bị thay đổi; phần còn lại, kích thước, màu (ICC), EXIF, DPI giữ như file gốc">🔒 giữ nguyên ảnh gốc · chỉ đổi ${r.quality.changedPct < 0.01 ? '<0.01' : r.quality.changedPct}% (vùng logo)</span>${r.quality.notes.length ? ` <span class="warn">⚠ ${r.quality.notes.join(', ')}</span>` : ''}` : ''}</span>
        ${r.blob ? '<button class="btn sm dl">Tải</button><button class="btn sm ed">Sửa tay</button>' : ''}
      </div>
      ${r.instances?.length ? '<button class="btn sm ghost rej" title="Web sẽ học để bớt nhận nhầm">✗ Không có logo ở đây</button>' : ''}
    </div>`;
  if (r.blob) {
    d.querySelector('.dl').onclick = () => download(r.blob, outName(r));
    d.querySelector('.ed').onclick = () => openEditor(r);
  }
  if (r.instances?.length) d.querySelector('.rej').onclick = () => rejectResult(r);
  if (r.blob) d.querySelector('.imgs').onclick = () => openViewer(r);
  r.el = d;
  if (!fresh) renderCounts();
  return d;
}

// báo nhận nhầm: trả lại ảnh gốc + học để bớt nhầm
async function rejectResult(r) {
  let raised = false;
  for (const inst of r.instances) {
    const logo = state.logos.find((m) => m.id === inst.id);
    if (logo) raised = (await learnReject(logo, inst, r.W, r.H)) || raised;
  }
  await refreshLogos();
  r.blob = r.file; r.mime = r.file.type; r.instances = []; r.status = 'none';
  r.uAfter = r.uBefore; r.uzAfter = r.uzBefore;
  renderOne(r); updateForget();
  toast(raised ? 'Đã trả ảnh gốc. Web đã nâng ngưỡng để lần sau bớt nhận nhầm.' : 'Đã trả ảnh gốc và ghi nhận (điểm khớp cao nên chưa đổi ngưỡng).', 5000);
}

// ================== XEM LỚN / SO SÁNH TRƯỚC–SAU ==================
const V = { r: null, before: null, after: null, mode: 'split', scale: 1, ox: 0, oy: 0, split: 0.5, hold: false, drag: null, tok: 0 };
const vc = $('#vCanvas'), vx = vc.getContext('2d'), vStage = $('#vStage');
const vList = () => state.results.filter((r) => r.blob && passFilter(r));
async function openViewer(r) {
  V.r = r; const tok = ++V.tok;
  $('#viewer').classList.remove('hidden'); document.body.style.overflow = 'hidden';
  $('#vName').textContent = r.name; $('#vBadge').innerHTML = statusBadge(r);
  const logos = (r.instances || []).map((i) => `${i.logo}${i.anchored ? ' 📍' : ` ${(i.score * 100).toFixed(0)}%`}`).join(', ');
  $('#vInfo').textContent = 'Đang mở…';
  $('#vRej').classList.toggle('hidden', !r.instances?.length);
  $('#vOk').classList.toggle('hidden', !r.instances?.length);
  const [b, a] = await Promise.all([createImageBitmap(r.file, { imageOrientation: 'from-image' }), createImageBitmap(r.blob, { imageOrientation: 'from-image' })]);
  if (tok !== V.tok) { b.close(); a.close(); return; }
  V.before?.close?.(); V.after?.close?.(); V.before = b; V.after = a;
  $('#vInfo').textContent = `${a.width}×${a.height}px${logos ? ' · ' + logos : ''}`;
  vResize();
  if (r.instances?.length) vFocus(); else vFit();
}
function closeViewer() {
  $('#viewer').classList.add('hidden'); document.body.style.overflow = '';
  V.before?.close?.(); V.after?.close?.(); V.before = V.after = null; V.r = null;
}
function vResize() {
  const dpr = devicePixelRatio || 1, w = vStage.clientWidth, h = vStage.clientHeight;
  vc.width = Math.round(w * dpr); vc.height = Math.round(h * dpr);
  vx.setTransform(dpr, 0, 0, dpr, 0, 0); vDraw();
}
const vView = () => { const w = vStage.clientWidth, h = vStage.clientHeight; return V.mode === 'side' ? { w: w / 2, h } : { w, h }; };
function vFit() {
  if (!V.after) return;
  const { w, h } = vView();
  V.scale = Math.min(w / V.after.width, h / V.after.height) * 0.96;
  V.ox = (w - V.after.width * V.scale) / 2; V.oy = (h - V.after.height * V.scale) / 2; vDraw();
}
function vZoomTo(s, cx, cy) { // giữ nguyên điểm (cx, cy) trên màn hình
  s = Math.max(0.02, Math.min(16, s));
  V.ox = cx - (cx - V.ox) * (s / V.scale); V.oy = cy - (cy - V.oy) * (s / V.scale); V.scale = s; vDraw();
}
function vFocus() {
  const r = V.r, inst = r?.instances?.[0]; if (!inst || !V.after) return vFit();
  const m = state.logos.find((l) => l.id === inst.id);
  const bw = (m?.fw || 80) * inst.s, bh = (m?.fh || 80) * (inst.sy || inst.s);
  const { w, h } = vView();
  V.scale = Math.min(16, Math.min(w / (bw * 3.2), h / (bh * 3.2)));
  V.ox = w / 2 - (inst.x + bw / 2) * V.scale; V.oy = h / 2 - (inst.y + bh / 2) * V.scale; vDraw();
}
function vDraw() {
  const w = vStage.clientWidth, h = vStage.clientHeight;
  vx.clearRect(0, 0, w, h);
  if (!V.after) return;
  vx.imageSmoothingEnabled = V.scale < 2; vx.imageSmoothingQuality = 'high';
  const img = (bm, x0 = 0, cw = w) => {
    vx.save(); vx.beginPath(); vx.rect(x0, 0, cw, h); vx.clip();
    vx.drawImage(bm, x0 + V.ox, V.oy, bm.width * V.scale, bm.height * V.scale); vx.restore();
  };
  const label = (t, x, align) => {
    vx.font = '600 13px system-ui'; const tw = vx.measureText(t).width;
    const bx = align === 'r' ? x - tw - 20 : x + 8;
    vx.fillStyle = 'rgba(17,24,39,.75)'; vx.fillRect(bx, 10, tw + 12, 24);
    vx.fillStyle = '#fff'; vx.fillText(t, bx + 6, 27);
  };
  if (V.hold || V.mode === 'before') { img(V.before); label('TRƯỚC (ảnh gốc)', 0); }
  else if (V.mode === 'after') { img(V.after); label('SAU', 0); }
  else if (V.mode === 'side') {
    img(V.before, 0, w / 2); img(V.after, w / 2, w / 2);
    vx.fillStyle = '#f0714a'; vx.fillRect(w / 2 - 1, 0, 2, h);
    label('TRƯỚC', 0); label('SAU', w / 2);
  } else {
    const sx = Math.round(w * V.split);
    img(V.after); img(V.before, 0, sx);
    vx.fillStyle = '#fff'; vx.fillRect(sx - 1, 0, 2, h);
    vx.beginPath(); vx.arc(sx, h / 2, 16, 0, Math.PI * 2); vx.fillStyle = '#f0714a'; vx.fill();
    vx.fillStyle = '#fff'; vx.font = '700 14px system-ui'; vx.textAlign = 'center'; vx.fillText('⇆', sx, h / 2 + 5); vx.textAlign = 'left';
    label('TRƯỚC', 0); label('SAU', w, 'r');
  }
  vx.font = '12px system-ui'; vx.fillStyle = 'rgba(255,255,255,.7)'; vx.fillText(`${Math.round(V.scale * 100)}%`, 12, h - 12);
}
function vStep(d) {
  const list = vList(); if (!list.length) return;
  const i = list.indexOf(V.r);
  const n = list[(i + d + list.length) % list.length];
  const keep = { scale: V.scale, ox: V.ox, oy: V.oy, same: n.W === V.r?.W && n.H === V.r?.H };
  openViewer(n).then(() => { if (keep.same) { Object.assign(V, { scale: keep.scale, ox: keep.ox, oy: keep.oy }); vDraw(); } });
}
// thao tác chuột / cảm ứng
vStage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rc = vStage.getBoundingClientRect(); let cx = e.clientX - rc.left; const cy = e.clientY - rc.top;
  if (V.mode === 'side' && cx > rc.width / 2) cx -= rc.width / 2;
  vZoomTo(V.scale * Math.pow(1.0015, -e.deltaY), cx, cy);
}, { passive: false });
const nearSplit = (x) => V.mode === 'split' && !V.hold && Math.abs(x - vStage.clientWidth * V.split) < 14;
vStage.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.vnav')) return;
  const x = e.clientX - vStage.getBoundingClientRect().left;
  V.drag = { split: nearSplit(x), x: e.clientX, y: e.clientY, ox: V.ox, oy: V.oy };
  vStage.classList.add('drag'); try { vStage.setPointerCapture(e.pointerId); } catch { /* bỏ */ }
});
vStage.addEventListener('pointermove', (e) => {
  const rc = vStage.getBoundingClientRect(), x = e.clientX - rc.left;
  vStage.classList.toggle('split-hover', !V.drag && nearSplit(x));
  if (!V.drag) return;
  if (V.drag.split) { V.split = Math.max(0, Math.min(1, x / rc.width)); vDraw(); return; }
  V.ox = V.drag.ox + e.clientX - V.drag.x; V.oy = V.drag.oy + e.clientY - V.drag.y; vDraw();
});
const vUp = () => { V.drag = null; vStage.classList.remove('drag'); };
vStage.addEventListener('pointerup', vUp); vStage.addEventListener('pointercancel', vUp);
vStage.addEventListener('dblclick', (e) => {
  const rc = vStage.getBoundingClientRect();
  if (V.scale < 0.99) vZoomTo(1, e.clientX - rc.left, e.clientY - rc.top); else vFit();
});
$('#vMode').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const prevW = vView().w;
  V.mode = b.dataset.v; $$('#vMode button').forEach((x) => x.classList.toggle('on', x === b));
  const nw = vView().w; if (nw !== prevW) V.ox += (nw - prevW) / 2; // giữ tâm khi đổi kiểu xem
  vDraw();
});
$('#vPrev').onclick = () => vStep(-1); $('#vNext').onclick = () => vStep(1);
$('#vClose').onclick = closeViewer;
$('#vFit').onclick = vFit; $('#vFocus').onclick = vFocus;
$('#v100').onclick = () => { const { w, h } = vView(); vZoomTo(1, w / 2, h / 2); };
$('#vDl').onclick = () => V.r && download(V.r.blob, outName(V.r));
$('#vEdit').onclick = () => { const r = V.r; closeViewer(); if (r) openEditor(r, { fromViewer: true }); };
$('#vRej').onclick = async () => { const r = V.r; if (!r) return; await rejectResult(r); vStep(1); };
$('#vOk').onclick = () => approveResult(V.r, true);
async function approveResult(r, next) {
  if (!r?.instances?.length) return;
  for (const inst of r.instances) {
    const logo = state.logos.find((m) => m.id === inst.id);
    if (logo) await learnApprove(logo, inst, r.W, r.H);
  }
  await refreshLogos(); updateForget();
  r.status = 'ok'; r.approved = true; renderOne(r);
  toast('✓ Đã ghi nhận "Đạt" — web nhớ vị trí này và bớt nghi ngờ ở các ảnh tương tự', 3500);
  if (next) vStep(1);
}
window.addEventListener('resize', () => { if (V.r) vResize(); });
document.addEventListener('keydown', (e) => {
  if (!V.r || e.target.closest?.('input, textarea')) return;
  const k = e.key;
  if (k === 'Escape') closeViewer();
  else if (k === 'ArrowRight') vStep(1);
  else if (k === 'ArrowLeft') vStep(-1);
  else if (k === ' ') { e.preventDefault(); if (!V.hold) { V.hold = true; vDraw(); } return; }
  else if (k === 'Enter') approveResult(V.r, true);
  else if (k === 'f' || k === 'F') vFocus();
  else if (k === '0') vFit();
  else if (k === '1') $('#v100').click();
  else if (k === 'e' || k === 'E') $('#vEdit').click();
  else return;
  e.preventDefault();
});
document.addEventListener('keyup', (e) => { if (V.r && e.key === ' ' && V.hold) { V.hold = false; vDraw(); } });

// ================== SỬA TAY ==================
const E = { r: null, W: 0, H: 0, orig: null, cur: null, hist: [], zoom: 1, mask: null, painting: false, last: null, box: null, mime: 'image/png', name: 'anh.png' };
const ec = $('#edCanvas'), ex = ec.getContext('2d', { willReadFrequently: true });
const eo = $('#edOverlay'), eox = eo.getContext('2d');
bindSeg('tool', (v) => { state.set.tool = v; eo.style.cursor = v === 'pan' ? 'grab' : 'crosshair'; }, state.set.tool);
bindSeg('engine', (v) => { state.set.engine = v; if (v === 'ai') prepAI(); }, state.set.engine);
$('#brushSize').oninput = (e) => ($('#brushVal').textContent = e.target.value);

async function prepAI() {
  if (lamaReady()) { $('#aiStatus').textContent = 'AI LaMa sẵn sàng ✓'; return true; }
  try {
    await loadLama(undefined, (p, t) => ($('#aiStatus').textContent = t + (p ? ` (${(p * 100).toFixed(0)}%)` : '')));
    $('#aiStatus').textContent = 'AI LaMa sẵn sàng ✓'; return true;
  } catch (err) {
    $('#aiStatus').textContent = 'Không tải được AI: ' + err.message + ' — đang dùng chế độ Nhanh.';
    return false;
  }
}

async function openEditor(r, { fromViewer = false } = {}) {
  const id = await fileToImageData(r.blob);
  const orig = await fileToImageData(r.file);
  // JPG/WebP: ngoài vùng logo lấy lại ĐÚNG điểm ảnh của file gốc → lưu lại sau khi sửa không bị nén chồng 2 lần
  if (r.mime !== 'image/png' && id.width === orig.width && id.height === orig.height) {
    const W = id.width, H = id.height, keep = new Uint8Array(W * H);
    for (const i of r.instances || []) {
      const b = i.box || { x: i.x, y: i.y, w: 90 * i.s, h: 90 * i.s }, p = Math.round(Math.max(b.w, b.h) * 0.6) + 16;
      for (let y = Math.max(0, Math.floor(b.y - p)); y < Math.min(H, b.y + b.h + p); y++) for (let x = Math.max(0, Math.floor(b.x - p)); x < Math.min(W, b.x + b.w + p); x++) keep[y * W + x] = 1;
    }
    for (let i = 0; i < W * H; i++) if (!keep[i]) { const p = i * 4; id.data[p] = orig.data[p]; id.data[p + 1] = orig.data[p + 1]; id.data[p + 2] = orig.data[p + 2]; id.data[p + 3] = orig.data[p + 3]; }
  }
  E.r = r; E.mime = r.mime; E.name = outName(r); E.srcFile = r.file;
  setEditorImage(id, orig);
  E.inst = (r.instances || []).map((i) => ({ ...i }));
  E.back = { r, fromViewer, scrollY: window.scrollY };
  E.dirty = false;
  $('#edBackBox').classList.remove('hidden');
  $('#btnEdSaveBack').textContent = fromViewer ? '✓ Lưu & quay lại xem lớn' : '✓ Lưu & quay lại ảnh này';
  showTab('editor');
}
// quay về đúng ảnh vừa sửa ở tab Xóa hàng loạt (cuộn tới + nháy viền; mở lại xem lớn nếu đến từ đó)
function backToBatch() {
  const bk = E.back; if (!bk) return showTab('batch');
  showTab('batch');
  if (!passFilter(bk.r)) { state.set.filter = 'all'; $$('.seg[data-name="filter"] button').forEach((b) => b.classList.toggle('on', b.dataset.v === 'all')); renderResults(); }
  const el = bk.r.el;
  if (el) {
    el.scrollIntoView({ block: 'center' });
    el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600);
  }
  if (bk.fromViewer) openViewer(bk.r);
}
$('#btnEdBack').onclick = () => {
  if (E.dirty && !confirm('Ảnh đã sửa nhưng chưa lưu. Bỏ thay đổi và quay lại?')) return;
  backToBatch();
};
$('#btnEdSaveBack').onclick = async () => { if (await saveEditor()) backToBatch(); };
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && $('#tab-editor').classList.contains('active') && E.back) { e.preventDefault(); $('#btnEdSaveBack').click(); }
});
$('#edFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  const id = await fileToImageData(f);
  E.r = null; E.back = null; $('#edBackBox').classList.add('hidden');
  E.mime = f.type === 'image/png' || f.type === 'image/webp' ? f.type : 'image/jpeg'; E.name = f.name; E.srcFile = f;
  setEditorImage(id, new ImageData(new Uint8ClampedArray(id.data), id.width, id.height));
  e.target.value = '';
};
function setEditorImage(id, orig) {
  E.W = id.width; E.H = id.height; E.cur = id; E.orig = orig; E.hist = []; E.inst = [];
  $('#learnNote').textContent = '';
  E.mask = new Uint8Array(E.W * E.H);
  ec.width = eo.width = E.W; ec.height = eo.height = E.H;
  ex.putImageData(id, 0, 0); eox.clearRect(0, 0, E.W, E.H);
  $('#edEmpty').classList.add('hidden');
  fitEditor();
}
function setZoom(z) {
  E.zoom = Math.max(0.05, Math.min(8, z));
  const w = Math.round(E.W * E.zoom) + 'px', h = Math.round(E.H * E.zoom) + 'px';
  for (const c of [ec, eo]) { c.style.width = w; c.style.height = h; }
}
function fitEditor() {
  if (!E.W) return;
  const st = $('#stage');
  setZoom(Math.min(1, (st.clientWidth - 4) / E.W, (st.clientHeight - 4) / E.H));
}
$('#zIn').onclick = () => setZoom(E.zoom * 1.25);
$('#zOut').onclick = () => setZoom(E.zoom / 1.25);
$('#zFit').onclick = fitEditor;
$('#stage').addEventListener('wheel', (e) => { if (!E.W || !e.ctrlKey) return; e.preventDefault(); setZoom(E.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); }, { passive: false });

function paintDot(x, y) {
  const r = +$('#brushSize').value / 2;
  eox.fillStyle = 'rgba(239,68,68,0.45)';
  eox.beginPath(); eox.arc(x, y, r, 0, Math.PI * 2); eox.fill();
  const x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(E.W - 1, Math.ceil(x + r));
  const y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(E.H - 1, Math.ceil(y + r));
  for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) if ((xx - x) ** 2 + (yy - y) ** 2 <= r * r) E.mask[yy * E.W + xx] = 1;
}
let pan = null;
eo.addEventListener('pointerdown', (e) => {
  if (!E.W) return;
  try { eo.setPointerCapture(e.pointerId); } catch { /* bỏ qua */ }
  const p = canvasPt(eo, e), tool = state.set.tool;
  if (tool === 'pan') { const st = $('#stage'); pan = { x: e.clientX, y: e.clientY, sl: st.scrollLeft, stp: st.scrollTop }; return; }
  if (tool === 'brush') { E.painting = true; E.last = p; paintDot(p.x, p.y); }
  if (tool === 'box') { E.box = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }; }
});
eo.addEventListener('pointermove', (e) => {
  if (pan) { const st = $('#stage'); st.scrollLeft = pan.sl - (e.clientX - pan.x); st.scrollTop = pan.stp - (e.clientY - pan.y); return; }
  const p = canvasPt(eo, e);
  if (E.painting) {
    const d = Math.hypot(p.x - E.last.x, p.y - E.last.y), step = Math.max(1, +$('#brushSize').value / 6);
    for (let t = step; t <= d; t += step) paintDot(E.last.x + (p.x - E.last.x) * t / d, E.last.y + (p.y - E.last.y) * t / d);
    paintDot(p.x, p.y); E.last = p;
  }
  if (E.box) {
    E.box.x1 = p.x; E.box.y1 = p.y;
    eox.clearRect(0, 0, E.W, E.H); eox.strokeStyle = '#e4572e'; eox.lineWidth = Math.max(2, 2 / E.zoom);
    eox.setLineDash([8 / E.zoom, 4 / E.zoom]);
    eox.strokeRect(Math.min(E.box.x0, E.box.x1), Math.min(E.box.y0, E.box.y1), Math.abs(E.box.x1 - E.box.x0), Math.abs(E.box.y1 - E.box.y0));
    eox.setLineDash([]);
  }
});
eo.addEventListener('pointerup', async () => {
  if (pan) { pan = null; return; }
  if (E.painting) { E.painting = false; await applyBrush(); }
  if (E.box) {
    const b = E.box; E.box = null; eox.clearRect(0, 0, E.W, E.H);
    const roi = { x0: Math.min(b.x0, b.x1), y0: Math.min(b.y0, b.y1), x1: Math.max(b.x0, b.x1), y1: Math.max(b.y0, b.y1) };
    if (roi.x1 - roi.x0 > 8 && roi.y1 - roi.y0 > 8) await applyRegion(roi);
  }
});
function pushHist() { E.dirty = true; E.hist.push(new ImageData(new Uint8ClampedArray(E.cur.data), E.W, E.H)); if (E.hist.length > 15) E.hist.shift(); }
async function applyBrush() {
  if (!E.mask.some((v) => v)) return;
  $('#edMsg').textContent = 'Đang vẽ lại…';
  pushHist();
  const mask = E.mask; E.mask = new Uint8Array(E.W * E.H);
  try {
    if (state.set.engine === 'ai' && (await prepAI())) {
      await lamaInpaint(E.cur.data, E.W, E.H, mask);
    } else {
      const buf = new Uint8ClampedArray(E.cur.data).buffer;
      const d = await pool.run({ type: 'inpaint', buf, w: E.W, h: E.H, mask: mask.buffer.slice(0) }, [buf]);
      E.cur = new ImageData(new Uint8ClampedArray(d.buf), E.W, E.H);
    }
    ex.putImageData(E.cur, 0, 0);
    $('#edMsg').textContent = 'Xong. Tô tiếp nếu còn sót.';
    await learnBrush(mask);
  } catch (err) { $('#edMsg').textContent = 'Lỗi: ' + err.message; }
  eox.clearRect(0, 0, E.W, E.H);
}
// nét tô nằm quanh logo đã nhận diện → ghi nhớ để lần sau tự vẽ lại chỗ đó
async function learnBrush(mask) {
  const learned = [];
  for (const inst of E.inst || []) {
    const logo = state.logos.find((m) => m.id === inst.id);
    if (!logo) continue;
    // trước/sau nét tô → web nhớ được HÌNH vết bạn vừa xoá (không chỉ chỗ tô)
    const n = await learnFromBrush(logo, inst, mask, E.W, E.H, E.hist[E.hist.length - 1]?.data, E.cur.data);
    if (n) { learned.push(logo.name); await refreshLogos(); }
  }
  if (learned.length) note(`Đã ghi nhớ chỗ bạn tô quanh "${learned.join(', ')}" — lần sau web tự vẽ lại chỗ này.`);
}
function note(t) { $('#learnNote').textContent = '✓ ' + t; updateForget(); }
function updateForget() { $('#btnForget').disabled = !canUndo(); }
$('#btnForget').onclick = async () => {
  const label = await undoLast();
  if (!label) return;
  await refreshLogos(); updateForget();
  $('#learnNote').textContent = `Đã quên ${label}.`;
};
$('#btnRestore').onclick = () => {
  if (!E.orig) return;
  pushHist(); E.cur = new ImageData(new Uint8ClampedArray(E.orig.data), E.W, E.H); ex.putImageData(E.cur, 0, 0);
  $('#edMsg').textContent = 'Đã về ảnh gốc (có thể Hoàn tác).';
};
async function applyRegion(roi) {
  const ids = state.logos.filter((m) => !state.set.disabled.includes(m.id)).map((m) => m.id);
  if (!ids.length) return toast('Chưa có logo nào trong thư viện');
  const pw = (roi.x1 - roi.x0) * 0.15, ph = (roi.y1 - roi.y0) * 0.15;
  roi = { x0: Math.max(0, roi.x0 - pw), y0: Math.max(0, roi.y0 - ph), x1: Math.min(E.W, roi.x1 + pw), y1: Math.min(E.H, roi.y1 + ph) };
  $('#edMsg').textContent = 'Đang tìm logo trong vùng khoanh…';
  // dò trên ẢNH GỐC (logo còn nguyên) rồi dán phần đã xóa vào ảnh đang sửa
  const buf = new Uint8ClampedArray(E.orig.data).buffer;
  const d = await pool.run({ type: 'region', buf, w: E.W, h: E.H, roi, logoIds: ids, edge: +state.set.edge, gainMode: state.set.gainMode }, [buf]);
  if (!d.instances.length) { $('#edMsg').textContent = 'Không khớp logo nào trong vùng này — hãy khoanh rộng hơn chút, hoặc dùng Cọ xóa.'; return; }
  pushHist();
  const out = new Uint8ClampedArray(d.buf), cur = E.cur.data;
  for (const inst of d.instances) {
    const b = inst.box;
    for (let y = Math.max(0, b.y - 2); y < Math.min(E.H, b.y + b.h + 2); y++) {
      const o = (y * E.W + Math.max(0, b.x - 2)) * 4, e = (y * E.W + Math.min(E.W, b.x + b.w + 2)) * 4;
      cur.set(out.subarray(o, e), o);
    }
  }
  ex.putImageData(E.cur, 0, 0);
  $('#edMsg').textContent = `Đã xóa ${d.instances.map((i) => i.logo).join(', ')} (khớp ${(d.instances[0].score * 100).toFixed(0)}%)`;
  // học: thêm ảnh mẫu, nới vùng quét/cỡ logo, hạ ngưỡng nếu logo bị bỏ sót
  const msgs = [];
  for (const inst of d.instances) {
    const logo = state.logos.find((m) => m.id === inst.id);
    if (!logo) continue;
    const was = (E.inst || []).some((o) => o.id === inst.id && Math.abs(o.x - inst.x) < logo.fw * inst.s * 0.3 && Math.abs(o.y - inst.y) < logo.fh * inst.s * 0.3);
    // ảnh đã có logo này ở chỗ KHÁC (cách xa > ½ logo) → đây là logo lặp lại
    const primary = was ? null : (E.inst || []).find((o) => o.id === inst.id && !o.companion &&
      Math.hypot(o.x - inst.x, o.y - inst.y) > logo.fw * Math.min(o.s, inst.s) * 0.3);
    $('#learnNote').textContent = 'Đang học thêm từ lần khoanh này…';
    const r = await learnFromRegion(logo, inst, E.orig.data, E.W, E.H, was, primary || null);
    if (r.companion) inst.companion = true;
    await refreshLogos();
    E.inst = (E.inst || []).filter((o) => !(o.id === inst.id && Math.abs(o.x - inst.x) < logo.fw * inst.s * 0.3)).concat([inst]);
    const parts = ['thêm 1 ảnh mẫu' + (r.relearned ? ' & học lại hình logo' : '')];
    if (r.companion) parts.push('ghi nhớ kiểu logo lặp lại quanh logo chính (lần sau tự tìm)');
    if (r.grew) parts.push('nới vùng quét');
    if (r.threshold) parts.push('hạ ngưỡng nhận diện');
    msgs.push(`"${logo.name}": ${parts.join(', ')}`);
  }
  if (msgs.length) note('Đã học — ' + msgs.join('; ') + '.');
}
$('#btnUndo').onclick = () => { const h = E.hist.pop(); if (!h) return; E.cur = h; ex.putImageData(h, 0, 0); };
const cmp = $('#btnCompare');
cmp.addEventListener('pointerdown', () => { if (E.orig) ex.putImageData(E.orig, 0, 0); });
for (const ev of ['pointerup', 'pointerleave']) cmp.addEventListener(ev, () => { if (E.cur) ex.putImageData(E.cur, 0, 0); });
async function editorBlob() {
  const q = +state.set.quality;
  // giữ nguyên chất lượng file gốc: PNG mã hoá đúng từng điểm ảnh; JPG/WebP chép lại màu ICC, EXIF, DPI của file gốc
  const src = E.srcFile ? new Uint8Array(await E.srcFile.arrayBuffer()) : null;
  if (E.mime === 'image/png') return new Blob([await encodePng(E.cur.data, E.W, E.H, src && isPng(src) ? src : null)], { type: 'image/png' });
  const b = await new Promise((res) => ec.toBlob(res, E.mime, q));
  return src ? new Blob([copyMeta(src, new Uint8Array(await b.arrayBuffer()), E.W, E.H)], { type: E.mime }) : b;
}
$('#btnEdSave').onclick = () => saveEditor();
async function saveEditor() {
  if (!E.r) { toast('Ảnh này không thuộc danh sách hàng loạt — dùng "Tải ảnh này"'); return false; }
  const b = await editorBlob(); E.r.blob = b; E.dirty = false;
  const t = document.createElement('canvas'), k = Math.min(1, 360 / Math.max(E.W, E.H));
  t.width = Math.round(E.W * k); t.height = Math.round(E.H * k); t.getContext('2d').drawImage(ec, 0, 0, t.width, t.height);
  if (E.r.uAfter) URL.revokeObjectURL(E.r.uAfter);
  E.r.uAfter = t.toDataURL('image/jpeg', 0.85);
  E.r.uzAfter = null; E.r.uzBefore = null;
  E.r.status = 'ok'; renderOne(E.r); toast('Đã lưu vào kết quả');
  return true;
}
$('#btnEdDownload').onclick = async () => { if (!E.W) return; download(await editorBlob(), E.name); };

// ---------- Kéo thả ----------
function setupDrop(el, cb) {
  el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('over'); });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', async (e) => {
    e.preventDefault(); el.classList.remove('over');
    const items = [...(e.dataTransfer.items || [])];
    const files = [];
    const walk = async (entry, path = '') => {
      if (entry.isFile) await new Promise((r) => entry.file((f) => { files.push(f); r(); }, r));
      else if (entry.isDirectory) {
        const rd = entry.createReader();
        for (;;) { const ents = await new Promise((r) => rd.readEntries(r, () => r([]))); if (!ents.length) break; for (const en of ents) await walk(en, path + entry.name + '/'); }
      }
    };
    const entries = items.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) for (const en of entries) await walk(en); else files.push(...e.dataTransfer.files);
    cb(files);
  });
}

// ---------- Khởi động ----------
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  // lần đầu mở web: service worker vừa nhận quyền → tải lại 1 lần để bật chế độ AI nhiều luồng (chỉ khi chưa làm gì)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!self.crossOriginIsolated && !state.results.length && !sessionStorage.getItem('coiReload')) { sessionStorage.setItem('coiReload', '1'); location.reload(); }
  });
}
// ---------- Giao diện: thương hiệu + Sáng/Tối ----------
{
  $('#brandName').textContent = BRAND.name; document.title = BRAND.name;
  $('#brandMark').innerHTML = BRAND.logo ? `<img src="${BRAND.logo}" alt="">` : '◆';
  const btn = $('#btnTheme');
  const paint = () => { const dark = document.documentElement.dataset.theme !== 'light'; btn.textContent = dark ? '☀' : '☾'; btn.title = dark ? 'Chuyển sang giao diện Sáng' : 'Chuyển sang giao diện Tối'; document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#1a1714' : '#f6f1e9'); };
  btn.onclick = () => { const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'; document.documentElement.dataset.theme = t; localStorage.setItem('xl-theme', t); paint(); };
  paint();
}
// ---------- Máy chủ / máy thường ----------
// Máy chủ (mở web 1 lần bằng đường dẫn có ?quanly=<mã>) mới thấy tab Thư viện logo: dạy, sửa, xoá logo, xuất thư viện gốc.
// Máy thường chỉ Xoá hàng loạt + Sửa tay; mỗi lần sửa vẫn học cho máy đó và gửi được "dữ liệu học" về máy chủ.
async function sha256(s) { const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
async function initRole() {
  const u = new URL(location.href), code = u.searchParams.get('quanly');
  if (code !== null) {
    u.searchParams.delete('quanly'); history.replaceState(null, '', u);
    if (code && crypto.subtle && (await sha256(code.trim())) === ADMIN_HASH) { localStorage.setItem('xl-admin', ADMIN_HASH); toast('🛡 Đã bật chế độ MÁY CHỦ trên trình duyệt này', 5000); }
    else toast('Mã quản lý không đúng — vẫn ở chế độ máy thường', 5000);
  }
  // máy đã dùng web TRƯỚC khi có chế độ máy chủ (dữ liệu học cũ chưa gắn mốc bản web) = máy gốc đã dạy thư viện → tự thành máy chủ 1 lần
  if (!localStorage.getItem('xl-role-init')) {
    localStorage.setItem('xl-role-init', '1');
    const mine = await localLogos();
    if (mine.length && mine.every((m) => m.baseAt === undefined) && !isAdmin()) { localStorage.setItem('xl-admin', ADMIN_HASH); toast('🛡 Máy này là máy đã dạy thư viện → tự bật chế độ MÁY CHỦ', 6000); }
  }
  applyRole();
}
function applyRole() {
  const admin = isAdmin();
  document.body.classList.toggle('admin', admin);
  let box = $('#roleBox');
  if (!box) { box = document.createElement('div'); box.id = 'roleBox'; box.className = 'role-box'; $('#appStatus').after(box); }
  if (admin) {
    box.innerHTML = '<span class="badge ok">🛡 Máy chủ</span> <button class="btn sm ghost" id="btnLeaveAdmin" title="Máy này trở thành máy thường">Thoát</button>';
    $('#btnLeaveAdmin').onclick = () => { if (!confirm('Tắt chế độ máy chủ trên trình duyệt này?\n(Muốn bật lại: mở web bằng đường dẫn có mã quản lý.)')) return; localStorage.removeItem('xl-admin'); applyRole(); refreshLogos(); };
  } else {
    box.innerHTML = '<button class="btn sm" id="btnSendLearn" title="Xuất những gì máy này đã học khi bạn sửa → gửi file cho máy chủ để gộp vào thư viện chung">📤 Gửi dữ liệu học</button>';
    $('#btnSendLearn').onclick = async () => {
      const j = await exportLearning(); const n = JSON.parse(j).logos.length;
      if (!n) return toast('Máy này chưa học thêm gì để gửi');
      download(new Blob([j], { type: 'application/json' }), `du-lieu-hoc-${new Date().toISOString().slice(0, 10)}.json`);
      localStorage.setItem('xl-lastExport', String(Date.now()));
      toast('Đã xuất file dữ liệu học — gửi file này cho máy chủ (máy chủ bấm "Nhập thư viện" để gộp).', 7000);
    };
    if ($('.tab.active')?.dataset.tab === 'library') showTab('batch');
  }
}
initRole().then(refreshLogos);
window.__app = { state, pool, refreshLogos }; // phục vụ kiểm thử
