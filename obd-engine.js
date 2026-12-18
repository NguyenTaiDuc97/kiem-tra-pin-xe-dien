/**
 * EV Battery Check — OBD-II / UDS / ELM327 Engine (Read-Only Safe)
 * Supports: Web Serial (USB/BT SPP), Web Bluetooth (BLE GATT), Python Local Bridge (Wi-Fi/USB), Simulator
 */

export const BLE_PROFILES = [
  { name: "Vgate / Veepeak / OBDLink (18F0)", service: "000018f0-0000-1000-8000-00805f9b34fb", notify: "00002af0-0000-1000-8000-00805f9b34fb", write: "00002af1-0000-1000-8000-00805f9b34fb" },
  { name: "ELM327 BLE Standard (FFF0)", service: "0000fff0-0000-1000-8000-00805f9b34fb", notify: "0000fff1-0000-1000-8000-00805f9b34fb", write: "0000fff2-0000-1000-8000-00805f9b34fb" },
  { name: "HM-10 / Konnwei BLE (FFE0)", service: "0000ffe0-0000-1000-8000-00805f9b34fb", notify: "0000ffe1-0000-1000-8000-00805f9b34fb", write: "0000ffe1-0000-1000-8000-00805f9b34fb" },
  { name: "Nordic UART (NUS)", service: "6e400001-b5a3-f393-e0a9-e50e24dcca9e", notify: "6e400003-b5a3-f393-e0a9-e50e24dcca9e", write: "6e400002-b5a3-f393-e0a9-e50e24dcca9e" },
  { name: "Microchip Transparent UART", service: "49535343-fe7d-4ae5-8fa9-9fafd205e455", notify: "49535343-1e4d-4bd9-ba61-23c647249616", write: "49535343-8841-43f4-a8d4-ecbe34729bb3" },
  { name: "Vgate iCar Pro Alt (E781)", service: "e7810a71-73ae-499d-8c15-faa9aef0c3f2", notify: "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f", write: "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f" }
];

const UDS_NRC_MAP = {
  0x10: "Từ chối chung (General Reject)",
  0x11: "Service không được ECU hỗ trợ",
  0x12: "Sub-function không hỗ trợ",
  0x13: "Độ dài bản tin không hợp lệ",
  0x22: "Điều kiện chưa thỏa mãn (hãy bật xe ở chế độ READY / IG-ON)",
  0x31: "Mã DID ngoài phạm vi / không tồn tại trên ECU này",
  0x33: "Cần xác thực bảo mật (Security Access) — không thể đọc tự do",
  0x78: "ECU đang xử lý dữ liệu (Response Pending)"
};

const SAFE_AT_REGEX = /^AT(Z|I|@1|D|E[01]|L[01]|S[01]|H[01]|CAF[01]|AL|DP|DPN|RV|SP[0-9A-C]|SH[0-9A-F]{3,8}|CRA[0-9A-F]{0,8}|ST[0-9A-F]{2}|AT[0-2]|CEA[0-9A-F]{0,2}|FC[A-Z0-9]{0,10})$/;
const SAFE_OBD_REGEX = /^(01[0-9A-F]{2}|03|07|09[0-9A-F]{2}|1902[0-9A-F]{2}|190A|22[0-9A-F]{4})$/;

/**
 * Validate that a command is strictly READ-ONLY or safe adapter configuration.
 * Prevents any accidental ECU write, DTC clear, reset, or flash command.
 */
export function isSafeCommand(rawCmd) {
  const cmd = String(rawCmd || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!cmd) return { ok: false, reason: "Lệnh rỗng" };
  if (SAFE_AT_REGEX.test(cmd)) return { ok: true, cmd, type: "AT" };
  if (SAFE_OBD_REGEX.test(cmd)) return { ok: true, cmd, type: "OBD" };
  return {
    ok: false,
    reason: `Chặn lệnh "${cmd}" để bảo vệ xe. Ứng dụng chỉ cho phép lệnh ĐỌC an toàn (AT, 01xx, 03, 09xx, 1902xx, 22xxxx).`
  };
}

/**
 * Parse raw ELM327 ASCII response into array of byte arrays (handles single-frame & ISO-TP multi-frame).
 */
