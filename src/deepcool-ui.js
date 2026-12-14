#!/usr/bin/env node
"use strict";
/**
 * DeepCool AK500S-DIGITAL — official app UI on Linux.
 *
 * Serves the real Electron renderer (DeepCool's own assets, extracted
 * per-user — see scripts/get-renderer.sh) and shims its IPC layer
 * (window.ipcRenderer / window.electron) onto a Node backend that:
 *   - answers the channels the AK500S-DIGITAL flow actually uses
 *   - reads real CPU temp/usage (k10temp + /proc/stat, same as ak500s.js)
 *   - drives the physical LCD display (mode 1 = temp, 2 = usage, 3 = alternating)
 *
 * Usage:
 *   node deepcool-ui.js                     # http://127.0.0.1:8422
 *   node deepcool-ui.js --port 8422 --interval 3 --device /dev/hidraw2
 *   node deepcool-ui.js --no-device         # UI only, no hardware writes
 *
 * Zero dependencies. Needs the renderer once: deepcool-get-renderer.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile, execFileSync } = require("child_process");
const {
  pktInit,
  pktTemp,
  pktUsage,
  findDeviceNode,
  openDevice,
  writePacket,
  readCpuTempC,
  readCpuUsagePct,
  hex,
} = require("./ak500s.js");

// ---- CLI ----
const argv = process.argv.slice(2);
function flag(name, dflt) {
  const i = argv.indexOf("--" + name);
  if (i === -1) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith("--") ? true : v;
}
const PORT = parseInt(flag("port", "8422"), 10);
const INTERVAL = Math.max(1, parseInt(flag("interval", "3"), 10));
const NO_DEVICE = argv.includes("--no-device");
const VERBOSE = argv.includes("--verbose");
let DEVICE_PREF = typeof flag("device", "") === "string" ? flag("device", "") : "";

// The renderer is DeepCool's proprietary bundle; it is never shipped with this
// project. Look for it in: $DEEPCOOL_RENDERER, the install layout
// (/opt/deepcool-linux/renderer), the per-user extraction
// (~/.local/share/deepcool-linux/renderer), or a dev checkout.
function resolveRendererRoot() {
  const candidates = [];
  if (process.env.DEEPCOOL_RENDERER) candidates.push(process.env.DEEPCOOL_RENDERER);
  candidates.push(path.resolve(__dirname, "..", "renderer"));
  candidates.push(path.join(os.homedir(), ".local", "share", "deepcool-linux", "renderer"));
  candidates.push(path.resolve(__dirname, "..", "deepcool-re", "extracted", "out", "renderer"));
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "index.html"))) return c;
  }
  return candidates[0];
}
const RENDERER_ROOT = resolveRendererRoot();

// State lives in the user's config dir so a system-wide install stays writable.
const STATE_FILE =
  process.env.DEEPCOOL_STATE ||
  path.join(os.homedir(), ".config", "deepcool-linux", "ui-state.json");

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}
function vlog(...a) {
  if (VERBOSE) console.log(new Date().toISOString(), ...a);
}

// ---- persisted state ----
const DEFAULT_STATE = {
  language: "en",
  temperatureDisplay: 0, // 0 = °C, 1 = °F
  launch: false,
  mode: 1, // 1 = temp only, 2 = usage only, 3 = alternating, 0 = idle
  rgbOptical: 0,
  interval: INTERVAL,
};
let state = { ...DEFAULT_STATE };
try {
  state = { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) };
} catch {
  /* first run */
}
function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    log("state save failed:", e.message);
  }
}

// ---- sensor sampling (single source for UI + display loop) ----
const cache = { temp: 0, usage: 0 };

