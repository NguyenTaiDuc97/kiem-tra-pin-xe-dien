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

Danh sách gồm cả xe máy điện, nhưng xe máy điện: chưa hỗ trợ đọc xe thật. Cổng chẩn đoán có thể không phải OBD-II nên ELM327 có thể không kết nối được.

## Đọc mã lỗi

    python3 obd_pin.py --cong /dev/tty.OBDII --ma-loi

Chỉ đọc mã lỗi OBD chuẩn (service 03), không xóa lỗi. Tên lỗi tra từ `du_lieu_noi_bo/*.csv` (cột `ma,ftb,ecu,ten`). Thư mục này chứa dữ liệu nội bộ, không đưa lên repo công khai.

## Giới hạn

- Mặc định đọc PID chuẩn `01 5B`. Chưa biết xe VinFast có hỗ trợ không.
- Nếu không hỗ trợ, cần địa chỉ BMS (`--header`) và mã dữ liệu của hãng (`--did`, `--byte`, `--so-byte`, `--he-so`, `--bu`).
- Chưa thử với adapter và xe thật. Đối chiếu kết quả với % trên màn hình xe.