export function parseElmResponse(rawText) {
  const frames = [];
  let multiHex = "";
  let multiLen = null;

  const lines = String(rawText || "").toUpperCase().split(/[\r\n]+/);
  for (let line of lines) {
    line = line.trim();
    if (!line || line.startsWith("SEARCHING") || line === "OK" || line === "NO DATA" || line === "STOPPED" || line === "?") {
      continue;
    }
    const compact = line.replace(/\s+/g, "");

    // ELM327 formatted ISO-TP length header (3 hex chars, e.g. "014")
    if (/^[0-9A-F]{3}$/.test(compact)) {
      if (multiHex) {
        frames.push(hexToBytes(multiHex, multiLen));
        multiHex = "";
      }
      multiLen = parseInt(compact, 16);
      continue;
    }

    // ELM327 formatted ISO-TP numbered frame (e.g. "0:62F190..." or "1:313233...")
    if (/^[0-9A-F]:[0-9A-F]+$/.test(compact)) {
      multiHex += compact.slice(2);
      continue;
    }

    // Plain hex bytes line
    if (/^(?:[0-9A-F]{2})+$/.test(compact)) {
      frames.push(hexToBytes(compact));
      continue;
    }

    // ATH1 format with 3-char 11-bit CAN ID prefix, e.g. "7EC 04 62 ..."
    const mCan = line.match(/^([0-9A-F]{3})\s+([0-9A-F\s]+)$/);
    if (mCan) {
      const bytesHex = mCan[2].replace(/\s+/g, "");
      if (/^(?:[0-9A-F]{2})+$/.test(bytesHex)) {
        const b = hexToBytes(bytesHex);
        // Strip PCI byte(s) if standard ISO-TP
        const pci = b[0] & 0xf0;
        if (pci === 0x00) {
          const len = b[0] & 0x0f;
          frames.push(b.slice(1, 1 + len));
        } else if (pci === 0x10) {
          if (multiHex) {
            frames.push(hexToBytes(multiHex, multiLen));
            multiHex = "";
          }
          multiLen = ((b[0] & 0x0f) << 8) | b[1];
          multiHex += bytesToHex(b.slice(2));
        } else if (pci === 0x20) {
          multiHex += bytesToHex(b.slice(1));
        } else {
          frames.push(b);
        }
      }
    }
  }

  if (multiHex) {
    frames.push(hexToBytes(multiHex, multiLen));
  }
  return frames;
}

export function hexToBytes(hex, maxLen = null) {
  const clean = hex.replace(/[^0-9A-F]/gi, "");
  const out = [];
  for (let i = 0; i + 1 < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return maxLen !== null ? out.slice(0, maxLen) : out;
}

export function bytesToHex(bytes, sep = "") {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(sep);
}

/**
 * Extract positive payload bytes for a sent OBD/UDS command (01xx, 09xx, 22xxxx).
 */
export function extractPayload(sentCmd, rawResponse) {
  const cleanCmd = sentCmd.trim().toUpperCase().replace(/\s+/g, "");
  const reqBytes = hexToBytes(cleanCmd);
  if (!reqBytes.length) throw new Error("Lệnh không hợp lệ");

  const expectedPrefix = [reqBytes[0] + 0x40, ...reqBytes.slice(1)];
  const frames = parseElmResponse(rawResponse);

  for (const frame of frames) {
    if (frame.length >= expectedPrefix.length) {
      let match = true;
      for (let i = 0; i < expectedPrefix.length; i++) {
        if (frame[i] !== expectedPrefix[i]) {
          match = false;
          break;
        }
      }
      if (match) return frame.slice(expectedPrefix.length);
    }
  }

  for (const frame of frames) {
    if (frame.length >= 3 && frame[0] === 0x7f && frame[2] !== 0x78) {
      const nrc = frame[2];
      const msg = UDS_NRC_MAP[nrc] || `Mã lỗi UDS 0x${nrc.toString(16).toUpperCase().padStart(2, "0")}`;
      throw new Error(`ECU từ chối ${cleanCmd}: ${msg}`);
    }
  }

  const snippet = String(rawResponse || "").trim().slice(0, 60) || "NO DATA";
  throw new Error(`Không có dữ liệu hợp lệ cho ${cleanCmd} (${snippet})`);
}

/**
 * Decode numeric value from payload bytes using either offset/length/scale/offset or safe formula.
 */
export function decodeValue(payload, def) {
  if (!payload || !payload.length) throw new Error("Payload rỗng");
  if (def.formula && typeof def.formula === "string") {
    return evalSafeFormula(def.formula, payload);
  }
  const offset = Number(def.byte ?? 0);
  const length = Number(def.so_byte ?? 1);
  if (offset + length > payload.length) {
    throw new Error(`Dữ liệu ngắn hơn dự kiến (${payload.length} byte, cần ${offset + length})`);
  }
  const slice = payload.slice(offset, offset + length);
  const endian = def.endian === "little" ? "little" : "big";
  let raw = 0;
  if (endian === "little") {
    for (let i = length - 1; i >= 0; i--) raw = raw * 256 + slice[i];
  } else {
    for (let i = 0; i < length; i++) raw = raw * 256 + slice[i];
  }

  if (def.signed) {
    const bits = length * 8;
    const signBit = Math.pow(2, bits - 1);
    if (raw >= signBit) raw -= Math.pow(2, bits);
  }

  const scale = Number(def.he_so ?? 1);
  const bias = Number(def.bu ?? 0);
  return raw * scale + bias;
}

/**
 * Safe mathematical formula evaluator supporting bytes A..Z (0..25), arithmetic + - * / ( ).
 * No eval() of arbitrary JS — strictly validates allowed tokens.
 */
export function evalSafeFormula(expr, bytes) {
  let mapped = expr.trim().toUpperCase().replace(/\b([A-Z])\b/g, (_, ch) => {
    const idx = ch.charCodeAt(0) - 65;
    if (idx < 0 || idx >= bytes.length) {
      throw new Error(`Công thức tham chiếu byte ${ch} nhưng dữ liệu chỉ có ${bytes.length} byte`);
    }
    return String(bytes[idx]);
  });
  if (!/^[0-9+\-*/().\s]+$/.test(mapped)) {
    throw new Error(`Công thức không hợp lệ: "${expr}"`);
  }
  // eslint-disable-next-line no-new-func
  const val = Function(`"use strict"; return (${mapped});`)();
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error("Kết quả công thức không phải số hợp lệ");
  }
  return val;
}