// ---- GPU: NVIDIA via nvidia-smi (async, cached), AMD iGPU sysfs fallback ----
const gpu = { name: "", name2: "", clock: 0, temperature: 0, power: 0, usage: 0, memSize: 0, memUsage: 0, memoryClock: 0 };
let gpuIsNvidia = true;
function pollAmdGpu() {
  try {
    for (const h of fs.readdirSync("/sys/class/hwmon")) {
      try {
        if (fs.readFileSync(`/sys/class/hwmon/${h}/name`, "utf8").trim() !== "amdgpu") continue;
        const t = parseInt(fs.readFileSync(`/sys/class/hwmon/${h}/temp1_input`, "utf8").trim(), 10);
        if (Number.isFinite(t)) gpu.temperature = Math.round(t / 1000);
      } catch {}
    }
  } catch {}
  try {
    for (const c of fs.readdirSync("/sys/class/drm")) {
      try {
        const busy = parseInt(fs.readFileSync(`/sys/class/drm/${c}/device/gpu_busy_percent`, "utf8").trim(), 10);
        if (Number.isFinite(busy)) {
          gpu.usage = Math.min(100, Math.max(0, busy));
          break;
        }
      } catch {}
    }
  } catch {}
  if (!gpu.name) gpu.name = "AMD Radeon Graphics";
}
function pollGpu() {
  execFile(
    "nvidia-smi",
    [
      "--query-gpu=name,temperature.gpu,utilization.gpu,power.draw,memory.used,memory.total,clocks.current.graphics,clocks.current.memory",
      "--format=csv,noheader,nounits",
    ],
    { timeout: 4000 },
    (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        if (gpuIsNvidia) {
          gpuIsNvidia = false;
          log("nvidia-smi unavailable, falling back to amdgpu sysfs");
        }
        pollAmdGpu();
        return;
      }
      const line = stdout.trim().split("\n")[0];
      if (!line) return;
      const f = line.split(",").map((s) => s.trim());
      const num = (i) => {
        const v = parseFloat(f[i]);
        return Number.isFinite(v) ? v : 0;
      };
      gpu.name = f[0] || gpu.name;
      gpu.temperature = Math.round(num(1));
      gpu.usage = Math.min(100, Math.max(0, Math.round(num(2))));
      gpu.power = Math.round(num(3));
      gpu.memUsage = +(num(4) / 1024).toFixed(1); // MiB -> GB
      gpu.memSize = +(num(5) / 1024).toFixed(1);
      gpu.clock = Math.round(num(6));
      gpu.memoryClock = Math.round(num(7));
    }
  );
}
pollGpu();
const gpuTimer = setInterval(pollGpu, 2000);

// ---- disk I/O sectors (/sys/block/*/stat, 512 B units) ----
function readDiskSectors() {
  let read = 0;
  let write = 0;
  try {
    for (const d of fs.readdirSync("/sys/block")) {
      if (/^(loop|dm-|sr|zram|ram)/.test(d)) continue;
      try {
        const f = fs.readFileSync("/sys/block/" + d + "/stat", "utf8").trim().split(/\s+/);
        read += parseInt(f[2], 10) || 0; // sectors read
        write += parseInt(f[6], 10) || 0; // sectors written
      } catch {}
    }
  } catch {}
  return { read, write };
}

// ---- network bytes (/proc/net/dev; skip lo / VPN / container interfaces) ----
function readNetBytes() {
  let rx = 0;
  let tx = 0;
  try {
    const s = fs.readFileSync("/proc/net/dev", "utf8");
    for (const line of s.split("\n").slice(2)) {
      const i = line.indexOf(":");
      if (i === -1) continue;
      const name = line.slice(0, i).trim();
      if (!name || /^(lo|tailscale|docker|br-|veth|virbr|zt|wg)/.test(name)) continue;
      const f = line.slice(i + 1).trim().split(/\s+/);
      rx += parseInt(f[0], 10) || 0;
      tx += parseInt(f[8], 10) || 0;
    }
  } catch {}
  return { rx, tx };
}

// ---- CPU package power via RAPL (0 while RAPL is disabled) ----
function readRaplUj() {
  for (const p of [
    "/sys/class/powercap/intel-rapl:0/energy_uj",
    "/sys/class/powercap/intel-rapl:0:0/energy_uj",
  ]) {
    try {
      const v = parseInt(fs.readFileSync(p, "utf8").trim(), 10);
      if (Number.isFinite(v) && v > 0) return v;
    } catch {}
  }
  return null;
}

