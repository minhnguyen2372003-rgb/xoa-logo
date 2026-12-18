# Xóa logo hàng loạt

Web tĩnh, chạy 100% trên trình duyệt: không máy chủ, không tải ảnh lên đâu, **không tốn phí**.
Mở link là dùng được trên máy tính, laptop, điện thoại.

## Cách hoạt động

| Bước | Kỹ thuật | Ghi chú |
|---|---|---|
| Học logo | Căn chỉnh nhiều ảnh mẫu → **trung vị gradient** để triệt tiêu nền → dựng lại hình logo (Poisson) | Logo tách ra gọn, không lem nền |
| Ước lượng | Độ trong suốt (alpha) + màu watermark **từng pixel** | Học càng nhiều nền khác nhau càng chuẩn |
| Quét vị trí | So khớp đa tỉ lệ trên biên độ gradient, ưu tiên **vùng quét** (mặc định góc dưới phải), tinh chỉnh 2 lần tới dưới 1 pixel | Logo to nhỏ khác nhau vẫn tìm được |
| Xóa | **Đảo trộn alpha**: tính lại đúng màu gốc phía dưới watermark bán trong suốt | Giữ nguyên texture thật, không bịa |
| Vẽ lại | Phần đặc/viền còn sót: **PatchMatch đa tầng** chép mảnh texture thật xung quanh (kiểu Spot Healing / Content-Aware) | Sửa tay thêm: cọ xóa, hoặc AI LaMa |
| Logo đặc (huy hiệu) | Logo đục ≥ 50% (vd. huy hiệu "AI" nền xám) được **vẽ lại toàn bộ** thay vì gỡ ngược; luôn kiểm tra trước/sau, không quét toàn ảnh, bỏ qua kích thước quá nhỏ | Tránh xóa nhầm chi tiết ảnh |
| Logo dời chỗ / đổi cỡ | Nếu vị trí đã nhớ trống mà chỗ khác khớp rõ → xóa ở chỗ đó (đánh dấu ↗) | Vd. ảnh có thêm huy hiệu nên ✦ bị đẩy lên |
| **Quy luật vị trí** (cỡ ảnh chưa gặp) | Từ ≥ 2 cỡ ảnh đã nhớ, web tự suy ra quy luật: logo cùng cỡ pixel & cách góc cố định (huy hiệu "AI"), hoặc co giãn theo ảnh; app có 2 kiểu đóng dấu (✦ nhỏ / ✦ co giãn) thì học cả 2 kiểu. Ảnh cỡ mới → thử đúng chỗ theo quy luật, có logo thật mới xóa | Thẻ logo hiện "📐 Đã học quy luật vị trí" |
| **Nhiều loại logo** trên 1 ảnh | Gỡ logo bán trong suốt (✦) trước, huy hiệu đặc sau; khi vẽ lại 1 logo **không chép mẫu từ logo khác** còn nằm cạnh; 2 loại nhận trùng 1 chỗ → giữ kết quả chắc hơn | Vd. ✦ nằm sát huy hiệu "AI" |
| **Logo chồng lên nhau** | Tìm huy hiệu đặc **trước**, "che" vùng huy hiệu rồi mới tìm ✦; ✦ nằm đè lên huy hiệu được tìm riêng bằng cách **chỉ so phần ✦ còn lộ ra** (cần lộ ≥ 30%). Gỡ ✦ rồi vẽ lại huy hiệu đè lên | ✦ quá mờ trên nền thô → không xóa đại, ảnh báo "Nghi ngờ" để sửa tay |
| Huy hiệu kiểu kính mờ | Nền bên trong bị làm nhòe nên không gỡ ngược được → vẽ lại cả huy hiệu + viền bóng mảnh; **nhìn xuyên kính** lấy lại màu/độ sáng thật của nền phía sau, **chọn mảnh chép có độ gồ ghề giống xung quanh** (nền đá vụn, bê tông không bị mảng mịn lì) | |
| **AI tự vẽ lại** (mặc định bật) | Vùng huy hiệu đặc đã xóa được **AI LaMa** vẽ lại ngay trong lúc xóa hàng loạt (giống Magic Eraser / Remove Tool). Chỉ gửi mảnh nhỏ quanh huy hiệu, **ghép 4 mảnh / 1 lần chạy**, chạy nhiều luồng CPU → ~2 giây/ảnh. Lần đầu tải mô hình ~200MB (lưu sẵn trong máy, lần sau mở tức thì, chạy offline). Lỗi/mất mạng → tự dùng cách chép texture. **Ngôi sao ✦** vẫn được gỡ ngược (giữ texture thật); web tự đo vệt còn sót sau khi gỡ (mảng loang, nhiễu hạt, viền tối/sáng, sao đóng gần đục ≥ 45%) → chỗ nào còn vệt thì AI vẽ lại riêng chỗ đó. Mỗi lần AI vẽ chỉ đụng vùng của đúng logo đó, không lấn sang logo bên cạnh | Tắt ở ⚙ Cài đặt xóa → "Vẽ lại vùng huy hiệu đã xóa: Nhanh" |
| Vết ✦ **rất mờ / khuyết / chồng lệch** còn sót | Sau khi gỡ, web đo vệt còn lại: vệt rõ → AI tự vẽ lại; vệt gần ngưỡng → ảnh báo **Nghi ngờ** ("⚠ có thể còn vết mờ quanh logo"). Khi bạn tô cọ (kể cả **ngoài khung logo**, ví dụ mũi ✦ lòi lên trên huy hiệu, ✦ mờ thứ 2 chồng lệch), web nhớ **hình dạng vết** theo vị trí so với logo. Ảnh sau: AI vẽ lại chỗ đó **chỉ khi ở đó có vết sáng giống hình đã học** → không đụng vân đá, ron gạch, mép kính | Sửa tay tô **1 lần** cho mỗi kiểu vết (nên chọn cọ AI LaMa). Cần bật "Vẽ lại vùng đã xóa: AI LaMa" trong ⚙ Cài đặt xóa |
| **✦ nhạt trên nền có sọc / vân** (sàn gỗ, gạch, bóng đổ) | So hình thường bị vân nền lấn át → web chấm thêm **điểm viền**: ngay trong viền ✦ có sáng hơn ngay ngoài viền không. ✦ thật: ~95% điểm viền sáng hơn; vân nền chỉ ~50–70%. Không còn chỗ nào chắc chắn → web dò lại cả vùng quét bằng điểm viền (quanh cỡ logo đã biết). ✦ tìm theo cách này được **tự đo độ đậm** trên chính ảnh đó | Hết bỏ sót ✦ dời chỗ/đổi cỡ (ảnh `fashion-swap`, `amy_dna`) |
| **Chống xoá nhầm** | Chỗ khớp yếu mà điểm viền không sáng hơn nền (túi xách, hoa văn vải…) → bỏ, không xoá. Logo lặp lại nhỏ hơn 0.55× logo chính → bỏ | |
| Logo **lặp lại** trên 1 ảnh | Tìm thấy logo chính → tự quét kỹ ô nhỏ xung quanh (cỡ 0.6–1.7× logo chính) tìm thêm tối đa 2 logo cùng loại; mỗi logo thêm đều kiểm tra trước/sau, không có thì trả lại ảnh gốc | Vd. ảnh qua app AI 2 lần → 2 ngôi sao ✦ chồng lệch, to nhỏ khác nhau |