export function parseVoltageString(raw) {
  const m = String(raw || "").match(/(\d+(?:\.\d+)?)\s*V?/i);
  return m ? parseFloat(m[1]) : null;
}

export function decodeVin(payload) {
  const chars = [];
  for (const b of payload) {
    if (b >= 0x30 && b <= 0x5a) chars.push(String.fromCharCode(b));
  }
  const str = chars.join("");
  const idx = str.length >= 17 ? str.length - 17 : 0;
  return str.slice(idx);
}

/* ===========================
 * Transports
 * =========================== */

export class SerialTransport {
  constructor() {
    this.kind = "serial";
    this.label = "Web Serial (USB / Bluetooth SPP)";
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.baudRate = 38400;
    this.decoder = new TextDecoder();
    this.encoder = new TextEncoder();
  }

  async connect(baudRate = 38400) {
    if (!("serial" in navigator)) {
      throw new Error("Trình duyệt chưa hỗ trợ Web Serial. Hãy dùng Chrome hoặc Edge trên máy tính.");
    }
    this.port = await navigator.serial.requestPort();
    const bauds = [baudRate, 38400, 115200, 9600].filter((v, i, a) => a.indexOf(v) === i);
    let lastErr = null;
    for (const b of bauds) {
      try {
        await this.port.open({ baudRate: b });
        this.baudRate = b;
        this.reader = this.port.readable.getReader();
        this.writer = this.port.writable.getWriter();
        const resp = await this.send("ATI", 2500);
        if (resp && resp.trim().length > 0) {
          this.label = `Serial (${b} bps)`;
          return resp.trim();
        }
        await this.closeStreamsOnly();
      } catch (err) {
        lastErr = err;
        await this.closeStreamsOnly();
      }
    }
    await this.disconnect();
    throw lastErr || new Error("Không giao tiếp được với adapter ELM327 qua cổng Serial.");
  }

  async closeStreamsOnly() {
    try { await this.reader?.cancel(); } catch {}
    try { this.reader?.releaseLock(); } catch {}
    try { this.writer?.releaseLock(); } catch {}
    try { await this.port?.close(); } catch {}
    this.reader = null;
    this.writer = null;
  }

