#!/usr/bin/env python3
"""Đọc % pin xe điện qua cổng OBD bằng adapter ELM327 (USB / Bluetooth / Wi-Fi).

Chỉ gửi lệnh ĐỌC (OBD service 01 và UDS service 22), không ghi gì vào xe.

    python3 obd_pin.py --gia-lap                      # chạy thử không cần xe
    python3 obd_pin.py --cong /dev/tty.OBDII          # cổng serial (Windows: COM5)
    python3 obd_pin.py --cong socket://192.168.0.10:35000   # adapter Wi-Fi

Mặc định đọc PID chuẩn 01 5B. Nếu xe không hỗ trợ, cần địa chỉ BMS và mã DID
của hãng:  --header 7E4 --did XXXX --byte 0 --so-byte 1 --he-so 0.5
"""
import argparse
import re
import sys
import time


class LoiOBD(Exception):
    pass


class ELM327:
    def __init__(self, cong, baud=38400):
        try:
            import serial
        except ImportError:
            raise LoiOBD("Thiếu thư viện pyserial. Cài bằng: pip3 install pyserial")
        self.s = serial.serial_for_url(cong, baudrate=baud, timeout=0.2)

    def gui(self, lenh, cho=8.0):
        self.s.reset_input_buffer()
        self.s.write((lenh + "\r").encode("ascii"))
        buf, het_han = b"", time.time() + cho
        while b">" not in buf:
            if time.time() > het_han:
                raise LoiOBD(f"Adapter không trả lời lệnh {lenh}")
            buf += self.s.read(256)
        return buf.decode("ascii", "ignore").replace(">", "")


class GiaLap:
    """Giả lập một xe có hỗ trợ PID 01 5B, pin tụt dần."""

    def __init__(self):
        self.pin = 0xC8  # khoảng 78 %

    def gui(self, lenh, cho=8.0):
        if lenh == "0100":
            return "41 00 00 00 00 01\r"
        if lenh == "0120":
            return "41 20 00 00 00 01\r"
        if lenh == "0140":
            return "41 40 00 00 00 20\r"  # bit của PID 5B
        if lenh == "015B":
            self.pin = max(0, self.pin - 1)
            return f"41 5B {self.pin:02X}\r"
        return "OK\r"


def tach_byte(tra_loi):
    """Đổi câu trả lời của ELM327 thành danh sách các bản tin (mỗi bản tin là bytes)."""
    ban_tin, nhieu_khung, do_dai = [], "", None
    for dong in re.split(r"[\r\n]+", tra_loi.upper()):
        dong = dong.strip().replace(" ", "")
        if not dong or dong.startswith("SEARCHING"):
            continue
        if re.fullmatch(r"[0-9A-F]{3}", dong):          # độ dài bản tin nhiều khung
            do_dai = int(dong, 16)
        elif re.fullmatch(r"[0-9A-F]:[0-9A-F]+", dong):  # một khung trong bản tin
            nhieu_khung += dong[2:]
        elif re.fullmatch(r"(?:[0-9A-F]{2})+", dong):
            ban_tin.append(bytes.fromhex(dong))
    if nhieu_khung:
        ban_tin.append(bytes.fromhex(nhieu_khung)[:do_dai])
    return ban_tin


def hoi(xe, lenh):
    """Gửi lệnh đọc, trả về phần dữ liệu sau phần lặp lại mã lệnh."""
    if lenh[:2] not in ("01", "22"):
        raise LoiOBD("Chỉ cho phép lệnh đọc (service 01 / 22)")
    tra_loi = xe.gui(lenh)
    goc = bytes.fromhex(lenh)
    dau = bytes([goc[0] + 0x40]) + goc[1:]
    for tin in tach_byte(tra_loi):
        if tin.startswith(dau):
            return tin[len(dau):]
    for tin in tach_byte(tra_loi):
        if len(tin) >= 3 and tin[0] == 0x7F and tin[2] != 0x78:
            raise LoiOBD(f"Xe từ chối lệnh {lenh} (mã lỗi 0x{tin[2]:02X})")
    raise LoiOBD(f"Không có dữ liệu cho lệnh {lenh}: {tra_loi.strip()!r}")