Thư viện đóng gói sẵn 2 logo: **Gemini ✦** và **Huy hiệu "AI"** (góc dưới phải).

Kết quả tự kiểm tra (ảnh tổng hợp, watermark trắng 45%, nền nhiều chi tiết, logo to nhỏ 0.5×–2.2×):
nhận diện đúng **8/8**, vùng logo từ **21.7 dB → 39.8 dB PSNR** (≥ 38 dB gần như không thấy bằng mắt).

## Đưa lên GitHub Pages (miễn phí, 1 lần)

1. Tạo tài khoản tại github.com (nếu chưa có) → **New repository** → tên ví dụ `xoa-logo` → *Public* → Create.
2. Trong repo: **Add file → Upload files** → kéo nội dung thư mục này (gồm `index.html`, `css/`, `js/`, `library/`, `sw.js`, `manifest.webmanifest`, `icon.svg`, `.nojekyll`) → *Commit changes*.
   ⚠ **KHÔNG tải lên file `KHONG-TAI-LEN-ma-quan-ly.txt`** (chứa mã quản lý máy chủ).
3. **Settings → Pages** → *Source: Deploy from a branch* → Branch `main` / `(root)` → Save.
4. Sau ~1 phút có link: `https://<tên-tài-khoản>.github.io/xoa-logo/` — mở trên mọi thiết bị.
   Trên Chrome/Edge bấm biểu tượng "Cài đặt ứng dụng" ở thanh địa chỉ để dùng như phần mềm, chạy được cả khi mất mạng.

