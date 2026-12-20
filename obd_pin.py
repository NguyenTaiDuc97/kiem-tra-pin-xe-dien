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
import csv
import json
import pathlib
import re
import sys
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit


FILE_XE = pathlib.Path(__file__).with_name("xe.json")
CAU_HINH = ("header", "did", "byte", "so_byte", "he_so", "bu")


def doc_ds_xe():
    try:
        return json.loads(FILE_XE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        sys.exit(f"Lỗi đọc {FILE_XE.name}: {e}")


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
        if lenh == "03":
            return "43 01 0A 7D\r"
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


TRANG = """<!DOCTYPE html><meta charset="utf-8"><title>Kiểm tra pin xe điện</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;text-align:center;padding:24px">
<h3>__TIEU_DE__</h3>
<select id="xe" style="font-size:18px"></select>
<div id="so" style="font-size:96px;font-weight:bold;margin:24px">-- %</div>
<div id="tt">Đang đọc...</div>
<p id="ghi"></p>
<script>
const MAY = __XE_MAY__;
const xe = document.getElementById("xe"), so = document.getElementById("so"), tt = document.getElementById("tt");
for (const t of ["", ...__DS_XE__]) xe.add(new Option(t || "Chọn dòng xe", t));
xe.value = __XE__;
const ghi = document.getElementById("ghi");
xe.onchange = () => { so.textContent = "-- %"; ghi.textContent = MAY.includes(xe.value) ? "Xe máy điện: chưa hỗ trợ đọc xe thật. Cổng chẩn đoán có thể không phải OBD-II nên ELM327 có thể không kết nối được." : ""; };
xe.onchange();
async function doc() {
  try {
    const d = await (await fetch("/pin?xe=" + encodeURIComponent(xe.value))).json();
    so.textContent = d.loi ? "-- %" : d.pin.toFixed(1) + " %";
    tt.textContent = d.loi || "Cập nhật lúc " + new Date().toLocaleTimeString("vi-VN");
  } catch (e) {
    so.textContent = "-- %";
    tt.textContent = "Mất kết nối với chương trình";
  }
  setTimeout(doc, 2000);
}
doc();
</script>"""


def doc_ma_loi(xe):
    """Đọc mã lỗi đã lưu (OBD service 03, xe dùng CAN). Chỉ đọc, không xóa lỗi."""
    tra_loi = xe.gui("03")
    ban_tin = [t for t in tach_byte(tra_loi) if len(t) >= 2 and t[0] == 0x43]
    if not ban_tin:  # không trả lời KHÔNG có nghĩa là xe không lỗi
        raise LoiOBD(f"Không hộp điều khiển nào trả lời lệnh đọc lỗi: {tra_loi.strip()!r}")
    ma = []
    for t in ban_tin:
        for i in range(2, 2 + t[1] * 2, 2):
            cap = t[i:i + 2]
            if len(cap) < 2:
                raise LoiOBD(f"Dữ liệu mã lỗi bị thiếu: {t.hex(' ')}")
            ma.append("PCBU"[cap[0] >> 6] + f"{cap[0] & 0x3F:02X}{cap[1]:02X}")
    return ma


def tra_ten_loi(ma):
    """Tra tên trong các file du_lieu_noi_bo/*.csv (không đưa lên repo công khai)."""
    ten = []
    for f in sorted(FILE_XE.parent.glob("du_lieu_noi_bo/*.csv")):
        with f.open(encoding="utf-8-sig", newline="") as tep:
            ten += [f"{d['ecu']}: {d['ten']} (-{d['ftb']})" for d in csv.DictReader(tep) if d["ma"] == ma]
    return ten


def chay_web(xe, a, ds_xe):
    """Màn hình hiển thị chạy trên trình duyệt, chỉ mở cho chính máy này."""
    goc = {k: getattr(a, k) for k in CAU_HINH}
    dang_chon = [a.xe or ""]
    trang = (TRANG.replace("__TIEU_DE__", "GIẢ LẬP - số không phải của xe thật" if a.gia_lap else "Phần trăm pin")
             .replace("__DS_XE__", json.dumps(list(ds_xe), ensure_ascii=False))
             .replace("__XE_MAY__", json.dumps([t for t, c in ds_xe.items() if c["loai"] == "xe máy"], ensure_ascii=False))
             .replace("__XE__", json.dumps(a.xe or "", ensure_ascii=False)))

    class XuLy(BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == "/":
                self.tra("text/html", trang)
            elif url.path == "/pin":
                ten = parse_qs(url.query).get("xe", [""])[0]
                try:
                    if ten != dang_chon[0] and (not ten or ten in ds_xe):
                        for k in CAU_HINH:
                            setattr(a, k, ds_xe[ten][k] if ten else goc[k])
                        khoi_tao(xe, a.header)
                        dang_chon[0] = ten
                    kq = {"pin": doc_pin(xe, a)}
                except Exception as e:  # mất kết nối: báo lỗi, không để số cũ
                    kq = {"loi": str(e)}
                self.tra("application/json", json.dumps(kq))
            else:
                self.send_error(404)

        def tra(self, loai, noi_dung):
            self.send_response(200)
            self.send_header("Content-Type", loai + "; charset=utf-8")
            self.end_headers()
            self.wfile.write(noi_dung.encode("utf-8"))

        def log_message(self, *args):
            pass

    may_chu = HTTPServer(("127.0.0.1", a.cong_web), XuLy)
    dia_chi = f"http://127.0.0.1:{a.cong_web}"
    print(f"Mở {dia_chi} (Ctrl+C để thoát)", flush=True)
    if not a.khong_mo:
        webbrowser.open(dia_chi)
    may_chu.serve_forever()


def main():
    p = argparse.ArgumentParser(description="Đọc % pin xe điện qua OBD")
    p.add_argument("--cong", help="cổng serial hoặc socket://ip:port")
    p.add_argument("--baud", type=int, default=38400)
    p.add_argument("--gia-lap", action="store_true", help="chạy thử không cần xe")
    p.add_argument("--web", action="store_true", help="hiện số lớn trên trình duyệt")
    p.add_argument("--cong-web", type=int, default=8765)
    p.add_argument("--khong-mo", action="store_true", help="không tự mở trình duyệt")
    p.add_argument("--mot-lan", action="store_true", help="đọc một lần rồi thoát")
    p.add_argument("--header", help="địa chỉ CAN của BMS, ví dụ 7E4")
    p.add_argument("--did", help="DID UDS của hãng, 4 ký tự hex")
    p.add_argument("--byte", type=int, default=0)
    p.add_argument("--so-byte", type=int, default=1)
    p.add_argument("--he-so", type=float, default=1.0)
    p.add_argument("--bu", type=float, default=0.0)
    p.add_argument("--xe", help="dòng xe, xem --ds-xe")
    p.add_argument("--ds-xe", action="store_true", help="liệt kê các dòng xe")
    p.add_argument("--ma-loi", action="store_true", help="đọc mã lỗi rồi thoát")
    a = p.parse_args()
    ds_xe = doc_ds_xe()
    if a.ds_xe:
        for ten, c in ds_xe.items():
            print(f"{ten:28}{'đã thử xe thật' if c['da_thu_xe_that'] else 'chưa thử'}")
        return
    if a.xe:
        if a.xe not in ds_xe:
            p.error("không có dòng xe này, xem --ds-xe")
        # tham số gõ tay vẫn được ưu tiên hơn cấu hình trong xe.json
        if ds_xe[a.xe]["loai"] == "xe máy":
            print("Xe máy điện: chưa hỗ trợ đọc xe thật. Cổng chẩn đoán có thể không phải OBD-II nên ELM327 có thể không kết nối được.", file=sys.stderr)
        p.set_defaults(**{k: ds_xe[a.xe][k] for k in CAU_HINH})
        a = p.parse_args()
    if not (a.cong or a.gia_lap):
        p.error("cần --cong <cổng> hoặc --gia-lap")
    if a.did and not re.fullmatch(r"[0-9A-Fa-f]{4}", a.did):
        p.error("--did phải gồm đúng 4 ký tự hex")

    try:
        xe = GiaLap() if a.gia_lap else ELM327(a.cong, a.baud)
        khoi_tao(xe, a.header)
        if a.ma_loi:
            ds_ma = doc_ma_loi(xe)
            if not ds_ma:
                print("Các hộp đã trả lời không báo mã lỗi nào.")
            for ma in ds_ma:
                print(ma, "|", "; ".join(tra_ten_loi(ma)) or "chưa có trong bảng tra")
            return
        if not a.did and not ho_tro_5b(xe):
            print("Cảnh báo: xe không khai báo hỗ trợ PID 01 5B, vẫn thử đọc.",
                  file=sys.stderr)
        if a.web:
            chay_web(xe, a, ds_xe)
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
