# Kiểm tra % pin xe điện qua cổng OBD

Đọc phần trăm pin bằng adapter ELM327 (USB / Bluetooth / Wi-Fi). Chỉ gửi lệnh đọc, không ghi gì vào xe.

## Cài đặt

    pip3 install pyserial

## Chạy

    python3 obd_pin.py --gia-lap --web                     # chạy thử không cần xe
    python3 obd_pin.py --cong /dev/tty.OBDII               # macOS (Windows: COM5)
    python3 obd_pin.py --cong socket://192.168.0.10:35000  # adapter Wi-Fi

## Chọn dòng xe

    python3 obd_pin.py --ds-xe
    python3 obd_pin.py --cong /dev/tty.OBDII --xe "VF 5 / Herio Green"

Cấu hình từng xe nằm trong `xe.json`. Hiện mọi xe đều dùng PID chuẩn (`did: null`) và **chưa xe nào được thử thật**. Khi có địa chỉ BMS và DID, điền vào `header`, `did` của xe đó.

Chỉ gồm ô tô điện. Xe máy điện chưa hỗ trợ.

## Giới hạn

- Mặc định đọc PID chuẩn `01 5B`. Chưa biết xe VinFast có hỗ trợ không.
- Nếu không hỗ trợ, cần địa chỉ BMS (`--header`) và mã dữ liệu của hãng (`--did`, `--byte`, `--so-byte`, `--he-so`, `--bu`).
- Chưa thử với adapter và xe thật. Đối chiếu kết quả với % trên màn hình xe.
