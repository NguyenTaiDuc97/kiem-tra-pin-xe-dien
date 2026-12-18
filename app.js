import {
  ObdManager,
  extractPayload,
  decodeValue,
  bytesToHex
} from "./obd-engine.js";

const $ = (id) => document.getElementById(id);
const STORAGE_OVERRIDES_KEY = "ev_pin_obd_overrides_v2";
const STORAGE_VEHICLE_KEY = "ev_pin_selected_vehicle_v2";
const STORAGE_THEME_KEY = "ev_pin_theme_v2";

let baseVehicles = {};
let vehicles = {};
let selectedVehicle = "";
let pollTimer = null;
let chartPaused = false;
let history = [];
let latestTelemetry = null;
let lastProbeReport = null;
let activeAbort = null;

const obd = new ObdManager((kind, msg) => appendLog(kind, msg));

/* ===========================
 * Initialization
 * =========================== */

async function init() {
  initTheme();
  initTabs();
  await loadVehicles();
  bindEvents();
  updateCalculatorLabels();
  computeSohEstimate();
  computeChargingEstimate();
  renderModelsTable();
  drawChart();
  registerServiceWorker();
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

function initTheme() {
  const saved = localStorage.getItem(STORAGE_THEME_KEY);
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = saved || (prefersDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", theme);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute("data-theme") || "light";
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem(STORAGE_THEME_KEY, next);
  drawChart();
}

function initTabs() {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.tab;
      document.querySelectorAll(".nav-tab").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", String(b === btn));
      });
      document.querySelectorAll(".tab-panel").forEach((p) => {
        p.classList.toggle("active", p.id === targetId);
      });
      if (targetId === "tab-dashboard") drawChart();
    });
  });
}

async function loadVehicles() {
  try {
    const res = await fetch("./xe.json", { cache: "no-cache" });
    baseVehicles = await res.json();
  } catch (e) {
    showToast("Không tải được xe.json — dùng danh sách dự phòng.");
    baseVehicles = {
      "VF 5 / Herio Green": {
        header: null, did: null, byte: 0, so_byte: 1, he_so: 1, bu: 0, da_thu_xe_that: false,
        specs: { segment: "A-SUV", battery_kwh: 37.23, usable_kwh: 35.5, chemistry: "LFP", nominal_v: 332, cells_series: 104, range_km: 326, range_standard: "NEDC", max_dc_kw: 60, max_ac_kw: 6.6, warranty_soh_min: 70 },
        obd: { protocol: "ATSP6", tx_header: null, rx_filter: null, pids: {} }
      }
    };
  }

  vehicles = structuredClone(baseVehicles);
  applySavedOverrides();

  const select = $("vehicleSelect");
  select.innerHTML = "";
  const names = Object.keys(vehicles);
  for (const name of names) {
    select.add(new Option(name, name));
  }

  const savedName = localStorage.getItem(STORAGE_VEHICLE_KEY);
  selectedVehicle = savedName && vehicles[savedName] ? savedName : names[0];
  select.value = selectedVehicle;
  onVehicleChanged();
}

function applySavedOverrides() {
  try {
    const raw = localStorage.getItem(STORAGE_OVERRIDES_KEY);
    if (!raw) return;
    const overrides = JSON.parse(raw);
    for (const [name, obdPatch] of Object.entries(overrides)) {
      if (vehicles[name]) {
        vehicles[name].obd = obdPatch.obd || vehicles[name].obd;
        if (typeof obdPatch.da_thu_xe_that === "boolean") {
          vehicles[name].da_thu_xe_that = obdPatch.da_thu_xe_that;
        }
        if (obdPatch.obd?.tx_header) vehicles[name].header = obdPatch.obd.tx_header;
      }
    }
  } catch {}
}

function onVehicleChanged() {
  selectedVehicle = $("vehicleSelect").value;
  localStorage.setItem(STORAGE_VEHICLE_KEY, selectedVehicle);
  const cfg = vehicles[selectedVehicle];
  if (!cfg) return;

  const badge = $("vehicleStatusBadge");
  if (cfg.da_thu_xe_that) {
    badge.className = "badge badge-good";
    badge.textContent = "Đã xác thực xe thật";
  } else {
    badge.className = "badge badge-warn";
    badge.textContent = "Chưa xác thực xe thật";
  }

  const s = cfg.specs || {};
  $("specItems").innerHTML = `
    <div class="spec-item"><span>Pin:</span><strong>${s.battery_kwh ?? "--"} kWh</strong> (${s.usable_kwh ?? "--"} khả dụng)</div>
    <div class="spec-item"><span>Hóa học:</span><strong>${s.chemistry ?? "--"}</strong></div>
    <div class="spec-item"><span>Quãng đường:</span><strong>${s.range_km ?? "--"} km</strong> (${s.range_standard ?? ""})</div>
    <div class="spec-item"><span>Sạc DC max:</span><strong>${s.max_dc_kw ?? "--"} kW</strong></div>
  `;

  const pidCount = Object.keys(cfg.obd?.pids || {}).length;
  $("obdProfileSummary").textContent = pidCount > 0
    ? `OBD: ${cfg.obd.tx_header || "AUTO"} · ${pidCount} PID UDS`
    : "OBD: Mặc định 01 5B (chuẩn chung)";

  $("subVoltage").textContent = `Danh định: ${s.nominal_v ?? "--"} V (${s.cells_series ?? "--"}s)`;
  $("editorVehicleName").textContent = selectedVehicle;
  $("vehicleObdJson").value = JSON.stringify({
    da_thu_xe_that: Boolean(cfg.da_thu_xe_that),
    obd: cfg.obd || { protocol: "ATSP6", tx_header: null, rx_filter: null, pids: {} }
  }, null, 2);

  updateCalculatorLabels();
  computeSohEstimate();
  computeChargingEstimate();
}

/* ===========================
 * Event Bindings
 * =========================== */