  async send(cmd, timeoutMs = 6000) {
    if (!this.writer || !this.reader) throw new Error("Chưa mở cổng Serial");
    await this.writer.write(this.encoder.encode(cmd + "\r"));
    let buf = "";
    const timer = setTimeout(() => {
      try { this.reader?.cancel(); } catch {}
    }, timeoutMs);
    try {
      while (!buf.includes(">")) {
        const { value, done } = await this.reader.read();
        if (done) throw new Error("Adapter Serial ngắt phản hồi hoặc hết thời gian chờ");
        buf += this.decoder.decode(value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
    }
    return buf.replace(/>/g, "").trim();
  }

  async disconnect() {
    await this.closeStreamsOnly();
    this.port = null;
  }
}

export class BleTransport {
  constructor() {
    this.kind = "ble";
    this.label = "Web Bluetooth (BLE)";
    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    this.buffer = "";
    this.waiter = null;
    this.encoder = new TextEncoder();
    this.decoder = new TextDecoder();
    this._onNotify = (e) => {
      const chunk = this.decoder.decode(e.target.value);
      this.buffer += chunk;
      if (this.buffer.includes(">") && this.waiter) {
        const res = this.buffer.replace(/>/g, "").trim();
        this.buffer = "";
        const resolve = this.waiter.resolve;
        clearTimeout(this.waiter.timer);
        this.waiter = null;
        resolve(res);
      }
    };
  }

  async connect() {
    if (!("bluetooth" in navigator)) {
      throw new Error("Trình duyệt không hỗ trợ Web Bluetooth. Dùng Chrome trên Android, Windows hoặc macOS (iOS Safari chưa hỗ trợ).");
    }
    const optionalServices = BLE_PROFILES.map((p) => p.service);
    this.device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices
    });
    this.server = await this.device.gatt.connect();

    let matched = null;
    for (const profile of BLE_PROFILES) {
      try {
        const svc = await this.server.getPrimaryService(profile.service);
        const nChar = await svc.getCharacteristic(profile.notify);
        const wChar = profile.write === profile.notify ? nChar : await svc.getCharacteristic(profile.write);
        this.notifyChar = nChar;
        this.writeChar = wChar;
        matched = profile;
        break;
      } catch {
        // try next GATT profile
      }
    }

    if (!matched) {
      await this.disconnect();
      throw new Error("Không tìm thấy dịch vụ OBD BLE tương thích trên thiết bị này. Hãy kiểm tra lại adapter BLE (Vgate, Veepeak, OBDLink, Konnwei...).");
    }

    await this.notifyChar.startNotifications();
    this.notifyChar.addEventListener("characteristicvaluechanged", this._onNotify);
    this.label = `BLE: ${this.device.name || matched.name}`;
    return matched.name;
  }

  async send(cmd, timeoutMs = 6000) {
    if (!this.writeChar) throw new Error("Chưa kết nối BLE");
    this.buffer = "";
    const payload = this.encoder.encode(cmd + "\r");

    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error(`Adapter BLE không phản hồi lệnh ${cmd}`));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });

    // Chunk to 20 bytes for maximum BLE MTU compatibility
    for (let i = 0; i < payload.length; i += 20) {
      const slice = payload.slice(i, i + 20);
      if (this.writeChar.properties.writeWithoutResponse) {
        await this.writeChar.writeValueWithoutResponse(slice);
      } else {
        await this.writeChar.writeValue(slice);
      }
    }
    return responsePromise;
  }

  async disconnect() {
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter = null;
    }
    try {
      if (this.notifyChar) {
        this.notifyChar.removeEventListener("characteristicvaluechanged", this._onNotify);
        await this.notifyChar.stopNotifications();
      }
    } catch {}
    try {
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    } catch {}
    this.notifyChar = null;
    this.writeChar = null;
    this.server = null;
    this.device = null;
  }
}

export class BridgeTransport {
  constructor(baseUrl = "http://127.0.0.1:8765") {
    this.kind = "bridge";
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.label = `Python Bridge (${this.baseUrl})`;
  }

  async connect() {
    const sameOrigin = typeof location !== "undefined" && this.baseUrl === location.origin;
    const url = sameOrigin ? "./status" : `${this.baseUrl}/status`;
    const res = await fetch(url, sameOrigin ? { cache: "no-store" } : { mode: "cors", cache: "no-store" });
    if (!res.ok) throw new Error(`Bridge phản hồi HTTP ${res.status}`);
    const data = await res.json();
    this.label = `Python Bridge (${data.cong || "local"})`;
    return data;
  }

  async send(cmd) {
    const res = await fetch(`${this.baseUrl}/cmd`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd })
    });
    const data = await res.json();
    if (!res.ok || data.loi) throw new Error(data.loi || `Bridge lỗi HTTP ${res.status}`);
    return data.tra_loi || "";
  }

  async fetchSnapshot(vehicleName) {
    const res = await fetch(`${this.baseUrl}/data?xe=${encodeURIComponent(vehicleName || "")}`);
    const data = await res.json();
    if (!res.ok || data.loi) throw new Error(data.loi || "Bridge không đọc được dữ liệu");
    return data;
  }

  async disconnect() {
    // Stateless HTTP bridge
  }
}

export class SimulatorTransport {
  constructor() {
    this.kind = "sim";
    this.label = "Chế độ Giả lập (Demo)";
    this.scenario = "healthy_drive";
    this.tick = 0;
    this.soc = 78.4;
    this.soh = 97.6;
    this.tempAvg = 31.2;
    this.odo = 18420;
    this.cycles = 112;
  }

