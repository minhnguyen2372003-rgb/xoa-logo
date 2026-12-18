// store.js — lưu thư viện logo trong trình duyệt (IndexedDB) + nạp thư viện đóng gói sẵn trên web
import { ADMIN_HASH } from './config.js';
const DB = 'xoa-logo', ST = 'logos';

function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ST, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(ST, mode);
    const out = fn(t.objectStore(ST));
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = () => rej(t.error);
  });
}

export async function localLogos() {
  try { return (await tx('readonly', (s) => s.getAll())) || []; } catch { return []; }
}
export const saveLogo = (m) => tx('readwrite', (s) => s.put(m));
export const deleteLogo = (id) => tx('readwrite', (s) => s.delete(id));

// Thư viện đóng gói trong web (library/library.json) — mọi thiết bị mở web đều có sẵn
export async function bundledLogos() {
  try {
    const r = await fetch(new URL('../library/library.json', import.meta.url), { cache: 'no-cache' });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.logos || []).map((m) => ({ ...m, source: 'web' }));
  } catch { return []; }
}

// GỘP "NHỮNG GÌ ĐÃ HỌC" của 1 bản (máy thường / file gửi về) vào 1 bản gốc — bản gốc giữ nguyên hình logo,
// ngưỡng, cài đặt; chỉ THÊM: vị trí cỡ ảnh mới, kiểu vết mới, điểm quét mới, vùng hay phải tô lại.
function b64ToU8(s) { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function u8ToB64(u) { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); }
export function mergeLearned(base, extra) {
  const out = { ...base };
  if (extra.anchors) {
    const a = { ...(base.anchors || {}) };
    for (const [k, v] of Object.entries(extra.anchors)) if (!a[k]) a[k] = v;
    out.anchors = a;
  }
  const wp = base.halo?.pats || [], xp = extra.halo?.pats || [];
  if (xp.length && (!base.halo || base.halo.m === extra.halo.m)) {
    out.halo = { ...(base.halo || {}), m: extra.halo.m, pats: [...wp, ...xp.filter((p) => !wp.includes(p))].slice(-8), sessions: Math.max(base.halo?.sessions || 0, extra.halo?.sessions || 0) };
  }
  if (extra.extraRois?.length) {
    const key = (r) => [r.x0, r.y0, r.x1, r.y1].map((v) => Math.round(v * 100)).join(',');
    const seen = new Set((base.extraRois || []).map(key));
    out.extraRois = [...(base.extraRois || []), ...extra.extraRois.filter((r) => !seen.has(key(r)))].slice(-6);
  }
  if (extra.fix?.hits) {
    if (!base.fix?.hits) out.fix = extra.fix;
    else {
      const A = b64ToU8(base.fix.hits), B = b64ToU8(extra.fix.hits);
      if (A.length === B.length) { for (let i = 0; i < A.length; i++) A[i] = Math.max(A[i], B[i]); out.fix = { hits: u8ToB64(A), sessions: base.fix.sessions + (extra.fix.sessions || 0) }; }
    }
  }
  return out;
}

// CHẾ ĐỘ MÁY CHỦ: chỉ máy chủ được dạy / sửa / xoá logo và xuất thư viện gốc
export const isAdmin = () => localStorage.getItem('xl-admin') === ADMIN_HASH;

// Gộp thư viện trên web với bản trong máy:
// • MÁY CHỦ: bản trong máy là bản gốc → mới hơn thì dùng bản trong máy.
// • MÁY THƯỜNG: thư viện máy chủ luôn được ưu tiên. Khi máy chủ cập nhật thư viện mới, máy thường tự lấy bản mới
//   và GỘP THÊM những gì máy đó tự học (không mất), thay vì giữ mãi bản cũ của mình.
export async function allLogos() {
  const [web, local] = await Promise.all([bundledLogos(), localLogos()]);
  const admin = isAdmin();
  const map = new Map();
  for (const m of web) map.set(m.id, { ...m, baseAt: m.updatedAt || 0 });
  for (const m of local) {
    const w = map.get(m.id);
    if (!w) { if (admin || !m.deleted) map.set(m.id, { ...m, source: 'local' }); continue; }
    const wAt = w.updatedAt || 0;
    if (admin ? (m.updatedAt || 0) >= wAt : (m.baseAt || 0) >= wAt) {
      // bản trong máy dựng trên đúng bản web hiện tại (hoặc máy chủ) → dùng bản trong máy, vẫn thêm kiểu vết đóng gói trên web
      const out = mergeLearned({ ...m, source: 'web+local' }, { halo: w.halo });
      out.baseAt = admin ? (m.baseAt || wAt) : m.baseAt;
      map.set(m.id, out);
    } else {
      // web có bản mới hơn → lấy bản web + gộp những gì máy này đã học
      map.set(m.id, { ...mergeLearned(w, m), source: 'web+local', baseAt: wAt, stats: m.stats || w.stats });
    }
  }
  return [...map.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// xuất thư viện gốc (máy chủ): đóng dấu thời gian mới → mọi máy nhận ra có bản mới và tự cập nhật
export function exportLibrary(logos) {
  const now = Date.now();
  const clean = logos.filter((m) => !m.deleted).map(({ source, baseAt, ...m }) => ({ ...m, updatedAt: now }));
  return JSON.stringify({ app: 'xoa-logo', version: 1, exportedAt: new Date(now).toISOString(), logos: clean });
}
// xuất "dữ liệu đã học" của máy thường để gửi về máy chủ gộp
export async function exportLearning() {
  const local = (await localLogos()).map(({ source, samples, preview, ...m }) => m);
  return JSON.stringify({ app: 'xoa-logo', type: 'learning', exportedAt: new Date().toISOString(), logos: local });
}