function bindEvents() {
  $("themeToggle").addEventListener("click", toggleTheme);
  $("vehicleSelect").addEventListener("change", onVehicleChanged);

  // Connection buttons
  $("btnSerial").addEventListener("click", () => startConnection("serial"));
  $("btnBle").addEventListener("click", () => startConnection("ble"));
  $("btnSim").addEventListener("click", () => startConnection("sim", { scenario: $("simScenario").value }));
  $("btnDisconnect").addEventListener("click", stopConnection);

  // Bridge modal
  $("btnBridge").addEventListener("click", () => $("bridgeModal").classList.add("open"));
  $("btnCloseBridgeModal").addEventListener("click", closeBridgeModal);
  $("btnCancelBridge").addEventListener("click", closeBridgeModal);
  $("bridgeModal").addEventListener("click", (e) => {
    if (e.target === $("bridgeModal")) closeBridgeModal();
  });
  $("btnConnectBridge").addEventListener("click", async () => {
    const url = $("bridgeUrlInput").value.trim() || "http://127.0.0.1:8765";
    closeBridgeModal();
    await startConnection("bridge", { bridgeUrl: url });
  });

  // Simulator scenario switcher
  $("simScenario").addEventListener("change", (e) => {
    if (obd.mode === "sim" && obd.transport) {
      obd.transport.setScenario(e.target.value);
      history = [];
      pollOnce();
    }
  });

  // Chart controls
  $("chartMetricSelect").addEventListener("change", () => {
    const map = {
      power_kw: "Công suất (kW)",
      pack_voltage: "Điện áp tổng (V)",
      temp_max: "Nhiệt độ Max (°C)",
      cell_delta_mv: "Lệch cell ΔV (mV)"
    };
    $("secondaryLegendLabel").textContent = map[$("chartMetricSelect").value] || "";
    drawChart();
  });
  $("btnPauseChart").addEventListener("click", () => {
    chartPaused = !chartPaused;
    $("btnPauseChart").textContent = chartPaused ? "Tiếp tục" : "Tạm dừng";
  });
  $("btnClearChart").addEventListener("click", () => {
    history = [];
    $("chartStats").textContent = "Đã ghi 0 mẫu · Tự động lấy mẫu mỗi 2 giây";
    drawChart();
  });

  // Report export
  $("btnExportPng").addEventListener("click", exportReportPng);
  $("btnPrintPdf").addEventListener("click", () => window.print());
  $("btnExportCsv").addEventListener("click", exportCsv);
  $("btnExportJson").addEventListener("click", exportJson);

  // Scanner & Terminal
  $("btnSendCmd").addEventListener("click", sendManualCommand);
  $("cmdInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendManualCommand();
  });
  document.querySelectorAll(".quick-cmd").forEach((b) => {
    b.addEventListener("click", () => {
      $("cmdInput").value = b.dataset.cmd;
      sendManualCommand();
    });
  });
  $("btnClearLog").addEventListener("click", () => { $("terminalLog").innerHTML = ""; });
  $("btnAutoProbe").addEventListener("click", runAutoProbeUI);
  $("btnStopProbe").addEventListener("click", () => {
    if (activeAbort) activeAbort.abort();
  });
  $("btnExportProbe").addEventListener("click", () => {
    if (!lastProbeReport) return;
    downloadBlob(
      JSON.stringify(lastProbeReport, null, 2),
      `obd-probe-${slugify(selectedVehicle)}-${Date.now()}.json`,
      "application/json"
    );
  });
  $("btnScanDid").addEventListener("click", runDidScanUI);

  // Offline Hex Decoder
  $("btnTestDecode").addEventListener("click", testHexDecode);

  // JSON Config Editor
  $("btnSaveObdJson").addEventListener("click", saveVehicleObdJson);
  $("btnDownloadXeJson").addEventListener("click", () => {
    downloadBlob(JSON.stringify(vehicles, null, 2), "xe.json", "application/json");
    showToast("Đã tải file xe.json mới!");
  });
  $("btnResetObdJson").addEventListener("click", () => {
    localStorage.removeItem(STORAGE_OVERRIDES_KEY);
    vehicles = structuredClone(baseVehicles);
    onVehicleChanged();
    renderModelsTable();
    showToast("Đã khôi phục cấu hình mặc định.");
  });

  // No-OBD Calculators
  ["sohMethod", "sohStartPct", "sohEndPct", "sohKwhCharged", "sohChargeEff", "sohDriveKm", "sohDriveFactor"].forEach((id) => {
    $(id).addEventListener("input", computeSohEstimate);
    $(id).addEventListener("change", computeSohEstimate);
  });
  ["chgFrom", "chgTo", "chgPower", "chgPrice"].forEach((id) => {
    $(id).addEventListener("input", computeChargingEstimate);
    $(id).addEventListener("change", computeChargingEstimate);
  });
  document.querySelectorAll(".price-preset").forEach((b) => {
    b.addEventListener("click", () => {
      $("chgPrice").value = b.dataset.price;
      computeChargingEstimate();
    });
  });

  window.addEventListener("resize", drawChart);
}

function closeBridgeModal() {
  $("bridgeModal").classList.remove("open");
}

/* ===========================
 * Connection & Polling Loop
 * =========================== */

async function startConnection(mode, options = {}) {
  clearPollTimer();
  setConnectionStatus("warn", "Đang kết nối...");
  try {
    const label = await obd.connect(mode, options);
    $("btnDisconnect").disabled = false;
    $("simBar").classList.toggle("visible", mode === "sim");
    setConnectionStatus(mode === "sim" ? "sim" : "connected", `Đã kết nối: ${label}`);
    history = [];
    await pollOnce();
    pollTimer = setInterval(pollOnce, 2000);
  } catch (err) {
    await obd.disconnect();
    $("btnDisconnect").disabled = true;
    $("simBar").classList.remove("visible");
    setConnectionStatus("error", err.message || "Không thể kết nối");
    showToast(err.message || "Kết nối thất bại");
  }
}

async function stopConnection() {
  clearPollTimer();
  if (activeAbort) activeAbort.abort();
  await obd.disconnect();
  $("btnDisconnect").disabled = true;
  $("simBar").classList.remove("visible");
  setConnectionStatus("", "Đã ngắt kết nối");
}

function clearPollTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollOnce() {
  if (!obd.connected || obd.busy) return;
  obd.busy = true;
  try {
    const cfg = vehicles[selectedVehicle];
    const data = await obd.readTelemetry(selectedVehicle, cfg);
    latestTelemetry = data;
    renderTelemetry(data, cfg);
    if (!chartPaused) {
      history.push(data);
      if (history.length > 180) history.shift();
      $("chartStats").textContent = `Đã ghi ${history.length} mẫu · Cập nhật mỗi 2 giây`;
      drawChart();
    }
  } catch (err) {
    $("lastUpdateText").textContent = `Lỗi đọc dữ liệu: ${err.message}`;
  } finally {
    obd.busy = false;
  }
}

function setConnectionStatus(state, text) {
  const dot = $("statusDot");
  dot.className = "status-dot" + (state ? " " + state : "");
  $("connText").textContent = text;
}

/* ===========================
 * Telemetry & Health Verdict UI
 * =========================== */

function renderTelemetry(d, cfg) {
  const specs = cfg?.specs || {};
  const timeStr = new Date(d.timestamp || Date.now()).toLocaleTimeString("vi-VN");
  const srcText = d.source === "sim" ? "GIẢ LẬP · " : "";
  $("lastUpdateText").textContent = `${srcText}Cập nhật lúc ${timeStr}`;

  // SoC Gauge
  const soc = d.soc != null ? Math.max(0, Math.min(100, d.soc)) : null;
  $("valSoc").textContent = soc != null ? `${soc.toFixed(1)}%` : "-- %";
  const circ = 2 * Math.PI * 58;
  const arc = $("socArc");
  if (soc != null) {
    arc.style.strokeDashoffset = String(circ * (1 - soc / 100));
    arc.style.stroke = soc < 15 ? "var(--danger)" : soc < 30 ? "var(--warn)" : "var(--accent)";
  } else {
    arc.style.strokeDashoffset = String(circ);
  }

  // Charge state badge
  const chgBadge = $("chargeStateBadge");
  if (d.power_kw != null) {
    if (d.power_kw < -0.5) {
      chgBadge.className = "badge badge-info";
      chgBadge.textContent = `Đang sạc ${Math.abs(d.power_kw).toFixed(1)} kW`;
    } else if (d.power_kw > 0.5) {
      chgBadge.className = "badge badge-good";
      chgBadge.textContent = `Đang chạy (${d.power_kw.toFixed(1)} kW)`;
    } else {
      chgBadge.className = "badge badge-neutral";
      chgBadge.textContent = "Đang đỗ / Nghỉ";
    }
  } else {
    chgBadge.className = "badge badge-neutral";
    chgBadge.textContent = soc != null ? "Đang đọc OBD" : "Chờ dữ liệu";
  }

  // Hero secondary stats
  $("valSoh").textContent = d.soh != null ? `${d.soh.toFixed(1)} %` : "-- %";
  $("valRange").textContent = d.est_range_km != null ? `${d.est_range_km} km` : "-- km";
  $("subRange").textContent = specs.range_standard ? `Ước tính chuẩn ${specs.range_standard}` : "Theo chuẩn công bố";
  $("valPower").textContent = d.power_kw != null ? `${d.power_kw > 0 ? "+" : ""}${d.power_kw.toFixed(1)} kW` : "-- kW";
  $("valEnergy").textContent = d.energy_left_kwh != null ? `${d.energy_left_kwh.toFixed(1)} kWh` : "-- kWh";

  // 8 Metric Tiles
  $("valVoltage").textContent = d.pack_voltage != null ? `${d.pack_voltage.toFixed(1)} V` : "--";
  $("valCurrent").textContent = d.pack_current != null ? `${d.pack_current > 0 ? "+" : ""}${d.pack_current.toFixed(1)} A` : "--";

  if (d.cell_delta_mv != null) {
    $("valDelta").textContent = `${d.cell_delta_mv} mV`;
    const pct = Math.min(100, (d.cell_delta_mv / 100) * 100);
    const bar = $("deltaBarFill");
    bar.style.width = `${pct}%`;
    bar.style.backgroundColor = d.cell_delta_mv <= 25 ? "var(--good)" : d.cell_delta_mv <= 50 ? "var(--warn)" : "var(--danger)";
  } else {
    $("valDelta").textContent = "--";
    $("deltaBarFill").style.width = "0%";
  }
  $("subCells").textContent = (d.cell_v_min != null && d.cell_v_max != null)
    ? `Min ${d.cell_v_min.toFixed(3)} V · Max ${d.cell_v_max.toFixed(3)} V`
    : "Min -- V · Max -- V";

  if (d.temp_max != null || d.temp_min != null) {
    const tMax = d.temp_max ?? d.temp_min;
    const tMin = d.temp_min ?? d.temp_max;
    $("valTemp").textContent = `${tMax.toFixed(1)} °C`;
    $("subTemp").textContent = `Min ${tMin.toFixed(1)} °C · Max ${tMax.toFixed(1)} °C`;
  } else {
    $("valTemp").textContent = "--";
    $("subTemp").textContent = "Min -- °C · Max -- °C";
  }

  $("val12v").textContent = d.aux_12v != null ? `${d.aux_12v.toFixed(2)} V` : "--";
  $("valSocBms").textContent = d.soc_bms != null ? `${d.soc_bms.toFixed(1)} %` : "--";
  $("valOdo").textContent = d.odo != null ? `${Number(d.odo).toLocaleString("vi-VN")} km` : "--";
  $("subCycles").textContent = `Chu kỳ sạc: ${d.charge_cycles != null ? d.charge_cycles : "--"}`;
  $("valVin").textContent = d.vin || "--";

  renderVerdict(d, specs);
}