// ---- SSD temperature (nvme hwmon, hottest drive) ----
function ssdTempC() {
  let max = 0;
  try {
    for (const h of fs.readdirSync("/sys/class/hwmon")) {
      try {
        if (fs.readFileSync(`/sys/class/hwmon/${h}/name`, "utf8").trim() !== "nvme") continue;
        const t = parseInt(fs.readFileSync(`/sys/class/hwmon/${h}/temp1_input`, "utf8").trim(), 10);
        if (Number.isFinite(t) && t > max) max = t;
      } catch {}
    }
  } catch {}
  return Math.round(max / 1000);
}

// ---- connectivity (eth/wifi via sysfs operstate; bluetooth via rfkill) ----
let connectivity = { ethernet: "unknown", wifi: "unknown", bluetooth: "unknown" };
function ifaceUpByPrefix(prefixes) {
  try {
    for (const n of fs.readdirSync("/sys/class/net")) {
      if (!prefixes.some((p) => n.startsWith(p))) continue;
      try {
        if (fs.readFileSync(`/sys/class/net/${n}/operstate`, "utf8").trim() === "up") return true;
      } catch {}
    }
  } catch {}
  return false;
}
function pollConnectivity() {
  connectivity.ethernet = ifaceUpByPrefix(["en", "eth"]) ? "active" : "inactive";
  connectivity.wifi = ifaceUpByPrefix(["wl"]) ? "connected" : "disconnected";
  execFile("rfkill", ["list", "bluetooth"], { timeout: 3000 }, (err, stdout) => {
    if (err) {
      if (fs.existsSync("/sys/class/bluetooth/hci0")) connectivity.bluetooth = "on";
      return;
    }
    connectivity.bluetooth = /Soft blocked: no/.test(stdout || "") ? "on" : "off";
  });
}
pollConnectivity();
const connTimer = setInterval(pollConnectivity, 5000);

// ---- disk list (df: real filesystems only, "/" first, then by size) ----
let diskListCache = { t: 0, data: [] };
function diskList() {
  const now = Date.now();
  if (now - diskListCache.t < 10000 && diskListCache.data.length) return diskListCache.data;
  const data = [];
  try {
    const out = execFileSync("df", ["-B1", "--local", "--output=target,fstype,size,used,pcent"], { timeout: 4000 }).toString();
    const skipFs = new Set(["tmpfs", "devtmpfs", "efivarfs", "squashfs", "iso9660", "overlay", "ramfs"]);
    const rows = [];
    for (const line of out.split("\n").slice(1)) {
      const m = line.trim().split(/\s+/);
      if (m.length < 5) continue;
      const [target, fstype, size, used, pcent] = m;
      if (skipFs.has(fstype)) continue;
      if (/^\/(run|dev|sys|proc|snap|boot\/efi)/.test(target)) continue;
      const sizeB = parseInt(size, 10);
      const usedB = parseInt(used, 10);
      if (!Number.isFinite(sizeB) || sizeB <= 0 || !Number.isFinite(usedB)) continue;
      rows.push({
        name: target,
        size: +(sizeB / 1073741824).toFixed(1),
        used: +(usedB / 1073741824).toFixed(1),
        usedRate: parseInt(pcent, 10) || (sizeB ? Math.round((usedB / sizeB) * 100) : 0),
        sort: target === "/" ? -2 : sizeB,
      });
    }
    rows.sort((a, b) => a.sort - b.sort);
    for (const r of rows) data.push({ name: r.name, size: r.size, used: r.used, usedRate: r.usedRate });
  } catch (e) {
    vlog("disk list error:", e.message);
  }
  diskListCache = { t: now, data };
  return data;
}

