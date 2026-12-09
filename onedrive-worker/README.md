# Hướng dẫn cài đặt Cloudflare Worker cho OneDrive (Miễn phí, 2 phút)

Bộ kết nối này giúp **DIPchonanh** đọc ảnh & video trực tiếp từ thư mục **OneDrive** (1drv.ms / onedrive.live.com) với gói miễn phí **100.000 lượt/ngày** của Cloudflare, không bị hết hạn link và hỗ trợ đầy đủ AI lọc khuôn mặt + AI lọc ảnh lỗi.

## Bước 1: Tạo Worker miễn phí trên Cloudflare
1. Đăng nhập [https://dash.cloudflare.com/](https://dash.cloudflare.com/) (tạo tài khoản miễn phí nếu chưa có).
2. Ở menu bên trái, chọn **Workers & Pages** → bấm **Create** → chọn **Create Worker** (hoặc **Start with Hello World!**).
3. Đặt tên (ví dụ: `dipchonanh-onedrive`) → bấm **Deploy**.

## Bước 2: Dán code Worker
1. Sau khi tạo xong, bấm **Edit code**.
2. Xóa toàn bộ code mẫu mặc định trong ô soạn thảo.
3. Mở file [`worker.js`](./worker.js), copy toàn bộ và dán vào → bấm **Deploy** (góc trên bên phải).
4. Copy đường link Worker của bạn (dạng: `https://dipchonanh-onedrive.<ten-tai-khoan>.workers.dev`).

## Bước 3: Gắn link Worker vào DIPchonanh
1. Mở file [`../config.js`](../config.js).
2. Dán đường link Worker vừa copy vào dòng:
   ```js
   onedriveWorkerUrl: 'https://dipchonanh-onedrive.<ten-tai-khoan>.workers.dev',
   ```
3. Lưu lại và đẩy lên GitHub.

## Bước 4: Cách chia sẻ thư mục OneDrive để tạo link chọn ảnh
1. Trên OneDrive, chuột phải vào thư mục ảnh của khách → **Share (Chia sẻ)**.
2. Chọn chế độ **Anyone with the link can view (Bất kỳ ai có liên kết đều có thể xem)**.
3. Copy link (`https://1drv.ms/f/...` hoặc `https://onedrive.live.com/...`) → dán thẳng vào ô **Link hoặc ID thư mục** trong `#admin` của DIPchonanh như bình thường!
