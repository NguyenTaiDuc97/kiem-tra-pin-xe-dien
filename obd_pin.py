#!/usr/bin/env python3
"""Đọc thông số pin xe điện qua cổng OBD bằng adapter ELM327 (USB / Bluetooth / Wi-Fi).

Chỉ gửi lệnh ĐỌC an toàn (AT, OBD service 01/03/07/09, UDS service 19/22),
tuyệt đối không ghi/xóa/can thiệp vào ECU xe.

    python3 obd_pin.py --gia-lap --web                    # chạy thử giao diện v2 không cần xe
    python3 obd_pin.py --cong /dev/tty.OBDII --web        # cổng serial (Windows: COM5)
    python3 obd_pin.py --cong socket://192.168.0.10:35000 --web  # adapter Wi-Fi (Bridge)

Mặc định đọc các PID/DID cấu hình trong xe.json (fallback PID chuẩn 01 5B).
"""
import argparse
import ast
import json
import math
import operator
import pathlib
import re
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit


BASE_DIR = pathlib.Path(__file__).resolve().parent
FILE_XE = BASE_DIR / "xe.json"
CAU_HINH = ("header", "did", "byte", "so_byte", "he_so", "bu")

STATIC_MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
}

SAFE_AT_RE = re.compile(
    r"^AT(Z|I|@1|D|E[01]|L[01]|S[01]|H[01]|CAF[01]|AL|DP|DPN|RV|"
    r"SP[0-9A-C]|SH[0-9A-F]{3,8}|CRA[0-9A-F]{0,8}|ST[0-9A-F]{2}|"
    r"AT[0-2]|CEA[0-9A-F]{0,2}|FC[A-Z0-9]{0,10})$"
)
SAFE_OBD_RE = re.compile(
    r"^(01[0-9A-F]{2}|03|07|09[0-9A-F]{2}|1902[0-9A-F]{2}|190A|22[0-9A-F]{4})$"
)