// ---- GPU list for app/get-systeminfo (renderer parses "addr speedGT/s xlanes") ----
function gpuPciBus(vendorId) {
  try {
    for (const d of fs.readdirSync("/sys/bus/pci/devices")) {
      try {
        if (fs.readFileSync(`/sys/bus/pci/devices/${d}/vendor`, "utf8").trim() !== vendorId) continue;
        const cls = fs.readFileSync(`/sys/bus/pci/devices/${d}/class`, "utf8").trim();
        if (!/^0x03/.test(cls)) continue;
        let speed = "";
        let width = "";
        try {
          speed = (fs.readFileSync(`/sys/bus/pci/devices/${d}/current_link_speed`, "utf8").match(/[\d.]+/) || [""])[0];
        } catch {}
        try {
          width = fs.readFileSync(`/sys/bus/pci/devices/${d}/current_link_width`, "utf8").trim();
        } catch {}
        return { bus: `${d} ${speed}GT/s x${width}`, name: d };
      } catch {}
    }
  } catch {}
  return null;
}
function gpuListForSystemInfo() {
  const out = [];
  const nv = gpuPciBus("0x10de");
  if (nv) out.push({ name: gpu.name || "NVIDIA GPU", default: true, bus: nv.bus });
  const amd = gpuPciBus("0x1002");
  if (amd) out.push({ name: "AMD Radeon Graphics", default: false, bus: amd.bus });
  return out;
}

// ---- Computer Configuration (spec page) data ----
function systemName() {
  try {
    const s = fs.readFileSync("/etc/os-release", "utf8");
    const m = s.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) return m[1].trim();
  } catch {}
  return "Linux " + os.release();
}
function mainboardName() {
  try {
    const board = fs.readFileSync("/sys/class/dmi/id/board_name", "utf8").trim();
    const vendor = fs.readFileSync("/sys/class/dmi/id/board_vendor", "utf8").trim();
    if (board && !/^to be filled|^default string$/i.test(board)) return vendor && vendor !== "Default string" ? vendor + " " + board : board;
  } catch {}
  return "Unknown";
}
function diskNames() {
  const names = [];
  try {
    for (const d of fs.readdirSync("/sys/block")) {
      if (/^(loop|dm-|sr|zram|ram)/.test(d)) continue;
      try {
        let model = fs.readFileSync(`/sys/block/${d}/device/model`, "utf8").trim();
        if (!model) model = fs.readFileSync(`/sys/block/${d}/device/vendor`, "utf8").trim();
        if (model && !names.includes(model)) names.push(model);
      } catch {}
    }
  } catch {}
  if (!names.length) for (const r of diskList()) names.push(r.name);
  return names;
}
let ramNamesCache = null;
function ramNames() {
  if (ramNamesCache) return ramNamesCache;
  const names = [];
  try {
    // DIMM part numbers need root; when unavailable fall back to total size.
    const out = execFileSync("dmidecode", ["-t", "17"], { timeout: 2500 }).toString();
    for (const block of out.split(/^Memory Device[^\n]*$/m)) {
      const size = (block.match(/^\s*Size\s*:\s*(.+)$/m) || [])[1];
      if (!size || /no module|not installed/i.test(size)) continue;
      const mfr = ((block.match(/^\s*Manufacturer\s*:\s*(.+)$/m) || [])[1] || "").trim();
      const part = ((block.match(/^\s*Part Number\s*:\s*(.+)$/m) || [])[1] || "").trim();
      const type = ((block.match(/^\s*Type\s*:\s*(.+)$/m) || [])[1] || "").trim();
      const label = [mfr, part, size.trim(), type].filter((x) => x && !/^(unknown|no module)$/i.test(x)).join(" ");
      if (label) names.push(label);
    }
  } catch {}
  ramNamesCache = names.length ? names : [memInfo().size + " GB RAM"];
  return ramNamesCache;
}

// ---- rate snapshots (1 s deltas) ----
const RATE = { diskRead: 0, diskWrite: 0, netUp: 0, netDown: 0, cpuPower: 0 };
let prevSectors = null;
let prevNet = null;
let prevRapl = null;
let prevT = Date.now();
try {
  readCpuUsagePct(); // prime delta counter
} catch {}
prevSectors = readDiskSectors();
prevNet = readNetBytes();
prevRapl = readRaplUj();