## Giao diện

- **Sáng / Tối**: nút ☀ / ☾ ở góc trên phải (mặc định Tối, web nhớ lựa chọn). Màn hình xem lớn luôn nền tối để nhìn ảnh chuẩn màu.
- **Xóa hàng loạt**: cài đặt nằm ở **thanh bên trái** (bấm *Thu gọn «* để còn dải hẹp ⚙, bấm ⚙ để mở lại); bên phải là ô thả ảnh, **bảng tiến độ** (đang xử lý mấy/bao nhiêu, %, đã chạy, còn khoảng bao lâu, giây/ảnh) và các ô đếm **✓ Đạt · ⚠ Nghi ngờ · ○ Không thấy logo** — bấm ô đếm để lọc nhanh. Thanh trượt ▫—◻ chỉnh **cỡ ảnh xem trước**.
- **Điện thoại**: các tab nằm thành hàng dưới thanh trên, cài đặt thu thành 1 dòng tóm tắt bấm để mở, nút to dễ bấm.
- **Tên / logo thương hiệu**: sửa `BRAND` trong `js/config.js` — `name` là tên web; muốn dùng logo riêng thì chép file ảnh vuông (PNG/SVG) vào thư mục web và ghi tên file vào `logo` (để trống = biểu tượng ◆).

## Quy trình hằng ngày

1. **Tab 1 – Thư viện logo → + Dạy logo mới**: thả 8–30 ảnh có cùng logo, khoanh logo trên ảnh đầu → *Bắt đầu học* → xem thử → bỏ tích ảnh căn sai → *Lưu*.
   Ảnh có **2 logo trở lên**: kéo chuột khoanh tiếp từng logo (đánh số 1, 2, 3…; *↶ Bỏ vùng khoanh cuối* nếu khoanh sai). Mỗi logo thành 1 mẫu học riêng; logo nằm ngoài vùng quét được thêm thành điểm quét phụ, và số logo tối đa mỗi ảnh tự tăng theo.
2. **Thả ảnh/thư mục vào bất kỳ đâu trên trang** → web tự chuyển sang tab 2 và **tự xóa logo ngay** (tắt được ở mục "Thả ảnh vào là tự xóa"). Thả thêm trong lúc đang chạy cũng được.
3. **Bấm vào ảnh bất kỳ để xem lớn**: kéo vạch giữa để so sánh trước/sau, hoặc xem *Cạnh nhau*; lăn chuột phóng to, kéo để di chuyển, nhấp đúp = 100%. Phím: ← → đổi ảnh · Space giữ = xem ảnh gốc · F = phóng tới vùng logo · Enter = ✓ Đạt · E = sửa tay · Esc đóng.
4. Lọc "Nghi ngờ" → xem lớn → **✓ Đạt** hoặc **Sửa tay** / **✗ Không có logo** → *Tải tất cả (ZIP)*.
5. **Tab 3 – Sửa tay**: *Khoanh vùng logo đã học* (tự áp model), hoặc *Cọ xóa* tô lên chỗ còn sót. Xong bấm **✓ Lưu & quay lại ảnh này** (Ctrl+Enter) → về đúng ảnh đó ở tab 2 (viền xanh nháy), hoặc mở lại xem lớn nếu bạn vào Sửa tay từ đó.
6. Khung **⚙ Cài đặt xóa** ở tab 2 bấm để thu gọn/mở; khi gọn chỉ hiện 1 dòng tóm tắt. Web nhớ lựa chọn này.

## Web tự học từ mỗi lần bạn sửa