  setScenario(scenario) {
    this.scenario = scenario;
    this.tick = 0;
    if (scenario === "healthy_drive") {
      this.soc = 78.4; this.soh = 97.6; this.tempAvg = 31.2; this.odo = 18420; this.cycles = 112;
    } else if (scenario === "fast_charge") {
      this.soc = 34.0; this.soh = 96.4; this.tempAvg = 36.8; this.odo = 24850; this.cycles = 168;
    } else if (scenario === "aged_battery") {
      this.soc = 62.5; this.soh = 84.2; this.tempAvg = 34.5; this.odo = 96500; this.cycles = 640;
    } else if (scenario === "cell_imbalance") {
      this.soc = 41.0; this.soh = 74.8; this.tempAvg = 44.2; this.odo = 148200; this.cycles = 980;
    }
  }

  async connect() {
    return "ELM327 v1.5 (SIMULATOR)";
  }

  async send(cmd) {
    const c = cmd.trim().toUpperCase().replace(/\s+/g, "");
    if (c === "ATZ" || c === "ATI") return "ELM327 v1.5 (SIMULATOR)";
    if (c === "ATDP") return "AUTO, ISO 15765-4 (CAN 11/500)";
    if (c === "ATRV") return this.scenario === "cell_imbalance" ? "12.1V" : "13.4V";
    if (c.startsWith("AT")) return "OK";
    if (c === "0100") return "41 00 00 00 00 01";
    if (c === "0120") return "41 20 00 00 00 01";
    if (c === "0140") return "41 40 00 00 00 20";
    if (c === "015B") {
      const raw = Math.max(0, Math.min(255, Math.round((this.soc * 255) / 100)));
      return `41 5B ${raw.toString(16).toUpperCase().padStart(2, "0")}`;
    }
    if (c === "0902") {
      // Simulated VinFast VIN: RLLV5DEMO20260001
      return "014\r0: 49 02 01 52 4C 4C\r1: 56 35 44 45 4D 4F 32\r2: 30 32 36 30 30 30 31";
    }
    if (c === "22F190") {
      return "014\r0: 62 F1 90 52 4C 4C\r1: 56 35 44 45 4D 4F 32\r2: 30 32 36 30 30 30 31";
    }
    if (c === "22F187") return "62 F1 87 56 46 42 4D 53 30 31";
    if (c === "22F189") return "62 F1 89 53 57 32 2E 34 2E 31";
    return "NO DATA";
  }

  sample(specs) {
    this.tick += 1;
    const nominalV = specs?.nominal_v || 350;
    const cells = specs?.cells_series || 104;
    const usableKwh = specs?.usable_kwh || 40;
    const rangeKm = specs?.range_km || 320;
    const maxDc = specs?.max_dc_kw || 60;
    const isLfp = (specs?.chemistry || "").includes("LFP");

    const jitter = (amp) => (Math.random() - 0.5) * 2 * amp;

    let currentA = 0;
    let deltaMv = 12;
    let aux12v = 13.5;

    if (this.scenario === "healthy_drive") {
      this.soc = Math.max(5, this.soc - 0.08);
      currentA = 36 + Math.sin(this.tick * 0.5) * 18 + jitter(3); // discharging (+)
      this.tempAvg = 31.2 + Math.sin(this.tick * 0.2) * 0.6;
      deltaMv = 11 + Math.abs(jitter(4));
      aux12v = 13.6 + jitter(0.08);
    } else if (this.scenario === "fast_charge") {
      const taper = this.soc > 80 ? 0.45 : 1.0;
      const powerKw = Math.min(maxDc * 0.88, maxDc) * taper;
      currentA = -((powerKw * 1000) / nominalV) + jitter(2.5); // charging (-)
      this.soc = Math.min(100, this.soc + 0.35 * taper);
      this.tempAvg = Math.min(43, this.tempAvg + 0.09);
      deltaMv = 18 + Math.abs(jitter(5));
      aux12v = 14.1 + jitter(0.05);
    } else if (this.scenario === "aged_battery") {
      this.soc = Math.max(5, this.soc - 0.1);
      currentA = 42 + Math.sin(this.tick * 0.4) * 14 + jitter(4);
      this.tempAvg = 34.5 + jitter(0.4);
      deltaMv = 42 + Math.abs(jitter(8));
      aux12v = 12.9 + jitter(0.1);
    } else if (this.scenario === "cell_imbalance") {
      this.soc = Math.max(5, this.soc - 0.12);
      currentA = 48 + Math.sin(this.tick * 0.6) * 20 + jitter(5);
      this.tempAvg = 44.2 + jitter(0.6);
      deltaMv = 96 + Math.abs(jitter(14));
      aux12v = 11.9 + jitter(0.12);
    }

    const baseCellV = isLfp
      ? 3.12 + (this.soc / 100) * 0.24
      : 3.35 + (this.soc / 100) * 0.82;
    const sag = (currentA / 200) * 0.05;
    const cellAvg = baseCellV - sag;
    const cellMax = cellAvg + (deltaMv / 2000);
    const cellMin = cellAvg - (deltaMv / 2000);
    const packVoltage = cellAvg * cells;
    const powerKw = (packVoltage * currentA) / 1000;
    const estRange = rangeKm * (this.soc / 100) * (this.soh / 100);
    const energyLeftKwh = usableKwh * (this.soc / 100) * (this.soh / 100);

    return {
      source: "sim",
      timestamp: Date.now(),
      soc: Number(this.soc.toFixed(1)),
      soc_bms: Number(Math.min(100, this.soc + 2.1).toFixed(1)),
      soh: Number(this.soh.toFixed(1)),
      pack_voltage: Number(packVoltage.toFixed(1)),
      pack_current: Number(currentA.toFixed(1)),
      power_kw: Number(powerKw.toFixed(2)),
      cell_v_min: Number(cellMin.toFixed(3)),
      cell_v_max: Number(cellMax.toFixed(3)),
      cell_delta_mv: Math.round((cellMax - cellMin) * 1000),
      temp_min: Number((this.tempAvg - 1.8).toFixed(1)),
      temp_max: Number((this.tempAvg + 2.1).toFixed(1)),
      aux_12v: Number(aux12v.toFixed(2)),
      odo: this.odo,
      charge_cycles: this.cycles,
      est_range_km: Math.round(estRange),
      energy_left_kwh: Number(energyLeftKwh.toFixed(1)),
      vin: "RLLV5DEMO20260001"
    };
  }