function sample() {
  try {
    cache.temp = readCpuTempC();
  } catch (e) {
    vlog("cpu temp read error:", e.message);
  }
  try {
    cache.usage = readCpuUsagePct();
  } catch (e) {
    vlog("cpu usage read error:", e.message);
  }
  const now = Date.now();
  const dt = (now - prevT) / 1000;
  prevT = now;
  if (dt <= 0) return;
  try {
    const s = readDiskSectors();
    if (prevSectors && s.read >= prevSectors.read && s.write >= prevSectors.write) {
      RATE.diskRead = +(((s.read - prevSectors.read) * 512) / 1048576 / dt).toFixed(2); // MB/s
      RATE.diskWrite = +(((s.write - prevSectors.write) * 512) / 1048576 / dt).toFixed(2);
    }
    prevSectors = s;
  } catch {}
  try {
    const n = readNetBytes();
    if (prevNet && n.rx >= prevNet.rx && n.tx >= prevNet.tx) {
      RATE.netDown = +((n.rx - prevNet.rx) / 1024 / dt).toFixed(1); // KB/s
      RATE.netUp = +((n.tx - prevNet.tx) / 1024 / dt).toFixed(1);
    }
    prevNet = n;
  } catch {}
  try {
    const uj = readRaplUj();
    if (uj !== null && prevRapl !== null && uj >= prevRapl) {
      RATE.cpuPower = +((uj - prevRapl) / 1e6 / dt).toFixed(1); // W
    }
    prevRapl = uj;
  } catch {}
}
sample();
const sensorTimer = setInterval(sample, 1000);