def doc_ds_xe():
    try:
        return json.loads(FILE_XE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        sys.exit(f"Lỗi đọc {FILE_XE.name}: {e}")


class LoiOBD(Exception):
    pass


def kiem_tra_lenh_an_toan(raw_cmd):
    cmd = re.sub(r"\s+", "", str(raw_cmd or "").strip().upper())
    if not cmd:
        raise LoiOBD("Lệnh rỗng")
    if SAFE_AT_RE.fullmatch(cmd) or SAFE_OBD_RE.fullmatch(cmd):
        return cmd
    raise LoiOBD(
        f"Chặn lệnh '{cmd}' để bảo vệ xe. Chỉ cho phép lệnh đọc (AT, 01xx, 03, 09xx, 1902xx, 22xxxx)."
    )


class ELM327:
    def __init__(self, cong, baud=38400):
        try:
            import serial
        except ImportError:
            raise LoiOBD("Thiếu thư viện pyserial. Cài bằng: pip3 install pyserial")
        self.s = serial.serial_for_url(cong, baudrate=baud, timeout=0.2)
        self.lock = threading.Lock()

    def gui(self, lenh, cho=8.0):
        lenh = kiem_tra_lenh_an_toan(lenh)
        with self.lock:
            self.s.reset_input_buffer()
            self.s.write((lenh + "\r").encode("ascii"))
            buf, het_han = b"", time.time() + cho
            while b">" not in buf:
                if time.time() > het_han:
                    raise LoiOBD(f"Adapter không trả lời lệnh {lenh}")
                buf += self.s.read(256)
            return buf.decode("ascii", "ignore").replace(">", "").strip()


class GiaLap:
    """Giả lập xe điện hỗ trợ cả OBD chuẩn (01 5B, 09 02) lẫn telemetry mở rộng."""

    def __init__(self):
        self.pin = 78.4
        self.tick = 0
        self.lock = threading.Lock()

    def gui(self, lenh, cho=8.0):
        lenh = kiem_tra_lenh_an_toan(lenh)
        with self.lock:
            if lenh in ("ATZ", "ATI"):
                return "ELM327 v1.5 (PYTHON-SIM)"
            if lenh == "ATDP":
                return "AUTO, ISO 15765-4 (CAN 11/500)"
            if lenh == "ATRV":
                return "13.5V"
            if lenh.startswith("AT"):
                return "OK"
            if lenh == "0100":
                return "41 00 00 00 00 01"
            if lenh == "0120":
                return "41 20 00 00 00 01"
            if lenh == "0140":
                return "41 40 00 00 00 20"
            if lenh == "015B":
                self.pin = max(5.0, self.pin - 0.1)
                raw = int(round(self.pin * 255 / 100))
                return f"41 5B {raw:02X}"
            if lenh in ("0902", "22F190"):
                return "014\r0: 62 F1 90 52 4C 4C\r1: 56 35 44 45 4D 4F 32\r2: 30 32 36 30 30 30 31"
            return "NO DATA"

    def lay_mau_day_du(self, specs):
        with self.lock:
            self.tick += 1
            self.pin = max(5.0, self.pin - 0.08)
            nominal_v = specs.get("nominal_v", 350)
            cells = specs.get("cells_series", 104)
            usable = specs.get("usable_kwh", 40.0)
            range_km = specs.get("range_km", 320)
            soh = 97.4
            current = round(34.0 + 14.0 * math.sin(self.tick * 0.5), 1)
            cell_avg = (nominal_v / cells) * (0.96 + 0.08 * (self.pin / 100.0))
            delta_mv = 14
            cell_max = round(cell_avg + delta_mv / 2000.0, 3)
            cell_min = round(cell_avg - delta_mv / 2000.0, 3)
            pack_v = round(cell_avg * cells, 1)
            power_kw = round((pack_v * current) / 1000.0, 2)
            return {
                "source": "bridge-sim",
                "timestamp": int(time.time() * 1000),
                "soc": round(self.pin, 1),
                "soc_bms": round(min(100.0, self.pin + 2.0), 1),
                "soh": soh,
                "pack_voltage": pack_v,
                "pack_current": current,
                "power_kw": power_kw,
                "cell_v_min": cell_min,
                "cell_v_max": cell_max,
                "cell_delta_mv": delta_mv,
                "temp_min": 30.1,
                "temp_max": 33.4,
                "aux_12v": 13.5,
                "odo": 18420,
                "charge_cycles": 112,
                "est_range_km": int(round(range_km * (self.pin / 100.0) * (soh / 100.0))),
                "energy_left_kwh": round(usable * (self.pin / 100.0) * (soh / 100.0), 1),
                "vin": "RLLV5DEMO20260001",
            }


def tach_byte(tra_loi):
    """Đổi câu trả lời của ELM327 thành danh sách các bản tin (mỗi bản tin là bytes)."""
    ban_tin, nhieu_khung, do_dai = [], "", None
    for dong in re.split(r"[\r\n]+", tra_loi.upper()):
        dong = dong.strip().replace(" ", "")
        if not dong or dong.startswith("SEARCHING"):
            continue
        if re.fullmatch(r"[0-9A-F]{3}", dong):
            if nhieu_khung:
                ban_tin.append(bytes.fromhex(nhieu_khung)[:do_dai])
                nhieu_khung = ""
            do_dai = int(dong, 16)
        elif re.fullmatch(r"[0-9A-F]:[0-9A-F]+", dong):
            nhieu_khung += dong[2:]
        elif re.fullmatch(r"(?:[0-9A-F]{2})+", dong):
            ban_tin.append(bytes.fromhex(dong))
    if nhieu_khung:
        ban_tin.append(bytes.fromhex(nhieu_khung)[:do_dai])
    return ban_tin


def hoi(xe, lenh):
    """Gửi lệnh đọc, trả về phần dữ liệu sau phần lặp lại mã lệnh."""
    lenh = kiem_tra_lenh_an_toan(lenh)
    if lenh[:2] not in ("01", "09", "22"):
        raise LoiOBD("Chỉ cho phép lệnh đọc dữ liệu (service 01 / 09 / 22)")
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


def _eval_ast(node, env):
    ops = {
        ast.Add: operator.add,
        ast.Sub: operator.sub,
        ast.Mult: operator.mul,
        ast.Div: operator.truediv,
        ast.USub: operator.neg,
        ast.UAdd: operator.pos,
    }
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return float(node.value)
    if isinstance(node, ast.Name) and node.id in env:
        return float(env[node.id])
    if isinstance(node, ast.BinOp) and type(node.op) in ops:
        return ops[type(node.op)](_eval_ast(node.left, env), _eval_ast(node.right, env))
    if isinstance(node, ast.UnaryOp) and type(node.op) in ops:
        return ops[type(node.op)](_eval_ast(node.operand, env))
    raise LoiOBD("Công thức giải mã không hợp lệ")


def giai_ma_gia_tri(du_lieu, pid_def):
    if not du_lieu:
        raise LoiOBD("Payload rỗng")
    formula = pid_def.get("formula")
    if formula:
        env = {chr(65 + i): du_lieu[i] for i in range(min(26, len(du_lieu)))}
        tree = ast.parse(formula.upper(), mode="eval")
        return _eval_ast(tree.body, env)

    offset = int(pid_def.get("byte", 0))
    so_byte = int(pid_def.get("so_byte", 1))
    phan = du_lieu[offset:offset + so_byte]
    if len(phan) != so_byte:
        raise LoiOBD(f"Dữ liệu ngắn hơn dự kiến: {du_lieu.hex(' ')}")
    endian = "little" if pid_def.get("endian") == "little" else "big"
    signed = bool(pid_def.get("signed", False))
    raw = int.from_bytes(phan, endian, signed=signed)
    return raw * float(pid_def.get("he_so", 1.0)) + float(pid_def.get("bu", 0.0))


def khoi_tao(xe, header=None, protocol="ATSP6", rx_filter=None):
    for lenh in ("ATZ", "ATE0", "ATL0", "ATH0", "ATCAF1", "ATSP0"):
        xe.gui(lenh)
    if header:
        xe.gui(protocol or "ATSP6")
        xe.gui("ATSH" + str(header).upper())
        if rx_filter:
            xe.gui("ATCRA" + str(rx_filter).upper())


def ho_tro_5b(xe):
    try:
        bitmap = hoi(xe, "0140")
    except LoiOBD:
        return False
    so = int.from_bytes(bitmap[:4], "big")
    return bool(so >> (0x60 - 0x5B) & 1)


def doc_pin(xe, a):
    if a.did:
        du_lieu = hoi(xe, "22" + a.did)
        pin = giai_ma_gia_tri(
            du_lieu,
            {"byte": a.byte, "so_byte": a.so_byte, "he_so": a.he_so, "bu": a.bu},
        )
    else:
        du_lieu = hoi(xe, "015B")
        if not du_lieu:
            raise LoiOBD("PID 5B trả về rỗng")
        pin = du_lieu[0] * 100 / 255
    if not 0 <= pin <= 100:
        raise LoiOBD(f"Giá trị {pin:.1f}% vô lý, sai DID hoặc công thức")
    return pin


def doc_day_du(xe, cfg, a):
    specs = (cfg or {}).get("specs") or {}
    if isinstance(xe, GiaLap):
        return xe.lay_mau_day_du(specs)

    out = {"source": "bridge", "timestamp": int(time.time() * 1000)}
    try:
        rv = xe.gui("ATRV")
        m = re.search(r"(\d+(?:\.\d+)?)", rv)
        if m:
            out["aux_12v"] = float(m.group(1))
    except Exception:
        pass

    obd_cfg = (cfg or {}).get("obd") or {}
    pids = dict(obd_cfg.get("pids") or {})

    if "soc" not in pids:
        did = (cfg or {}).get("did") or a.did
        hdr = (cfg or {}).get("header") or a.header
        if did:
            pids["soc"] = {
                "mode": "22",
                "did": did,
                "header": hdr,
                "byte": (cfg or {}).get("byte", a.byte),
                "so_byte": (cfg or {}).get("so_byte", a.so_byte),
                "he_so": (cfg or {}).get("he_so", a.he_so),
                "bu": (cfg or {}).get("bu", a.bu),
            }
        else:
            pids["soc"] = {
                "mode": "01",
                "pid": "5B",
                "header": None,
                "byte": 0,
                "so_byte": 1,
                "he_so": 100.0 / 255.0,
                "bu": 0.0,
            }

    last_err = None
    ok_count = 0
    last_hdr = None

    for key, pdef in pids.items():
        try:
            hdr = pdef.get("header", obd_cfg.get("tx_header"))
            rx = pdef.get("rx_filter", obd_cfg.get("rx_filter"))
            proto = pdef.get("protocol", obd_cfg.get("protocol", "ATSP6" if hdr else "ATSP0"))
            hdr_key = (proto, hdr, rx)
            if hdr_key != last_hdr:
                if hdr:
                    xe.gui(proto)
                    xe.gui("ATSH" + str(hdr).upper())
                    xe.gui("ATCRA" + str(rx).upper() if rx else "ATCRA")
                else:
                    xe.gui("ATSP0")
                    xe.gui("ATSH7DF")
                    xe.gui("ATCRA")
                last_hdr = hdr_key

            mode = str(pdef.get("mode") or ("22" if pdef.get("did") else "01")).upper()
            code = str(pdef.get("did") or pdef.get("pid") or "").upper()
            payload = hoi(xe, mode + code)
            val = giai_ma_gia_tri(payload, pdef)
            out[key] = round(val, 3 if "cell_v" in key else 2)
            ok_count += 1
        except Exception as e:
            last_err = e

    if ok_count == 0 and last_err:
        raise last_err

    if "pack_voltage" in out and "pack_current" in out and "power_kw" not in out:
        out["power_kw"] = round((out["pack_voltage"] * out["pack_current"]) / 1000.0, 2)
    if "cell_v_max" in out and "cell_v_min" in out and "cell_delta_mv" not in out:
        out["cell_delta_mv"] = int(round((out["cell_v_max"] - out["cell_v_min"]) * 1000))
    if "soc" in out and specs.get("range_km"):
        soh_f = (out.get("soh", 100.0)) / 100.0
        out["est_range_km"] = int(round(specs["range_km"] * (out["soc"] / 100.0) * soh_f))
    if "soc" in out and specs.get("usable_kwh"):
        soh_f = (out.get("soh", 100.0)) / 100.0
        out["energy_left_kwh"] = round(specs["usable_kwh"] * (out["soc"] / 100.0) * soh_f, 1)
    return out


def chay_web(xe, a, ds_xe):
    """Chạy Web UI v2 + CORS REST Bridge trên localhost."""
    goc = {k: getattr(a, k) for k in CAU_HINH}
    dang_chon = [a.xe or ""]

    class XuLy(BaseHTTPRequestHandler):
        def _send_cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")

        def _send_json(self, obj, status=200):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.end_headers()

        def do_GET(self):
            url = urlsplit(self.path)
            path = url.path

            if path == "/status":
                self._send_json({
                    "ok": True,
                    "gia_lap": bool(a.gia_lap),
                    "cong": "GIA_LAP" if a.gia_lap else a.cong,
                    "so_dong_xe": len(ds_xe),
                })
                return

            if path == "/pin":
                ten = parse_qs(url.query).get("xe", [""])[0]
                try:
                    if ten != dang_chon[0] and (not ten or ten in ds_xe):
                        for k in CAU_HINH:
                            setattr(a, k, ds_xe[ten][k] if ten else goc[k])
                        khoi_tao(xe, a.header)
                        dang_chon[0] = ten
                    self._send_json({"pin": doc_pin(xe, a)})
                except Exception as e:
                    self._send_json({"loi": str(e)})
                return

            if path == "/data":
                ten = parse_qs(url.query).get("xe", [""])[0]
                cfg = ds_xe.get(ten) if ten else None
                try:
                    self._send_json(doc_day_du(xe, cfg, a))
                except Exception as e:
                    self._send_json({"loi": str(e)}, status=500)
                return

            # Serve static frontend files from the same directory
            rel = "index.html" if path in ("", "/") else path.lstrip("/")
            file_path = (BASE_DIR / rel).resolve()
            if BASE_DIR in file_path.parents and file_path.is_file() and file_path.suffix in STATIC_MIME:
                data = file_path.read_bytes()
                self.send_response(200)
                self._send_cors()
                self.send_header("Content-Type", STATIC_MIME[file_path.suffix])
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            self.send_error(404)

        def do_POST(self):
            url = urlsplit(self.path)
            if url.path != "/cmd":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                cmd = kiem_tra_lenh_an_toan(body.get("cmd", ""))
                resp = xe.gui(cmd)
                self._send_json({"cmd": cmd, "tra_loi": resp})
            except Exception as e:
                self._send_json({"loi": str(e)}, status=400)

        def log_message(self, *args):
            pass

    may_chu = ThreadingHTTPServer(("127.0.0.1", a.cong_web), XuLy)
    dia_chi = f"http://127.0.0.1:{a.cong_web}"
    print(f"EV Battery Check Bridge đang chạy tại {dia_chi} (Ctrl+C để thoát)", flush=True)
    if not a.khong_mo:
        webbrowser.open(dia_chi)
    may_chu.serve_forever()


def main():
    p = argparse.ArgumentParser(description="Đọc thông số pin xe điện qua OBD (chỉ đọc an toàn)")
    p.add_argument("--cong", help="cổng serial hoặc socket://ip:port (Wi-Fi ELM327)")
    p.add_argument("--baud", type=int, default=38400)
    p.add_argument("--gia-lap", action="store_true", help="chạy thử không cần xe")
    p.add_argument("--web", action="store_true", help="mở giao diện web v2 + Bridge API")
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
    a = p.parse_args()
    ds_xe = doc_ds_xe()

    if a.ds_xe:
        for ten, c in ds_xe.items():
            specs = c.get("specs", {})
            st = "đã thử xe thật" if c.get("da_thu_xe_that") else "chưa thử"
            print(f"{ten:28} {specs.get('battery_kwh', '--'):>6} kWh  ({specs.get('chemistry', '--'):<7})  {st}")
        return

    if a.xe:
        if a.xe not in ds_xe:
            p.error("không có dòng xe này, xem --ds-xe")
        p.set_defaults(**{k: ds_xe[a.xe][k] for k in CAU_HINH})
        a = p.parse_args()

    if not (a.cong or a.gia_lap):
        p.error("cần --cong <cổng> hoặc --gia-lap")
    if a.did and not re.fullmatch(r"[0-9A-Fa-f]{4}", a.did):
        p.error("--did phải gồm đúng 4 ký tự hex")

    try:
        xe = GiaLap() if a.gia_lap else ELM327(a.cong, a.baud)
        khoi_tao(xe, a.header)
        if not a.did and not ho_tro_5b(xe):
            print("Cảnh báo: xe không khai báo hỗ trợ PID 01 5B, vẫn thử đọc.", file=sys.stderr)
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