| Bạn làm | Web học được | Lần sau |
|---|---|---|
| Tô cọ lên chỗ còn sót quanh logo | Ghi nhớ vùng đó trong hình logo; vết **ngoài** khung logo (✦ mờ chồng lệch, mũi ✦ khuyết) được nhớ **thành từng kiểu riêng** (tối đa 8 kiểu) | Ảnh có vết giống 1 kiểu đã học → AI tự vẽ lại; tô 1 lần cho mỗi kiểu vết là đủ. Kiểu **✦ mờ chồng lệch** (sao thứ 2 chỉ còn viền, nằm trên/cạnh sao chính) đã **đóng gói sẵn** trong `library.json` — mọi máy tự xoá, không cần tô; kiểu đóng gói luôn được gộp vào bản học riêng của từng máy |
| Khoanh logo bị bỏ sót (tool "Khoanh vùng logo đã học") | Thêm ảnh mẫu, học lại hình/độ mờ, nhớ thêm điểm quét, nới cỡ logo, hạ ngưỡng nếu cần | Tự tìm thấy logo ở vị trí/cỡ đó |
| Bấm "✗ Không có logo ở đây" | Nâng ngưỡng nhận diện (hoặc quên vị trí đã nhớ nếu xoá theo vị trí) | Bớt nhận nhầm |
| Dạy logo / **mỗi lần chạy** hàng loạt | 📍 Nhớ vị trí cố định cho cỡ ảnh mới, tinh chỉnh vị trí đã nhớ (bỏ qua kết quả lệch xa), đếm số ảnh đã xóa | Ảnh cùng cỡ xoá đúng chỗ, kể cả khi logo chìm hẳn vào nền sáng |
| Xem lớn và bấm **✓ Đạt** | Xác nhận đúng chỗ: củng cố vị trí, hạ mức "nghi ngờ" cho trường hợp tương tự | Bớt ảnh bị đánh nghi ngờ |

- Mỗi lần học hiện thông báo xanh trong tab Sửa tay; bấm **Quên lần học vừa rồi** nếu lỡ tay.
- **Logo lặp lại bị sót** (vd. ngôi sao ✦ thứ 2 quá to/quá nhỏ/quá mờ): mở *Sửa tay* → *Khoanh vùng logo đã học* quanh ngôi sao còn sót. Web nhận ra đây là logo lặp lại (ảnh đã có ✦ chính) → ghi nhớ cỡ đó và hạ ngưỡng tìm quanh logo chính, **không** đổi vị trí cố định. Bấm *✗ Không có logo ở đây* nếu web xóa nhầm → quét quanh chặt lại.
- Thẻ logo ở tab 1 hiện "Đã học từ N lần tô · N lần khoanh · N logo lặp lại…", "📍 Nhớ vị trí cố định cho N cỡ ảnh" (nút **quên** nếu logo của bạn không đứng yên 1 chỗ), và nút xóa các điểm quét đã học.
- Xoá theo vị trí đã nhớ luôn được **kiểm tra trước/sau**: nếu chỗ đó vốn không có logo (gỡ xong bị tối đi), web trả lại nguyên ảnh.
- **Độ đậm tự đo từng ảnh**: cùng một logo lúc mờ 30%, lúc gần đặc — web đo lại độ đậm trên từng ảnh; phần gần đặc được vẽ lại bằng texture xung quanh thay vì gỡ ngược (tránh nhiễu).
- **File logo gốc**: chọn ở bảng "Dạy logo mới" → hình logo chính xác tuyệt đối, không cần khoanh. Nhận 2 loại:
  - PNG nền trong suốt (web đo độ mờ từ 3–5 ảnh mẫu);
  - **ảnh logo đóng trên nền đen (hoặc trắng) trơn** — web tách hình VÀ đo luôn độ mờ thật (vd. ✦ Gemini: chụp/xuất 1 ảnh đen tuyền có watermark).
- Những gì web học nằm trong trình duyệt của máy đó → máy chủ nhớ **Xuất thư viện** và cập nhật lên web; máy thường bấm **📤 Gửi dữ liệu học** gửi về máy chủ.
- Ảnh/thư mục dùng làm ảnh mẫu **xóa được**, web không bị ảnh hưởng (những gì cần đã nằm trong thư viện). Nên nén ZIP cất lại để sau này chỉnh/kiểm tra web.

## Máy chủ & máy thường (chỉ máy chủ quản lý thư viện logo)

| | Máy chủ | Máy thường |
|---|---|---|
| Tab **Thư viện logo** (dạy / sửa / xoá logo, xuất / nhập thư viện) | ✅ | ẩn |
| **Xóa hàng loạt**, **Sửa tay**, học khi sửa | ✅ | ✅ (học riêng cho máy đó) |
| Nút **📤 Gửi dữ liệu học** | — | ✅ |