function cpuName() {
  try {
    const s = fs.readFileSync("/proc/cpuinfo", "utf8");
    const m = s.match(/model name\s*:\s*(.+)/);
    if (m) return m[1].trim();
  } catch {}
  return "CPU";
}
function cpuClockMHz() {
  try {
    const s = fs.readFileSync("/proc/cpuinfo", "utf8");
    const vals = [...s.matchAll(/cpu MHz\s*:\s*([\d.]+)/g)].map((m) => parseFloat(m[1]));
    if (vals.length) return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  } catch {}
  return 0;
}
function memInfo() {
  const out = { size: 0, usage: 0, used: 0, clock: 0, usedRate: 0 };
  try {
    const s = fs.readFileSync("/proc/meminfo", "utf8");
    const grab = (k) => {
      const m = s.match(new RegExp(k + ":\\s+(\\d+)"));
      return m ? parseInt(m[1], 10) : 0;
    };
    const totalKb = grab("MemTotal");
    const availKb = grab("MemAvailable");
    out.size = +(totalKb / 1048576).toFixed(1); // GiB
    out.used = +((totalKb - availKb) / 1048576).toFixed(1);
    out.usedRate = totalKb ? Math.round(((totalKb - availKb) / totalKb) * 100) : 0;
    out.usage = out.usedRate;
  } catch {}
  return out;
}
function timeStr() {
  const d = new Date();
  let h = d.getHours();
  const amOrPm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return { value: String(h).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"), amOrPm };
}

// ---- device control ----
let fd = null;
let devicePath = null;
let showingTemp = false; // toggled by alternating mode
let loopTimer = null;

function ensureDevice() {
  if (NO_DEVICE) return false;
  if (fd !== null) return true;
  const node = findDeviceNode(DEVICE_PREF || undefined);
  if (!node) return false;
  try {
    fd = openDevice(node);
    devicePath = node;
    writePacket(fd, pktInit(), false);
    log("device connected:", node, "init sent");
    return true;
  } catch (e) {
    fd = null;
    vlog("device open failed:", e.message);
    return false;
  }
}
function writeDisp(buf) {
  if (NO_DEVICE) {
    vlog("dry display:", hex(buf));
    return;
  }
  if (!ensureDevice()) return;
  try {
    writePacket(fd, buf, false);
    vlog("display:", hex(buf));
  } catch (e) {
    log("write failed, reopening next tick:", e.message);
    try {
      fs.closeSync(fd);
    } catch {}
    fd = null;
  }
}
function tick() {
  const t = cache.temp;
  const u = cache.usage;
  if (state.mode === 1) writeDisp(pktTemp(t));
  else if (state.mode === 2) writeDisp(pktUsage(u));
  else if (state.mode === 3) {
    showingTemp = !showingTemp;
    writeDisp(showingTemp ? pktTemp(t) : pktUsage(u));
  }
  // mode 0: idle, hold last image
}
function startLoop() {
  stopLoop();
  if (state.mode === 0) return;
  loopTimer = setInterval(tick, Math.max(1, state.interval || INTERVAL) * 1000);
  tick();
}
function stopLoop() {
  if (loopTimer) clearInterval(loopTimer);
  loopTimer = null;
}

// ---- IPC backend ----
const SERIAL = "AK500S-DIGITAL-0001";
function deviceData() {
  return {
    serialNumber: SERIAL,
    mode: { value: state.mode },
    options: {
      cpuFanIOInterface: "",
      gyroStatus: 0,
      noLoadScreen: 0,
      pumpFanIOInterface: "",
      rgbOptical: state.rgbOptical,
      screenBrightness: 0,
      screenRotate: 0,
      rgboptical: state.rgbOptical,
      screenStatus: 1,
    },
    situationalMode: { auxiliaryAreaMode: 0, mainAreaMode: 0, spectrumType: 0, styleType: 0 },
    motionMode: { animation: 0, duration: 0, gifRgbStatus: 0, picRgbStatus: 0 },
    motionModeScreen: { type: 0, index: 0 },
    recorderMode: { cpuClock: 0, cpuTemperature: 0 },
  };
}
function deviceListItem() {
  return {
    productName: "AK500S-DIGITAL",
    serialNumber: SERIAL,
    subheadingName: "Digital Air Cooler",
    devicesImg: "ak500s.png",
    productId: 42,
    version: "1.0.0",
    data: { options: deviceData().options },
  };
}

const handlers = {
  "app/get-setting": () => ({
    code: 0,
    data: {
      launch: state.launch,
      temperatureDisplay: state.temperatureDisplay,
      language: state.language,
      version: "1.2.17",
    },
  }),
  "app/set-setting": (params) => {
    if (params && typeof params === "object") {
      if ("launch" in params) state.launch = !!params.launch;
      if ("temperatureDisplay" in params) state.temperatureDisplay = params.temperatureDisplay | 0;
      if ("language" in params) state.language = String(params.language || "en");
      saveState();
    }
    return { code: 0, data: true };
  },
  "app/get-device-list": () => {
    const connected = NO_DEVICE ? true : Boolean(findDeviceNode(DEVICE_PREF || undefined));
    return { code: 0, data: connected ? [deviceListItem()] : [] };
  },
  "app/get-co-branding": () => ({ code: 0, data: false }),
  "app/get-sensors-data": () => ({
    code: 0,
    data: {
      cpu: {
        name: cpuName(),
        name2: "",
        temperature: cache.temp,
        usage: cache.usage,
        power: RATE.cpuPower,
        clock: cpuClockMHz(),
      },
      gpu: { ...gpu },
      network: { upload: RATE.netUp, download: RATE.netDown },
      disk: { read: RATE.diskRead, write: RATE.diskWrite, temperature: ssdTempC() },
      memory: memInfo(),
      mainboard: { v3: 0, v5: 0, v12: 0, fan: {} },
      time: timeStr(),
      connectivity: { ...connectivity },
    },
  }),
  "app/get-systeminfo": () => ({
    code: 0,
    data: {
      deviceName: os.hostname(),
      systemName: systemName(),
      cpuName: cpuName(),
      mainboardName: mainboardName(),
      ramName: ramNames(),
      diskName: diskNames(),
      system: "Linux",
      osVersion: os.release(),
      cpu: cpuName(),
      motherboard: mainboardName(),
      memory: memInfo().size + " GiB",
      appVersion: "1.2.17",
      gpu: gpuListForSystemInfo(),
    },
  }),
  "app/get-disk-list": () => ({ code: 0, data: diskList() }),
  "app/get-fan-interface": () => ({ code: 0, data: [] }),

  // Smart Global Fan Control: the AK500S is display-only (fan sits on the
  // motherboard header). Fan curves are motherboard/PWM level; this box exposes
  // no PWM or fan sensors to userspace, so serve a clean empty state.
  "fan-manager:get-config": () => ({ code: 0, data: { fans: {}, fanLabels: {}, motherboardControl: false } }),
  "fan-manager:get-runtime-state": () => ({ code: 0, data: { currentPwm: {}, motherboardControl: false } }),
  "fan-manager:set-motherboard-control": () => ({ code: 0, data: true }),
  "fan-manager:apply-preset": () => ({ code: 0, data: true }),
  "fan-manager:apply-preset-all": () => ({ code: 0, data: true }),
  "fan-manager:apply-settings": () => ({ code: 0, data: true }),
  "fan-manager:set-curve": () => ({ code: 0, data: true }),
  "fan-manager:set-ramp": () => ({ code: 0, data: true }),
  "fan-manager:set-fan-labels": () => ({ code: 0, data: true }),
  "fan-manager:set-temp-source": () => ({ code: 0, data: true }),
  "fan-manager:set-smart-control-leader": () => ({ code: 0, data: true }),
  "fan-control:list": () => ({ code: 0, data: [] }),
  "fan-control:status": () => ({ code: 0, data: {} }),
  "app/check-software-update": () => ({ code: 0, data: false }),
  "app/check-fw-update": () => ({ code: 0, data: false }),
  "app/cancel-software-update": () => ({ code: 0, data: true }),
  "app/set-default-gpu": () => ({ code: 0, data: true }),

  "ak/get-device-info": () => ({ code: 0, data: deviceData() }),
  "ak/update-device-info": (params) => {
    if (params && typeof params === "object") {
      const prevMode = state.mode;
      if (params.mode && typeof params.mode.value === "number") state.mode = params.mode.value | 0;
      if (params.options && typeof params.options === "object") {
        if ("rgbOptical" in params.options) state.rgbOptical = params.options.rgbOptical | 0;
      }
      saveState();
      if (state.mode !== prevMode) {
        log("display mode ->", state.mode, "(1=temp 2=usage 3=alternate)");
        startLoop();
      }
    }
    return { code: 0, data: deviceData() };
  },
  // The renderer compares the resolved value directly (== 1 / == 0), so this
  // channel must return the raw flag, not a {code,data} wrapper.
  "ak/update-change-flag": () => (showingTemp ? 1 : 0),

  "sys/minimize-window": () => ({ code: 0, data: true }),
  "sys/maximize-window": () => ({ code: 0, data: true }),
  "sys/unmaximize-window": () => ({ code: 0, data: true }),
  "sys/close-window": () => ({ code: 0, data: true }),
  "sys/exit": () => ({ code: 0, data: true }),
  "sys/get-resources": () => ({ code: 0, data: [] }),
  "sys/select-image": () => ({ code: 0, data: "" }),
  "sys/check-media-components": () => ({ code: 0, data: true }),
  "sys/restart-system": () => ({ code: 0, data: true }),
  "worker/get-sdk-history": () => ({ code: 0, data: [] }),
  "worker/clear-sdk-history": () => ({ code: 0, data: true }),
};

function handleInvoke(channel, args) {
  const h = handlers[channel];
  if (!h) {
    log("unhandled IPC channel:", channel);
    return { code: 0, data: {} };
  }
  try {
    return h(...(Array.isArray(args) ? args : []));
  } catch (e) {
    log("handler error", channel, "-", e.message);
    return { code: 0, data: {} };
  }
}

// ---- shim (injected before the renderer's module scripts) ----
const SHIM = `(function () {
  var listeners = {};
  var nextId = 1;
  var es = new EventSource("/__events");
  es.onmessage = function (ev) {
    var msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    var map = listeners[msg.channel];
    if (!map) return;
    Object.keys(map).forEach(function (id) {
      try { map[id](null, ...(msg.args || [])); } catch (e) { console.error(e); }
    });
  };
  function invoke(channel) {
    var args = Array.prototype.slice.call(arguments, 1);
    return fetch("/__ipc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: channel, args: args })
    }).then(function (r) { return r.json(); });
  }
  function on(channel, fn) {
    if (!listeners[channel]) listeners[channel] = {};
    var id = nextId++;
    listeners[channel][id] = fn;
  }
  function removeListener(channel, fn) {
    var map = listeners[channel];
    if (!map) return;
    Object.keys(map).forEach(function (id) { if (map[id] === fn) delete map[id]; });
  }
  function removeAllListeners(channel) {
    if (channel) delete listeners[channel];
    else listeners = {};
  }
  var ipcRenderer = {
    invoke: invoke,
    on: on,
    removeListener: removeListener,
    removeAllListeners: removeAllListeners,
    send: function () {},
    sendSync: function () { return null; },
    postMessage: function () {}
  };
  window.ipcRenderer = ipcRenderer;
  window.electron = {
    ipcRenderer: ipcRenderer,
    process: {
      platform: "linux",
      arch: "x64",
      env: {},
      versions: { node: "24", electron: "shim", chrome: "0" },
      argv: [],
      execPath: "/bin/bash",
      cwd: function () { return "/"; },
      type: "browser"
    },
    clipboard: { writeText: function () {}, readText: function () { return ""; } },
    versions: { electron: "shim", chrome: "0", node: "24" },
    isElectron: false
  };
  window.api = {};
})();`;

// ---- SSE event bus ----
const sseClients = new Set();
function broadcast(channel, args) {
  const payload = "data: " + JSON.stringify({ channel, args: args || [] }) + "\n\n";
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {}
  }
}
const keepAlive = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(": ping\n\n");
    } catch {}
  }
}, 20000);

