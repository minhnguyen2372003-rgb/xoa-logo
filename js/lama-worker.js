// lama-worker.js — thêm 1 "bộ AI vẽ lại" chạy song song trong luồng nền riêng.
// Dùng ĐÚNG mã vẽ lại của lama.js (cùng mô hình, cùng cách ghép mảnh) → kết quả như bộ AI chính, chỉ nhanh hơn.
import { loadLama, lamaInpaint, lamaInpaintTiles } from './lama.js';

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      self.__lamaThreads = m.threads;
      await loadLama(m.url); // mô hình đã có sẵn trong máy (bộ AI chính tải trước) → chỉ đọc lại, không tải mạng
      self.postMessage({ type: 'ready' });
      return;
    }
    if (m.type === 'run') {
      const tiles = m.tiles.map((t) => ({ rgba: new Uint8ClampedArray(t.buf), mask: new Uint8Array(t.mask), w: t.w, h: t.h }));
      if (m.single) await lamaInpaint(tiles[0].rgba, tiles[0].w, tiles[0].h, tiles[0].mask);
      else await lamaInpaintTiles(tiles);
      const bufs = tiles.map((t) => t.rgba.buffer);
      self.postMessage({ type: 'done', key: m.key, bufs }, bufs);
    }
  } catch (err) {
    self.postMessage({ type: 'error', key: m.key, error: String(err?.message || err) });
  }
};