- **Bật máy chủ**: mở web 1 lần bằng đường dẫn có `?quanly=<mã>` (mã + đường dẫn nằm trong file `KHONG-TAI-LEN-ma-quan-ly.txt`, chỉ chủ web giữ). Góc trên hiện **🛡 Máy chủ**; nút *Thoát* để trả về máy thường. Máy đã dạy thư viện từ trước tự thành máy chủ.
- Mã chỉ để **tránh người khác lỡ tay sửa thư viện** — web tĩnh không có mật khẩu thật. Thư viện gốc trên web vẫn an toàn vì chỉ người có quyền vào GitHub mới thay được `library.json`.
- **Đồng bộ**: thư viện của máy chủ luôn được ưu tiên. Khi máy chủ cập nhật `library.json` mới, mọi máy tự lấy bản mới ở lần mở sau và **gộp thêm** những gì máy đó tự học (vị trí cỡ ảnh mới, kiểu vết, điểm quét, vùng hay tô lại) — không mất, không cần dạy lại.
- **Gom kinh nghiệm từ máy thường**: máy thường bấm **📤 Gửi dữ liệu học** → được file `du-lieu-hoc-<ngày>.json` → gửi cho máy chủ → máy chủ bấm **Nhập thư viện** chọn file đó → web **gộp thêm** (không thay hình logo, không đổi ngưỡng) → máy chủ **Xuất thư viện** và cập nhật lên web.

## Cập nhật thư viện cho mọi thiết bị (máy chủ)

1. Máy chủ: tab 1 → **Xuất thư viện** → được file `library.json` (được đóng dấu thời gian mới).
2. Trên GitHub: vào thư mục `library/` → *Add file → Upload files* → tải `library.json` đè lên → Commit.
3. Mọi thiết bị mở lại link là có thư viện mới (nhãn **WEB**).

## Chất lượng ảnh

- **Chỉ vùng logo thay đổi.** Ảnh đọc vào giữ đúng màu số của file (không chuyển hệ màu); mỗi ảnh kết quả ghi "🔒 chỉ đổi x% (vùng logo)" — đo trực tiếp bằng cách so từng điểm ảnh với file gốc.
- **PNG: phần ngoài vùng logo giống file gốc tới từng điểm ảnh.** Web tự mã hoá PNG (không qua canvas), nén không mất dữ liệu — file thường còn nhẹ hơn file gốc.
- **Giữ thông tin file gốc:** hồ sơ màu (ICC), DPI, EXIF (chiều xoay đặt lại cho khớp ảnh), XMP, IPTC, chữ mô tả, và Content Credentials (C2PA) của file gốc đều được chép sang file mới (PNG, JPG, WebP). Lưu ý: chữ ký C2PA gắn với ảnh gốc, nên sau khi sửa ảnh, công cụ kiểm tra C2PA sẽ báo ảnh đã bị chỉnh.
- **JPG/WebP:** định dạng nén có mất dữ liệu nên khi lưu, cả ảnh được nén lại 1 lần ở chất lượng 100 (mắt thường không phân biệt được). Sửa tay rồi lưu không bị nén chồng lần 2: ngoài vùng logo web lấy lại điểm ảnh của file gốc.
- Ảnh PNG 16-bit được lưu 8-bit (trình duyệt chỉ đọc được 8-bit) — web ghi cảnh báo ngay dưới ảnh đó.

## Cấu trúc

```
index.html          giao diện
css/style.css       giao diện sáng/tối
js/imageops.js      nhận diện, xóa, vẽ lại (thuật toán lõi)
js/learn.js         học logo từ nhiều ảnh mẫu
js/worker.js        xử lý song song nhiều luồng
js/store.js         thư viện logo (trình duyệt + library/library.json)
js/lama.js          AI LaMa (tùy chọn, tải ~200MB lần đầu)
library/library.json  thư viện logo đóng gói cho mọi thiết bị
test/selftest.html  tự kiểm tra thuật toán bằng ảnh tổng hợp
```

Chạy thử trên máy: cần một web server tĩnh (không mở trực tiếp file `index.html` được vì dùng Web Worker).