  async disconnect() {}
}

/* ===========================
 * High-Level OBD Session Manager
 * =========================== */

export class ObdManager {
  constructor(onLog = () => {}) {
    this.transport = null;
    this.onLog = onLog;
    this.busy = false;
    this.currentHeader = null;
    this.adapterInfo = "";
  }

  get connected() {
    return Boolean(this.transport);
  }

  get mode() {
    return this.transport?.kind || null;
  }

  async connect(mode, options = {}) {
    await this.disconnect();
    let t = null;
    if (mode === "serial") t = new SerialTransport();
    else if (mode === "ble") t = new BleTransport();
    else if (mode === "bridge") t = new BridgeTransport(options.bridgeUrl);
    else if (mode === "sim") {
      t = new SimulatorTransport();
      if (options.scenario) t.setScenario(options.scenario);
    } else {
      throw new Error("Chế độ kết nối không hợp lệ");
    }

    this.onLog("info", `Đang kết nối (${mode})...`);
    const info = await t.connect(options.baudRate);
    this.transport = t;
    this.currentHeader = null;
    this.adapterInfo = typeof info === "string" ? info : JSON.stringify(info);
    this.onLog("info", `Đã kết nối: ${t.label}`);

    if (mode === "serial" || mode === "ble") {
      await this.initElm();
    }
    return t.label;
  }

  async disconnect() {
    if (this.transport) {
      const t = this.transport;
      this.transport = null;
      this.currentHeader = null;
      await t.disconnect();
      this.onLog("info", "Đã ngắt kết nối.");
    }
  }

  async sendSafe(rawCmd, timeoutMs = 6000) {
    if (!this.transport) throw new Error("Chưa kết nối thiết bị OBD");
    const check = isSafeCommand(rawCmd);
    if (!check.ok) {
      this.onLog("err", check.reason);
      throw new Error(check.reason);
    }
    this.onLog("tx", `> ${check.cmd}`);
    const resp = await this.transport.send(check.cmd, timeoutMs);
    this.onLog("rx", resp || "(rỗng)");
    return resp;
  }

  async initElm(protocol = "ATSP0") {
    for (const cmd of ["ATZ", "ATE0", "ATL0", "ATH0", "ATCAF1", protocol]) {
      await this.sendSafe(cmd, 4000);
    }
  }

  async ensureHeader(header, protocol = "ATSP6", rxFilter = null) {
    const key = `${protocol}|${header || "AUTO"}|${rxFilter || ""}`;
    if (this.currentHeader === key) return;
    if (header) {
      await this.sendSafe(protocol || "ATSP6", 3000);
      await this.sendSafe("ATSH" + header.toUpperCase(), 3000);
      if (rxFilter) await this.sendSafe("ATCRA" + rxFilter.toUpperCase(), 3000);
      else await this.sendSafe("ATCRA", 3000);
    } else {
      await this.sendSafe("ATSP0", 3000);
      await this.sendSafe("ATSH7DF", 3000);
      await this.sendSafe("ATCRA", 3000);
    }
    this.currentHeader = key;
  }