function renderVerdict(d, specs) {
  const minSoh = specs.warranty_soh_min || 70;
  let score = 100;
  let hasDiagnosticData = false;
  const issues = [];

  // 1. SoH check
  const elSoh = $("checkSoh");
  if (d.soh != null) {
    hasDiagnosticData = true;
    if (d.soh >= 92) {
      setBadge(elSoh, "badge-good", `Rất tốt (${d.soh.toFixed(1)}%)`);
    } else if (d.soh >= 82) {
      score -= 14;
      setBadge(elSoh, "badge-good", `Ổn định (${d.soh.toFixed(1)}%)`);
    } else if (d.soh >= minSoh) {
      score -= 30;
      issues.push("Pin đã chai đáng kể, cần kiểm tra kỹ lịch sử sạc nhanh.");
      setBadge(elSoh, "badge-warn", `Hao hụt (${d.soh.toFixed(1)}%)`);
    } else {
      score -= 55;
      issues.push(`SoH dưới ngưỡng bảo hành ${minSoh}% — đủ điều kiện kiểm tra bảo hành pin.`);
      setBadge(elSoh, "badge-danger", `Dưới ngưỡng (${d.soh.toFixed(1)}%)`);
    }
  } else {
    setBadge(elSoh, "badge-neutral", "Chưa có DID SoH");
  }

  // 2. Cell delta check
  const elDelta = $("checkDelta");
  if (d.cell_delta_mv != null) {
    hasDiagnosticData = true;
    if (d.cell_delta_mv <= 25) {
      setBadge(elDelta, "badge-good", `Cân bằng tốt (${d.cell_delta_mv} mV)`);
    } else if (d.cell_delta_mv <= 50) {
      score -= 18;
      issues.push("Độ lệch cell ở mức trung bình — nên sạc AC đầy 100% để BMS cân bằng cell.");
      setBadge(elDelta, "badge-warn", `Lệch nhẹ (${d.cell_delta_mv} mV)`);
    } else {
      score -= 38;
      issues.push(`Lệch áp cell cao (${d.cell_delta_mv} mV) — nghi ngờ có cell yếu, nên kiểm tra xưởng dịch vụ.`);
      setBadge(elDelta, "badge-danger", `Lệch cao (${d.cell_delta_mv} mV)`);
    }
  } else {
    setBadge(elDelta, "badge-neutral", "Chưa có DID Cell");
  }

  // 3. Temperature check
  const elTemp = $("checkTemp");
  if (d.temp_max != null) {
    hasDiagnosticData = true;
    if (d.temp_max <= 42) {
      setBadge(elTemp, "badge-good", `Bình thường (${d.temp_max.toFixed(1)}°C)`);
    } else if (d.temp_max <= 48) {
      score -= 10;
      issues.push("Nhiệt độ pin hơi cao (thường gặp khi vừa sạc nhanh DC hoặc chạy nắng gắt).");
      setBadge(elTemp, "badge-warn", `Hơi nóng (${d.temp_max.toFixed(1)}°C)`);
    } else {
      score -= 25;
      issues.push("Nhiệt độ khối pin cao bất thường — kiểm tra hệ thống làm mát pin.");
      setBadge(elTemp, "badge-danger", `Quá nhiệt (${d.temp_max.toFixed(1)}°C)`);
    }
  } else {
    setBadge(elTemp, "badge-neutral", "Chưa có DID Nhiệt");
  }

  // 4. 12V Aux check
  const el12v = $("check12v");
  if (d.aux_12v != null) {
    if (d.aux_12v >= 12.4 && d.aux_12v <= 14.8) {
      setBadge(el12v, "badge-good", `Tốt (${d.aux_12v.toFixed(2)} V)`);
    } else if (d.aux_12v >= 11.9) {
      score -= 8;
      issues.push("Ắc quy phụ 12V hơi thấp — dễ gây lỗi hệ thống điện phụ nếu để lâu.");
      setBadge(el12v, "badge-warn", `Hơi yếu (${d.aux_12v.toFixed(2)} V)`);
    } else {
      score -= 18;
      issues.push("Ắc quy 12V yếu nghiêm trọng — cần sạc bổ sung hoặc thay mới.");
      setBadge(el12v, "badge-danger", `Yếu (${d.aux_12v.toFixed(2)} V)`);
    }
  } else {
    setBadge(el12v, "badge-neutral", "Chưa đọc");
  }

  const chip = $("gradeChip");
  if (!hasDiagnosticData) {
    chip.className = "grade-chip";
    chip.textContent = d.soc != null ? "OK" : "--";
    $("verdictText").textContent = d.soc != null
      ? "Đã đọc được % pin (SoC). Hãy nạp thêm mã DID của BMS (SoH, điện áp cell, nhiệt độ) trong tab Dò mã OBD & STP để đánh giá sức khỏe pin toàn diện."
      : "Chưa có dữ liệu chẩn đoán.";
    return;
  }

  let grade = "A+";
  let cls = "good";
  if (score >= 90) { grade = "A+"; cls = "good"; }
  else if (score >= 78) { grade = "A"; cls = "good"; }
  else if (score >= 62) { grade = "B"; cls = "warn"; }
  else { grade = "C"; cls = "danger"; }

  chip.className = `grade-chip ${cls}`;
  chip.textContent = grade;
  $("verdictText").textContent = issues.length === 0
    ? "Khối pin hoạt động rất khỏe, độ cân bằng cell và nhiệt độ nằm trong ngưỡng tối ưu."
    : issues.join(" ");
}

function setBadge(el, cls, text) {
  el.className = `badge ${cls}`;
  el.textContent = text;
}

/* ===========================
 * Realtime Canvas Chart
 * =========================== */

