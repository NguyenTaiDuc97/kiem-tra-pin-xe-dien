# Kiểm tra pin xe điện (EV Battery Check v2)

Ứng dụng web & công cụ Python chẩn đoán sức khỏe pin xe điện VinFast qua cổng OBD-II bằng adapter **ELM327 (USB / Bluetooth SPP / Bluetooth BLE / Wi-Fi)**.  
Khóa cứng chế độ **chỉ đọc an toàn** (`AT`, `01xx`, `03`, `07`, `09xx`, `1902xx`, `22xxxx`) — không ghi, không xóa lỗi, không can thiệp ECU.

## Tính năng chính (v2)

1. **Dashboard sức khỏe pin toàn diện**
   - Hiển thị trực quan **SoC (%)**, **SoH (%)**, **Quãng đường ước tính (km)**, **Công suất sạc/xả (kW)**, **Điện áp tổng (V)**, **Dòng điện (A)**, **Lệch áp Cell ΔV (mV)**, **Nhiệt độ pin Min/Max (°C)**, **Ắc quy phụ 12V**, **ODO / Chu kỳ sạc** và **VIN**.
   - Tự động chấm điểm & đánh giá nhanh tình trạng pin (ngưỡng bảo hành 70%, cân bằng cell, nhiệt độ, ắc quy 12V).
   - Biểu đồ thời gian thực (Canvas HiDPI) & xuất biên bản kiểm tra pin dạng **Ảnh PNG (gửi Zalo)**, **PDF (In)**, **CSV** và **JSON**.
2. **Hỗ trợ đủ 4 nguồn kết nối**
   - **Web Serial API** (USB / Bluetooth SPP trên Chrome/Edge máy tính, tự dò baud `38400/115200/9600`).
   - **Web Bluetooth (BLE)** (trực tiếp trên Chrome Android / Laptop với Vgate iCar Pro BLE 4.0, Veepeak BLE+, OBDLink CX, Konnwei BLE...).
   - **Python Bridge (`obd_pin.py --web`)** cho adapter **Wi-Fi ELM327** (`socket://192.168.0.10:35000`) và cổng COM/USB ổn định.
   - **Chế độ Giả lập 4 kịch bản** (Pin khỏe, Đang sạc nhanh DC, Pin lão hóa, Cảnh báo lệch cell).
3. **OBD Scanner, Auto-Probe & Trình nạp cấu hình STP**
   - Auto-Probe 1 chạm kiểm tra adapter, PID chuẩn và quét các địa chỉ CAN Header BMS phổ biến.
   - Quét dải UDS DID (`22 XXXX`) an toàn & bộ giải mã Hex offline (hỗ trợ offset/số byte/signed/endian hoặc công thức kiểu Car Scanner `A, B, C...`).
   - Dán trực tiếp JSON thông số BMS trích từ tài liệu STP để chạy ngay trên trình duyệt và tải xuống file `xe.json` mới.
4. **Ước tính độ chai pin (SoH) & Chi phí sạc không cần OBD**
   - Tính SoH thực tế từ hóa đơn kWh tại trụ sạc V-Green hoặc quãng đường đi thực tế.
   - Tính thời gian sạc (có mô phỏng giảm công suất trên 80%), chi phí sạc V-Green / điện nhà và mức tiết kiệm so với xe xăng.
5. **PWA chạy offline** — cài ra màn hình chính điện thoại/máy tính, dùng tốt dưới hầm gửi xe không có mạng.

## Chạy cục bộ với Python Bridge (Wi-Fi / USB)

```bash
pip3 install pyserial

# Chạy thử không cần xe (mở giao diện v2 tại http://127.0.0.1:8765)
python3 obd_pin.py --gia-lap --web

# Adapter Wi-Fi ELM327
python3 obd_pin.py --cong socket://192.168.0.10:35000 --web

# Adapter USB / Bluetooth Serial (macOS: /dev/tty.OBDII, Windows: COM5)
python3 obd_pin.py --cong COM5 --web

# Xem danh sách xe & thông số trong xe.json
python3 obd_pin.py --ds-xe
```

## Cấu trúc dữ liệu `xe.json` (Chuẩn nạp từ STP)

Mỗi dòng xe trong `xe.json` lưu thông số kỹ thuật chuẩn (`specs`) và bộ định nghĩa PID/DID của BMS (`obd.pids`):

```json
"obd": {
  "protocol": "ATSP6",
  "tx_header": "7E4",
  "rx_filter": "7EC",
  "pids": {
    "soc": { "mode": "22", "did": "XXXX", "byte": 0, "so_byte": 2, "he_so": 0.1, "bu": 0, "unit": "%" },
    "soh": { "mode": "22", "did": "XXXX", "byte": 0, "so_byte": 2, "he_so": 0.1, "bu": 0, "unit": "%" },
    "pack_voltage": { "mode": "22", "did": "XXXX", "byte": 0, "so_byte": 2, "he_so": 0.1, "bu": 0, "unit": "V" },
    "pack_current": { "mode": "22", "did": "XXXX", "byte": 0, "so_byte": 2, "signed": true, "he_so": 0.1, "bu": 0, "unit": "A" }
  }
}
```