  /**
   * Read full telemetry snapshot for the selected vehicle.
   */
  async readTelemetry(vehicleName, vehicleConfig) {
    if (!this.transport) throw new Error("Chưa kết nối");
    const specs = vehicleConfig?.specs || {};

    if (this.transport.kind === "sim") {
      return this.transport.sample(specs);
    }

    if (this.transport.kind === "bridge") {
      const snap = await this.transport.fetchSnapshot(vehicleName);
      return this._enrichCalculated(snap, specs);
    }

    // Direct Web Serial or Web Bluetooth ELM327 reading
    const out = {
      source: this.transport.kind,
      timestamp: Date.now()
    };

    // 1. Always read 12V auxiliary battery voltage from ELM327 (free & universal)
    try {
      const rv = await this.sendSafe("ATRV", 2500);
      const v12 = parseVoltageString(rv);
      if (v12 !== null) out.aux_12v = v12;
    } catch {}

    // 2. Build list of PIDs to read from xe.json (supports new obd.pids AND legacy single header/did)
    const obd = vehicleConfig?.obd || {};
    const pids = obd.pids && Object.keys(obd.pids).length > 0 ? { ...obd.pids } : {};

    if (!pids.soc) {
      if (vehicleConfig?.did) {
        pids.soc = {
          mode: "22",
          did: vehicleConfig.did,
          header: vehicleConfig.header,
          byte: vehicleConfig.byte ?? 0,
          so_byte: vehicleConfig.so_byte ?? 1,
          he_so: vehicleConfig.he_so ?? 1,
          bu: vehicleConfig.bu ?? 0
        };
      } else {
        // Fallback standard OBD-II PID 01 5B (Hybrid/EV Battery Pack Remaining Life / SoC)
        pids.soc = {
          mode: "01",
          pid: "5B",
          header: null,
          byte: 0,
          so_byte: 1,
          he_so: 100 / 255,
          bu: 0
        };
      }
    }

    let successCount = 0;
    let lastError = null;

    for (const [metricKey, def] of Object.entries(pids)) {
      try {
        const txHeader = def.header ?? obd.tx_header ?? vehicleConfig?.header ?? null;
        const rxFilter = def.rx_filter ?? obd.rx_filter ?? null;
        const proto = def.protocol ?? obd.protocol ?? (txHeader ? "ATSP6" : "ATSP0");
        await this.ensureHeader(txHeader, proto, rxFilter);

        const modeHex = (def.mode || (def.did ? "22" : "01")).toUpperCase();
        const codeHex = (def.did || def.pid || "").toUpperCase();
        const cmd = modeHex + codeHex;
        const raw = await this.sendSafe(cmd, 5000);
        const payload = extractPayload(cmd, raw);
        const val = decodeValue(payload, def);
        out[metricKey] = Number(val.toFixed(metricKey.includes("cell_v") ? 3 : 2));
        successCount += 1;
      } catch (err) {
        lastError = err;
      }
    }

    if (successCount === 0 && lastError) {
      throw lastError;
    }

    return this._enrichCalculated(out, specs);
  }

  _enrichCalculated(snap, specs) {
    const out = { ...snap };
    if (out.pack_voltage != null && out.pack_current != null && out.power_kw == null) {
      out.power_kw = Number(((out.pack_voltage * out.pack_current) / 1000).toFixed(2));
    }
    if (out.cell_v_max != null && out.cell_v_min != null && out.cell_delta_mv == null) {
      out.cell_delta_mv = Math.round((out.cell_v_max - out.cell_v_min) * 1000);
    }
    if (out.soc != null && specs?.range_km && out.est_range_km == null) {
      const sohFactor = out.soh != null ? out.soh / 100 : 1;
      out.est_range_km = Math.round(specs.range_km * (out.soc / 100) * sohFactor);
    }
    if (out.soc != null && specs?.usable_kwh && out.energy_left_kwh == null) {
      const sohFactor = out.soh != null ? out.soh / 100 : 1;
      out.energy_left_kwh = Number((specs.usable_kwh * (out.soc / 100) * sohFactor).toFixed(1));
    }
    return out;
  }