def khoi_tao(xe, header=None):
    for lenh in ("ATZ", "ATE0", "ATL0", "ATH0", "ATCAF1", "ATSP0"):
        xe.gui(lenh)
    if header:
        xe.gui("ATSP6")  # CAN 11 bit, 500 kbit/s
        xe.gui("ATSH" + header)


def ho_tro_5b(xe):
    """Kiểm tra bitmap xem xe có khai báo hỗ trợ PID 5B không."""
    try:
        bitmap = hoi(xe, "0140")
    except LoiOBD:
        return False
    so = int.from_bytes(bitmap[:4], "big")
    return bool(so >> (0x60 - 0x5B) & 1)


def doc_pin(xe, a):
    if a.did:
        du_lieu = hoi(xe, "22" + a.did)
        phan = du_lieu[a.byte:a.byte + a.so_byte]
        if len(phan) != a.so_byte:
            raise LoiOBD(f"Dữ liệu ngắn hơn dự kiến: {du_lieu.hex(' ')}")
        pin = int.from_bytes(phan, "big") * a.he_so + a.bu
    else:
        du_lieu = hoi(xe, "015B")
        if not du_lieu:
            raise LoiOBD("PID 5B trả về rỗng")
        pin = du_lieu[0] * 100 / 255
    if not 0 <= pin <= 100:
        raise LoiOBD(f"Giá trị {pin:.1f}% vô lý, sai DID hoặc công thức")
    return pin


def chay_cua_so(xe, a):
    import tkinter as tk

    cua_so = tk.Tk()
    cua_so.title("Kiểm tra pin xe điện" + (" (GIẢ LẬP)" if a.gia_lap else ""))
    so = tk.Label(cua_so, text="-- %", font=("Helvetica", 96, "bold"), width=6)
    so.pack(padx=20, pady=10)
    trang_thai = tk.Label(cua_so, text="Đang đọc...", wraplength=420)
    trang_thai.pack(pady=(0, 16))

    def cap_nhat():
        try:
            so.config(text=f"{doc_pin(xe, a):.1f} %")
            trang_thai.config(text="Cập nhật lúc " + time.strftime("%H:%M:%S"))
        except Exception as e:  # mất kết nối: báo lỗi, không để số cũ
            so.config(text="-- %")
            trang_thai.config(text=str(e))
        cua_so.after(2000, cap_nhat)

    cua_so.after(200, cap_nhat)
    cua_so.mainloop()


def main():
    p = argparse.ArgumentParser(description="Đọc % pin xe điện qua OBD")
    p.add_argument("--cong", help="cổng serial hoặc socket://ip:port")
    p.add_argument("--baud", type=int, default=38400)
    p.add_argument("--gia-lap", action="store_true", help="chạy thử không cần xe")
    p.add_argument("--cua-so", action="store_true", help="hiện cửa sổ số lớn")
    p.add_argument("--mot-lan", action="store_true", help="đọc một lần rồi thoát")
    p.add_argument("--header", help="địa chỉ CAN của BMS, ví dụ 7E4")
    p.add_argument("--did", help="DID UDS của hãng, 4 ký tự hex")
    p.add_argument("--byte", type=int, default=0)
    p.add_argument("--so-byte", type=int, default=1)
    p.add_argument("--he-so", type=float, default=1.0)
    p.add_argument("--bu", type=float, default=0.0)
    a = p.parse_args()
    if not (a.cong or a.gia_lap):
        p.error("cần --cong <cổng> hoặc --gia-lap")
    if a.did and not re.fullmatch(r"[0-9A-Fa-f]{4}", a.did):
        p.error("--did phải gồm đúng 4 ký tự hex")

    try:
        xe = GiaLap() if a.gia_lap else ELM327(a.cong, a.baud)
        khoi_tao(xe, a.header)
        if not a.did and not ho_tro_5b(xe):
            print("Cảnh báo: xe không khai báo hỗ trợ PID 01 5B, vẫn thử đọc.",
                  file=sys.stderr)
        if a.cua_so:
            chay_cua_so(xe, a)
            return
        while True:
            print(f"{time.strftime('%H:%M:%S')}  Pin: {doc_pin(xe, a):.1f} %", flush=True)
            if a.mot_lan:
                return
            time.sleep(2)
    except KeyboardInterrupt:
        pass
    except (LoiOBD, OSError) as e:
        sys.exit(f"Lỗi: {e}")


if __name__ == "__main__":
    main()
