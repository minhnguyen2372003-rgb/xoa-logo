// sw.js - cho phép mở web khi mất mạng và cài như ứng dụng
const V = 'xoa-logo-v26';
const SHELL = ['./', 'index.html', 'css/style.css', 'css/fonts.css', 'fonts/bevietnampro-400-latin.woff2', 'fonts/bevietnampro-400-vietnamese.woff2', 'fonts/bevietnampro-500-latin.woff2', 'fonts/bevietnampro-500-vietnamese.woff2', 'fonts/bevietnampro-600-latin.woff2', 'fonts/bevietnampro-600-vietnamese.woff2', 'fonts/bevietnampro-700-latin.woff2', 'fonts/bevietnampro-700-vietnamese.woff2', 'fonts/playfairdisplay-500-800-latin.woff2', 'fonts/playfairdisplay-500-800-vietnamese.woff2', 'js/app.js', 'js/imageops.js', 'js/learn.js', 'js/store.js', 'js/lama.js', 'js/worker.js', 'js/feedback.js', 'js/fileio.js', 'js/config.js', 'js/pool.js', 'js/lama-worker.js', 'library/library.json', 'manifest.webmanifest', 'icon.svg'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V && k !== 'xoa-logo-models').map((k) => caches.delete(k)))));
  self.clients.claim();
});
// Thêm 2 header "cách ly" (COOP/COEP) cho trang → trình duyệt cho phép AI LaMa chạy NHIỀU LUỒNG CPU cùng lúc
// (nhanh hơn nhiều lần). GitHub Pages không tự đặt được header này nên service worker đặt hộ.
function isolate(r) {
  if (!r || r.status === 0) return r;
  const h = new Headers(r.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}
// Ưu tiên mạng (để luôn lấy bản mới nhất + thư viện logo mới), mất mạng thì dùng bản đã lưu.
// cache:'no-cache' = luôn hỏi lại máy chủ (GitHub Pages cho trình duyệt giữ file 10 phút → cập nhật xong vẫn thấy giao diện cũ).
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const fresh = e.request.mode === 'navigate' ? new Request(u.href, { cache: 'no-cache', credentials: 'same-origin' }) : new Request(e.request, { cache: 'no-cache' });
  e.respondWith(fetch(fresh).then((r) => {
    if (r.ok) { const cp = r.clone(); caches.open(V).then((c) => c.put(e.request, cp)); }
    return isolate(r);
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(isolate)));
});