function drawChart() {
  const canvas = $("telemetryChart");
  if (!canvas) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  const pad = { top: 18, right: 48, bottom: 26, left: 42 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  const cs = getComputedStyle(document.documentElement);
  const borderCol = cs.getPropertyValue("--border").trim() || "#e2e8f0";
  const mutedCol = cs.getPropertyValue("--text-muted").trim() || "#64748b";
  const accentCol = cs.getPropertyValue("--accent").trim() || "#0f766e";
  const infoCol = cs.getPropertyValue("--info").trim() || "#0284c7";

  ctx.clearRect(0, 0, w, h);

  // Horizontal grid lines (0, 25, 50, 75, 100%)
  ctx.font = "11px 'JetBrains Mono', monospace";
  ctx.strokeStyle = borderCol;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const pct = i * 25;
    const y = pad.top + plotH * (1 - pct / 100);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(w - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = mutedCol;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(`${pct}%`, pad.left - 8, y);
  }

  if (history.length < 2) {
    ctx.fillStyle = mutedCol;
    ctx.textAlign = "center";
    ctx.font = "13px 'Plus Jakarta Sans', sans-serif";
    ctx.fillText("Đang chờ thêm dữ liệu để vẽ biểu đồ thời gian thực...", w / 2, h / 2);
    return;
  }

  const secKey = $("chartMetricSelect").value;
  const secValues = history.map((p) => p[secKey]).filter((v) => v != null);
  let secMin = secValues.length ? Math.min(...secValues) : 0;
  let secMax = secValues.length ? Math.max(...secValues) : 100;
  if (secMax === secMin) { secMin -= 5; secMax += 5; }
  else {
    const margin = (secMax - secMin) * 0.15;
    secMin -= margin;
    secMax += margin;
  }

  // Right Y-axis ticks for secondary metric
  if (secValues.length) {
    ctx.fillStyle = infoCol;
    ctx.textAlign = "left";
    ctx.font = "11px 'JetBrains Mono', monospace";
    for (let i = 0; i <= 4; i++) {
      const val = secMin + (secMax - secMin) * (i / 4);
      const y = pad.top + plotH * (1 - i / 4);
      ctx.fillText(val.toFixed(secKey === "cell_delta_mv" ? 0 : 1), w - pad.right + 6, y);
    }
  }

  const xAt = (idx) => pad.left + (idx / (history.length - 1)) * plotW;

  // Plot SoC line
  ctx.beginPath();
  let started = false;
  history.forEach((pt, i) => {
    if (pt.soc == null) return;
    const x = xAt(i);
    const y = pad.top + plotH * (1 - Math.max(0, Math.min(100, pt.soc)) / 100);
    if (!started) { ctx.moveTo(x, y); started = true; }
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = accentCol;
  ctx.lineWidth = 2.4;
  ctx.stroke();

  // Plot Secondary line
  if (secValues.length >= 2) {
    ctx.beginPath();
    started = false;
    history.forEach((pt, i) => {
      const v = pt[secKey];
      if (v == null) return;
      const x = xAt(i);
      const y = pad.top + plotH * (1 - (v - secMin) / (secMax - secMin));
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = infoCol;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Timestamps on bottom axis
  ctx.fillStyle = mutedCol;
  ctx.font = "10.5px 'JetBrains Mono', monospace";
  ctx.textBaseline = "top";
  const firstT = new Date(history[0].timestamp).toLocaleTimeString("vi-VN");
  const lastT = new Date(history[history.length - 1].timestamp).toLocaleTimeString("vi-VN");
  ctx.textAlign = "left";
  ctx.fillText(firstT, pad.left, h - 18);
  ctx.textAlign = "right";
  ctx.fillText(lastT, w - pad.right, h - 18);
}

/* ===========================
 * Export Reports (PNG / CSV / JSON)
 * =========================== */

function exportReportPng() {
  if (!latestTelemetry) {
    showToast("Chưa có dữ liệu để xuất ảnh báo cáo. Hãy kết nối OBD hoặc chạy giả lập trước.");
    return;
  }
  const d = latestTelemetry;
  const cfg = vehicles[selectedVehicle] || {};
  const specs = cfg.specs || {};
  const plate = $("plateInput").value.trim() || "Chưa nhập";
  const note = $("noteInput").value.trim() || "Kiểm tra pin qua công cụ EV Battery Check";

  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 740;
  const ctx = canvas.getContext("2d");

  // Background
  ctx.fillStyle = "#0b0f14";
  ctx.fillRect(0, 0, 1200, 740);

  // Header band
  ctx.fillStyle = "#121821";
  ctx.fillRect(40, 36, 1120, 118);
  ctx.strokeStyle = "#243142";
  ctx.lineWidth = 2;
  ctx.strokeRect(40, 36, 1120, 118);

  ctx.fillStyle = "#10b981";
  ctx.font = "bold 18px sans-serif";
  ctx.fillText("BIÊN BẢN KIỂM TRA SỨC KHỎE PIN XE ĐIỆN (OBD-II / BMS)", 70, 74);

  ctx.fillStyle = "#f1f5f9";
  ctx.font = "bold 34px sans-serif";
  ctx.fillText(`${selectedVehicle}`, 70, 118);

  ctx.fillStyle = "#94a3b8";
  ctx.font = "18px monospace";
  ctx.textAlign = "right";
  ctx.fillText(`Biển số: ${plate}  |  ${new Date(d.timestamp || Date.now()).toLocaleString("vi-VN")}`, 1130, 82);
  ctx.fillText(`VIN: ${d.vin || "--"}  |  Nguồn: ${d.source === "sim" ? "GIẢ LẬP" : "OBD THẬT"}`, 1130, 118);
  ctx.textAlign = "left";

  // KPI Boxes
  const cards = [
    { label: "MỨC PIN (SoC)", val: d.soc != null ? `${d.soc.toFixed(1)}%` : "--", sub: `BMS thực: ${d.soc_bms != null ? d.soc_bms + "%" : "--"}`, color: "#10b981" },
    { label: "ĐỘ KHỎE PIN (SoH)", val: d.soh != null ? `${d.soh.toFixed(1)}%` : "--", sub: `Bảo hành ≥ ${specs.warranty_soh_min || 70}%`, color: (d.soh ?? 100) >= 82 ? "#10b981" : "#f59e0b" },
    { label: "LỆCH ÁP CELL (ΔV)", val: d.cell_delta_mv != null ? `${d.cell_delta_mv} mV` : "--", sub: `Min ${d.cell_v_min ?? "--"}V · Max ${d.cell_v_max ?? "--"}V`, color: (d.cell_delta_mv ?? 0) <= 25 ? "#10b981" : (d.cell_delta_mv ?? 0) <= 50 ? "#f59e0b" : "#f87171" },
    { label: "NHIỆT ĐỘ PIN", val: d.temp_max != null ? `${d.temp_max.toFixed(1)} °C` : "--", sub: `Min ${d.temp_min ?? "--"}°C · Max ${d.temp_max ?? "--"}°C`, color: "#38bdf8" },
    { label: "ĐIỆN ÁP PACK", val: d.pack_voltage != null ? `${d.pack_voltage.toFixed(1)} V` : "--", sub: `Danh định: ${specs.nominal_v || "--"} V`, color: "#f1f5f9" },
    { label: "CÔNG SUẤT / DÒNG", val: d.power_kw != null ? `${d.power_kw.toFixed(1)} kW` : "--", sub: `Dòng điện: ${d.pack_current != null ? d.pack_current + " A" : "--"}`, color: "#f1f5f9" },
    { label: "ẮC QUY PHỤ 12V", val: d.aux_12v != null ? `${d.aux_12v.toFixed(2)} V` : "--", sub: "Chuẩn: 12.4 – 14.4 V", color: "#f1f5f9" },
    { label: "ODO / CHU KỲ SẠC", val: d.odo != null ? `${Number(d.odo).toLocaleString("vi-VN")} km` : "--", sub: `Chu kỳ sạc: ${d.charge_cycles ?? "--"}`, color: "#f1f5f9" }
  ];

  cards.forEach((c, i) => {
    const col = i % 4;
    const row = Math.floor(i / 4);
    const x = 40 + col * 286;
    const y = 182 + row * 174;
    ctx.fillStyle = "#121821";
    ctx.fillRect(x, y, 264, 152);
    ctx.strokeStyle = "#243142";
    ctx.strokeRect(x, y, 264, 152);

    ctx.fillStyle = "#8ea0b5";
    ctx.font = "bold 14px sans-serif";
    ctx.fillText(c.label, x + 20, y + 36);

    ctx.fillStyle = c.color;
    ctx.font = "bold 38px monospace";
    ctx.fillText(c.val, x + 20, y + 92);

    ctx.fillStyle = "#94a3b8";
    ctx.font = "14px sans-serif";
    ctx.fillText(c.sub, x + 20, y + 128);
  });

  // Verdict footer
  ctx.fillStyle = "#121821";
  ctx.fillRect(40, 540, 1120, 150);
  ctx.strokeStyle = "#243142";
  ctx.strokeRect(40, 540, 1120, 150);

  ctx.fillStyle = "#10b981";
  ctx.font = "bold 18px sans-serif";
  ctx.fillText(`XẾP HẠNG SỨC KHỎE PIN: ${$("gradeChip").textContent}`, 70, 582);

  ctx.fillStyle = "#e2e8f0";
  ctx.font = "18px sans-serif";
  ctx.fillText($("verdictText").textContent.slice(0, 105), 70, 622);

  ctx.fillStyle = "#94a3b8";
  ctx.font = "16px sans-serif";
  ctx.fillText(`Ghi chú: ${note}`, 70, 662);

  const link = document.createElement("a");
  link.download = `bao-cao-pin-${slugify(selectedVehicle)}-${Date.now()}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
  showToast("Đã tải ảnh báo cáo PNG!");
}

function exportCsv() {
  if (!history.length) return showToast("Chưa có dữ liệu log để xuất CSV.");
  const cols = ["timestamp", "soc", "soc_bms", "soh", "pack_voltage", "pack_current", "power_kw", "cell_v_min", "cell_v_max", "cell_delta_mv", "temp_min", "temp_max", "aux_12v", "est_range_km", "odo"];
  const rows = [cols.join(",")];
  for (const row of history) {
    rows.push(cols.map((k) => {
      if (k === "timestamp") return new Date(row.timestamp).toISOString();
      return row[k] ?? "";
    }).join(","));
  }
  downloadBlob(rows.join("\n"), `obd-log-${slugify(selectedVehicle)}-${Date.now()}.csv`, "text/csv;charset=utf-8");
  showToast("Đã xuất file CSV!");
}

function exportJson() {
  if (!history.length && !latestTelemetry) return showToast("Chưa có dữ liệu để xuất JSON.");
  const payload = {
    vehicle: selectedVehicle,
    plate: $("plateInput").value.trim() || null,
    note: $("noteInput").value.trim() || null,
    exported_at: new Date().toISOString(),
    latest: latestTelemetry,
    samples: history
  };
  downloadBlob(JSON.stringify(payload, null, 2), `obd-session-${slugify(selectedVehicle)}-${Date.now()}.json`, "application/json");
  showToast("Đã xuất file JSON!");
}

/* ===========================
 * OBD Scanner & STP Tools
 * =========================== */

function appendLog(kind, text) {
  const box = $("terminalLog");
  if (!box) return;
  const line = document.createElement("div");
  line.className = `log-${kind}`;
  const ts = new Date().toLocaleTimeString("vi-VN");
  line.textContent = `[${ts}] ${text}`;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

async function sendManualCommand() {
  const cmd = $("cmdInput").value.trim();
  if (!cmd) return;
  if (!obd.connected) {
    showToast("Hãy kết nối adapter OBD (hoặc Giả lập) ở tab Giám sát Pin trước.");
    return;
  }
  obd.busy = true;
  try {
    await obd.sendSafe(cmd, 6000);
  } catch (e) {
    showToast(e.message);
  } finally {
    obd.busy = false;
  }
}

async function runAutoProbeUI() {
  if (!obd.connected) return showToast("Hãy kết nối adapter OBD (hoặc Giả lập) trước khi chạy Auto-Probe.");
  activeAbort = new AbortController();
  $("btnAutoProbe").disabled = true;
  $("btnStopProbe").disabled = false;
  $("btnScanDid").disabled = true;
  obd.busy = true;

  try {
    lastProbeReport = await obd.runAutoProbe(({ percent, message }) => {
      $("probeProgress").style.width = `${percent}%`;
      $("probeStatus").textContent = `${percent}% — ${message}`;
    }, activeAbort.signal);

    $("btnExportProbe").disabled = false;
    const ecuCount = lastProbeReport.responsive_ecus.length;
    appendLog("info", `=== KẾT QUẢ AUTO-PROBE: Tìm thấy ${ecuCount} ECU phản hồi ===`);
    appendLog("info", JSON.stringify(lastProbeReport, null, 2));
    showToast(`Hoàn tất Auto-Probe (${ecuCount} ECU phản hồi)`);
  } catch (e) {
    $("probeStatus").textContent = e.message;
    appendLog("err", e.message);
  } finally {
    obd.busy = false;
    $("btnAutoProbe").disabled = false;
    $("btnStopProbe").disabled = true;
    $("btnScanDid").disabled = false;
    activeAbort = null;
  }
}

async function runDidScanUI() {
  if (!obd.connected) return showToast("Hãy kết nối adapter OBD trước khi quét DID.");
  const header = $("scanHeader").value.trim().toUpperCase();
  const startHex = $("scanRangeStart").value.trim().toUpperCase();
  const endHex = $("scanRangeEnd").value.trim().toUpperCase();

  activeAbort = new AbortController();
  $("btnScanDid").disabled = true;
  $("btnAutoProbe").disabled = true;
  $("btnStopProbe").disabled = false;
  obd.busy = true;

  try {
    const hits = await obd.scanDidRange(header, startHex, endHex, ({ percent, currentDid, hits: h }) => {
      $("probeProgress").style.width = `${percent}%`;
      $("probeStatus").textContent = `Đang quét ${header} · DID 22 ${currentDid} (${percent}%) — Tìm thấy ${h.length} mã`;
    }, activeAbort.signal);

    appendLog("info", `=== QUÉT DID ${header} (${startHex}..${endHex}): Có ${hits.length} DID phản hồi ===`);
    for (const item of hits) {
      appendLog("rx", `DID 22 ${item.did} (${item.length}B): ${item.hex}  | u8=${item.u8} u16=${item.u16 ?? "-"}`);
    }
    showToast(`Quét xong: ${hits.length} DID có dữ liệu`);
  } catch (e) {
    $("probeStatus").textContent = e.message;
    appendLog("err", e.message);
  } finally {
    obd.busy = false;
    $("btnScanDid").disabled = false;
    $("btnAutoProbe").disabled = false;
    $("btnStopProbe").disabled = true;
    activeAbort = null;
  }
}

function testHexDecode() {
  try {
    const cmd = $("hexCmd").value.trim();
    const raw = $("hexResp").value.trim();
    const payload = extractPayload(cmd, raw);
    const def = {
      byte: Number($("hexByte").value || 0),
      so_byte: Number($("hexLen").value || 1),
      he_so: Number($("hexScale").value || 1),
      bu: Number($("hexBias").value || 0),
      formula: $("hexFormula").value.trim() || null
    };
    const val = decodeValue(payload, def);
    $("hexDecodeOutput").style.color = "var(--good)";
    $("hexDecodeOutput").textContent = `Payload [${bytesToHex(payload, " ")}] → ${val.toFixed(3)}`;
  } catch (e) {
    $("hexDecodeOutput").style.color = "var(--danger)";
    $("hexDecodeOutput").textContent = `Lỗi: ${e.message}`;
  }
}

function saveVehicleObdJson() {
  try {
    const parsed = JSON.parse($("vehicleObdJson").value);
    if (!parsed || typeof parsed !== "object" || !parsed.obd) {
      throw new Error('JSON cần có trường "obd" (VD: { "da_thu_xe_that": true, "obd": { "tx_header": "7E4", "pids": {...} } })');
    }
    vehicles[selectedVehicle].obd = parsed.obd;
    vehicles[selectedVehicle].da_thu_xe_that = Boolean(parsed.da_thu_xe_that);
    if (parsed.obd.tx_header) vehicles[selectedVehicle].header = parsed.obd.tx_header;

    const overrides = JSON.parse(localStorage.getItem(STORAGE_OVERRIDES_KEY) || "{}");
    overrides[selectedVehicle] = {
      da_thu_xe_that: vehicles[selectedVehicle].da_thu_xe_that,
      obd: vehicles[selectedVehicle].obd
    };
    localStorage.setItem(STORAGE_OVERRIDES_KEY, JSON.stringify(overrides));
    onVehicleChanged();
    renderModelsTable();
    showToast(`Đã lưu cấu hình OBD cho ${selectedVehicle}!`);
  } catch (e) {
    showToast(`JSON không hợp lệ: ${e.message}`);
  }
}

/* ===========================
 * No-OBD Calculators
 * =========================== */

function updateCalculatorLabels() {
  if ($("calcModelLabel1")) $("calcModelLabel1").textContent = selectedVehicle;
  if ($("calcModelLabel2")) $("calcModelLabel2").textContent = selectedVehicle;
}

function computeSohEstimate() {
  const specs = vehicles[selectedVehicle]?.specs;
  if (!specs) return;

  const method = $("sohMethod").value;
  const isCharge = method === "charge_session";
  $("groupKwhCharged").style.display = isCharge ? "flex" : "none";
  $("groupChargeType").style.display = isCharge ? "flex" : "none";
  $("groupDriveKm").style.display = isCharge ? "none" : "flex";
  $("groupDriveCond").style.display = isCharge ? "none" : "flex";

  const p1 = Number($("sohStartPct").value);
  const p2 = Number($("sohEndPct").value);
  const deltaPct = Math.abs(p2 - p1);

  if (!deltaPct || deltaPct < 5) {
    $("estSohVal").textContent = "-- %";
    $("estUsableVal").textContent = "-- kWh";
    $("estFullRangeVal").textContent = "-- km";
    $("estSohVerdict").textContent = "Biên độ % pin tối thiểu 5%";
    return;
  }

  let estUsable = 0;
  let estSoh = 0;
  let estFullRange = 0;

  if (isCharge) {
    const kwhBilled = Number($("sohKwhCharged").value);
    const eff = Number($("sohChargeEff").value);
    const kwhIntoBattery = kwhBilled * eff;
    estUsable = kwhIntoBattery / (deltaPct / 100);
    estSoh = (estUsable / specs.usable_kwh) * 100;
    estFullRange = specs.range_km * (Math.min(estSoh, 105) / 100);
  } else {
    const km = Number($("sohDriveKm").value);
    const condFactor = Number($("sohDriveFactor").value);
    const expectedFullReal = specs.range_km * condFactor;
    estFullRange = km / (deltaPct / 100);
    estSoh = (estFullRange / expectedFullReal) * 100;
    estUsable = specs.usable_kwh * (Math.min(estSoh, 105) / 100);
  }

  const clampedSoh = Math.max(0, Math.min(115, estSoh));
  $("estSohVal").textContent = `${clampedSoh.toFixed(1)} %`;
  $("estUsableVal").textContent = `${estUsable.toFixed(1)} / ${specs.usable_kwh} kWh`;
  $("estFullRangeVal").textContent = `${Math.round(estFullRange)} km`;

  const verdict = $("estSohVerdict");
  const valEl = $("estSohVal");
  if (clampedSoh >= 92) {
    valEl.style.color = "var(--good)";
    verdict.style.color = "var(--good)";
    verdict.textContent = "Pin rất khỏe (hao hụt tối thiểu)";
  } else if (clampedSoh >= 80) {
    valEl.style.color = "var(--good)";
    verdict.style.color = "var(--good)";
    verdict.textContent = "Bình thường theo tuổi pin";
  } else if (clampedSoh >= (specs.warranty_soh_min || 70)) {
    valEl.style.color = "var(--warn)";
    verdict.style.color = "var(--warn)";
    verdict.textContent = "Pin đã chai khá rõ — nên check OBD";
  } else {
    valEl.style.color = "var(--danger)";
    verdict.style.color = "var(--danger)";
    verdict.textContent = "Dưới ngưỡng bảo hành 70%!";
  }
}

function computeChargingEstimate() {
  const specs = vehicles[selectedVehicle]?.specs;
  if (!specs) return;

  const from = Math.max(0, Math.min(99, Number($("chgFrom").value)));
  const to = Math.max(from + 1, Math.min(100, Number($("chgTo").value)));
  const [stationKwStr, kind] = $("chgPower").value.split("|");
  const stationKw = Number(stationKwStr);
  const price = Math.max(0, Number($("chgPrice").value));

  const carMaxKw = kind === "dc" ? (specs.max_dc_kw || 60) : (specs.max_ac_kw || 7.2);
  const eff = kind === "dc" ? 0.93 : 0.88;
  const peakKw = Math.min(stationKw, carMaxKw);

  // Split charging into fast segment (<=80%) and taper segment (>80%)
  const pctBelow80 = Math.max(0, Math.min(to, 80) - Math.min(from, 80));
  const pctAbove80 = Math.max(0, to - Math.max(from, 80));

  const kwhBelow80 = specs.usable_kwh * (pctBelow80 / 100);
  const kwhAbove80 = specs.usable_kwh * (pctAbove80 / 100);
  const netKwh = kwhBelow80 + kwhAbove80;
  const billedKwh = netKwh / eff;

  // Average power: DC sustains ~82% of peak below 80%, tapers to ~35% above 80%
  const avgKwLow = kind === "dc" ? peakKw * 0.82 : peakKw * 0.96;
  const avgKwHigh = kind === "dc" ? Math.min(peakKw * 0.35, 22) : peakKw * 0.72;
  const hours = (kwhBelow80 / Math.max(1, avgKwLow)) + (kwhAbove80 / Math.max(1, avgKwHigh));
  const totalMin = Math.round(hours * 60);

  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const timeText = h > 0 ? `${h} giờ ${m} phút` : `${m} phút`;

  const cost = Math.round(billedKwh * price);
  const addedRangeKm = specs.range_km * ((to - from) / 100) * 0.85; // real-world ~85% of NEDC/WLTP
  const gasCost = Math.round((addedRangeKm / 100) * 7.0 * 22000);
  const save = Math.max(0, gasCost - cost);

  $("chgTimeVal").textContent = timeText;
  $("chgCostVal").textContent = `${cost.toLocaleString("vi-VN")} đ`;
  $("chgKwhVal").textContent = `${billedKwh.toFixed(1)} kWh`;
  $("chgSaveVal").textContent = `${save.toLocaleString("vi-VN")} đ`;
  $("chgNote").textContent = `Công suất tiếp nhận tối đa của ${selectedVehicle}: ${carMaxKw} kW (${kind.toUpperCase()}). Trụ đang chọn chạy thực tế tối đa ${peakKw} kW · Cộng thêm ~${Math.round(addedRangeKm)} km thực tế.`;
}

/* ===========================
 * Models Reference Table
 * =========================== */

function renderModelsTable() {
  const tbody = $("modelsTableBody");
  if (!tbody) return;
  tbody.innerHTML = "";
  for (const [name, cfg] of Object.entries(vehicles)) {
    const s = cfg.specs || {};
    const pidCount = Object.keys(cfg.obd?.pids || {}).length;
    const statusHtml = cfg.da_thu_xe_that
      ? `<span class="badge badge-good">Đã xác thực (${pidCount} PID)</span>`
      : pidCount > 0
        ? `<span class="badge badge-info">Có ${pidCount} PID (chưa test xe)</span>`
        : `<span class="badge badge-warn">Chờ dữ liệu STP (01 5B)</span>`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${name}</strong><div style="font-size:0.75rem;color:var(--text-muted);">${s.segment || ""}</div></td>
      <td class="num">${s.battery_kwh ?? "--"} / ${s.usable_kwh ?? "--"} kWh</td>
      <td>${s.chemistry ?? "--"}</td>
      <td class="num">${s.nominal_v ?? "--"} V · ${s.cells_series ?? "--"}s</td>
      <td class="num">${s.range_km ?? "--"} km (${s.range_standard || ""})</td>
      <td class="num">${s.max_dc_kw ?? "--"} kW</td>
      <td>${statusHtml}</td>
    `;
    tbody.appendChild(tr);
  }
}

/* ===========================
 * Utilities
 * =========================== */

function slugify(str) {
  return String(str || "xe")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3400);
}

init();