  /**
   * 1-click safe Auto-Probe to inspect adapter, standard OBD-II PIDs, and discover responsive EV BMS ECUs.
   */
  async runAutoProbe(onProgress = () => {}, abortSignal = null) {
    if (!this.transport) throw new Error("Hãy kết nối adapter OBD (hoặc Giả lập) trước khi quét.");

    const report = {
      timestamp: new Date().toISOString(),
      transport: this.transport.label,
      adapter: null,
      protocol: null,
      aux_12v: null,
      vin: null,
      standard_pids: {},
      responsive_ecus: []
    };

    const headersToProbe = ["7E4", "7E0", "7E1", "7E2", "79B", "744", "7B0", "7C0", "710", "700"];
    const totalSteps = 6 + headersToProbe.length;
    let step = 0;

    const tick = (msg) => {
      step += 1;
      onProgress({ percent: Math.round((step / totalSteps) * 100), message: msg, report });
    };

    const checkAbort = () => {
      if (abortSignal?.aborted) throw new Error("Đã dừng quét theo yêu cầu người dùng.");
    };

    // 1. Adapter info
    checkAbort();
    report.adapter = await this.sendSafe("ATI", 3000).catch((e) => e.message);
    tick("Kiểm tra thông tin adapter ELM327...");

    checkAbort();
    report.aux_12v = parseVoltageString(await this.sendSafe("ATRV", 3000).catch(() => ""));
    tick("Đọc điện áp ắc quy 12V...");

    checkAbort();
    await this.ensureHeader(null, "ATSP0");
    report.protocol = await this.sendSafe("ATDP", 3000).catch(() => "Không xác định");
    tick("Kiểm tra giao thức CAN/OBD...");

    // 2. Standard OBD-II PIDs
    for (const pid of ["0100", "0140", "015B"]) {
      checkAbort();
      try {
        const raw = await this.sendSafe(pid, 4000);
        const payload = extractPayload(pid, raw);
        report.standard_pids[pid] = { ok: true, hex: bytesToHex(payload, " ") };
        if (pid === "015B" && payload.length) {
          report.standard_pids[pid].soc_pct = Number(((payload[0] * 100) / 255).toFixed(1));
        }
      } catch (e) {
        report.standard_pids[pid] = { ok: false, error: e.message };
      }
      tick(`Kiểm tra PID chuẩn ${pid}...`);
    }

    // VIN via 09 02
    try {
      const rawVin = await this.sendSafe("0902", 4000);
      report.vin = decodeVin(extractPayload("0902", rawVin));
    } catch {}

    // 3. Probe common EV BMS CAN headers using safe UDS identification DIDs
    for (const hdr of headersToProbe) {
      checkAbort();
      tick(`Thử giao tiếp ECU CAN Header ${hdr}...`);
      try {
        await this.ensureHeader(hdr, "ATSP6");
        const foundDids = {};
        for (const did of ["F190", "F187", "F189"]) {
          try {
            const raw = await this.sendSafe("22" + did, 1800);
            const payload = extractPayload("22" + did, raw);
            foundDids[did] = bytesToHex(payload, " ");
            if (did === "F190" && !report.vin) report.vin = decodeVin(payload);
          } catch (e) {
            if (e.message.includes("ECU từ chối")) {
              // Negative response still proves this ECU exists on the bus!
              foundDids[did] = e.message;
            }
          }
        }
        if (Object.keys(foundDids).length > 0) {
          report.responsive_ecus.push({ header: hdr, responses: foundDids });
        }
      } catch {}
    }

    this.currentHeader = null;
    onProgress({ percent: 100, message: "Hoàn tất Auto-Probe!", report });
    return report;
  }

  /**
   * Scan a range of UDS ReadDataByIdentifier (22 XXXX) on a specific CAN header.
   */
  async scanDidRange(header, startHex, endHex, onProgress = () => {}, abortSignal = null) {
    if (!this.transport) throw new Error("Hãy kết nối adapter OBD trước khi quét DID.");
    const start = parseInt(startHex, 16);
    const end = parseInt(endHex, 16);
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || end - start > 512) {
      throw new Error("Dải DID không hợp lệ (tối đa 512 mã mỗi lượt quét để tránh treo bus CAN).");
    }

    await this.ensureHeader(header, "ATSP6");
    const hits = [];
    const total = end - start + 1;

    for (let code = start; code <= end; code++) {
      if (abortSignal?.aborted) break;
      const did = code.toString(16).toUpperCase().padStart(4, "0");
      try {
        const raw = await this.sendSafe("22" + did, 1500);
        const payload = extractPayload("22" + did, raw);
        hits.push({
          did,
          hex: bytesToHex(payload, " "),
          length: payload.length,
          u8: payload[0],
          u16: payload.length >= 2 ? (payload[0] << 8) | payload[1] : null
        });
      } catch {
        // Skip unsupported DID
      }
      onProgress({
        percent: Math.round(((code - start + 1) / total) * 100),
        currentDid: did,
        hits
      });
    }
    return hits;
  }
}