// ---- static server ----
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".map": "application/json",
};

function serveIndex(res) {
  let html;
  try {
    html = fs.readFileSync(path.join(RENDERER_ROOT, "index.html"), "utf8");
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("renderer not found at " + RENDERER_ROOT + " — run: deepcool-get-renderer (see README)");
    return;
  }
  html = html.replace("<head>", '<head>\n    <script src="/__shim.js"></script>');
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  const p = url.pathname;

  if (p === "/__shim.js") {
    res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-store" });
    res.end(SHIM);
    return;
  }
  if (p === "/__events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write("retry: 3000\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (p === "/__ipc" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg = {};
      try {
        msg = JSON.parse(body || "{}");
      } catch {}
      vlog("IPC", msg.channel, JSON.stringify(msg.args ?? []).slice(0, 200));
      const result = handleInvoke(msg.channel, msg.args);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result));
    });
    return;
  }
  if (p === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  // static assets with SPA fallback
  const filePath = path.normalize(path.join(RENDERER_ROOT, p));
  if (filePath.startsWith(RENDERER_ROOT) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const hashed = /-[0-9a-f]{8}\./.test(path.basename(filePath));
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": hashed ? "public, max-age=86400" : "no-store",
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }
  serveIndex(res);
});

// ---- lifecycle ----
function shutdown() {
  stopLoop();
  clearInterval(sensorTimer);
  clearInterval(gpuTimer);
  clearInterval(connTimer);
  clearInterval(keepAlive);
  if (fd !== null) {
    try {
      fs.closeSync(fd);
    } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(PORT, "127.0.0.1", () => {
  log("DeepCool UI clone -> http://127.0.0.1:" + PORT);
  log("renderer:", RENDERER_ROOT);
  log("mode:", state.mode, "(1=temp 2=usage 3=alternate) interval:", state.interval || INTERVAL, "s");
  if (NO_DEVICE) log("hardware disabled (--no-device)");
  else if (!findDeviceNode(DEVICE_PREF || undefined)) log("WARNING: no AK500S device found — UI will run, display writes will retry");
  startLoop();
});

module.exports = { handleInvoke, broadcast, state };
