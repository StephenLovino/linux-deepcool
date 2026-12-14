#!/usr/bin/env node
"use strict";
/**
 * DeepCool AK500S-DIGITAL (USB 3633:0004) sensor display daemon for Linux.
 *
 * Protocol reverse-engineered from the official Windows app (Electron app
 * shipped inside its app.asar; see ../deepcool-re/extracted and README.md).
 * No native dependencies: talks to /dev/hidrawN directly.
 *
 * Usage:
 *   node ak500s.js --dry-run            # print packets, no hardware needed
 *   node ak500s.js --selftest           # verify packet assembly vs known literals
 *   sudo node ak500s.js --mode temp     # or: usage | alt | off
 */
const fs = require("fs");

const VID = "3633";
const PID = "0004";
const REPORT = 0x10; // report ID for the 63-byte vendor blocks (descriptor: 0x85 0x10)

// ---- packets (verified against tests/ak400-003b.test.cjs literals) ----
function pktInit() {
  return Buffer.from([REPORT, 0xaa, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
}
function pktTemp(degC) {
  const v = clamp99(degC);
  return Buffer.from([REPORT, 0x13, 4, 0, Math.floor(v / 10), v % 10, 1]);
}
function pktUsage(pct) {
  const v = clamp99(pct);
  return Buffer.from([REPORT, 0x4c, 4, 0, Math.floor(v / 10), v % 10, 1]);
}
function clamp99(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(99, Math.round(n)));
}

// ---- device discovery via sysfs (no root needed to *find* the node) ----
function findDeviceNode(preferred) {
  if (preferred) return preferred;
  const hidAlias = `v${VID.padStart(8, "0")}p${PID.padStart(8, "0")}`;
  let dirs;
  try {
    dirs = fs.readdirSync("/sys/class/hidraw");
  } catch {
    return null;
  }
  for (const d of dirs) {
    try {
      const uevent = fs.readFileSync(`/sys/class/hidraw/${d}/device/uevent`, "utf8");
      if (uevent.includes(`usb:v${VID}p${PID}`) || uevent.includes(hidAlias)) return `/dev/${d}`;
    } catch {
      /* node vanished mid-scan */
    }
  }
  return null;
}

// ---- sensors ----
const HWMON_NAMES = ["k10temp", "coretemp", "zenpower", "cpu_thermal"];
function readCpuTempC() {
  let dirs;
  try {
    dirs = fs.readdirSync("/sys/class/hwmon");
  } catch {
    return null;
  }
  for (const pass of [0, 1]) {
    for (const d of dirs) {
      let name = "";
      try {
        name = fs.readFileSync(`/sys/class/hwmon/${d}/name`, "utf8").trim();
      } catch {
        continue;
      }
      if (pass === 0 && !HWMON_NAMES.includes(name)) continue;
      let files;
      try {
        files = fs
          .readdirSync(`/sys/class/hwmon/${d}`)
          .filter((f) => /^temp\d+_input$/.test(f))
          .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          const millideg = Number(fs.readFileSync(`/sys/class/hwmon/${d}/${f}`, "utf8"));
          if (Number.isFinite(millideg) && millideg > -100000) return Math.round(millideg / 1000);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return null;
}

let prevStat = null;
function readCpuUsagePct() {
  let line;
  try {
    line = fs.readFileSync("/proc/stat", "utf8").split("\n")[0];
  } catch {
    return null;
  }
  const f = line.split(/\s+/).slice(1).map(Number);
  const idle = (f[3] || 0) + (f[4] || 0);
  const total = f.reduce((a, b) => a + b, 0);
  let pct = null;
  if (prevStat && total > prevStat.total) {
    const dt = total - prevStat.total;
    const di = idle - prevStat.idle;
    pct = Math.round((100 * (dt - di)) / dt);
  }
  prevStat = { total, idle };
  return pct;
}

// ---- writing ----
function openDevice(path) {
  return fs.openSync(path, "r+"); // r+ so we can also read IN reports later
}
function writePacket(fd, buf, padded) {
  if (padded) {
    const full = Buffer.alloc(64);
    buf.copy(full);
    fs.writeSync(fd, full);
  } else {
    fs.writeSync(fd, buf);
  }
}

function hex(buf) {
  return [...buf].map((b) => "0x" + b.toString(16).padStart(2, "0")).join(", ");
}

// ---- selftest: assembly must match literals observed in the Windows app's tests ----
function selftest() {
  const cases = [
    [pktInit(), [0x10, 0xaa, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
    [pktTemp(95), [0x10, 0x13, 4, 0, 9, 5, 1]],
    [pktUsage(37), [0x10, 0x4c, 4, 0, 3, 7, 1]],
    [pktTemp(7), [0x10, 0x13, 4, 0, 0, 7, 1]],
    [pktUsage(100), [0x10, 0x4c, 4, 0, 9, 9, 1]], // clamped like the 2-digit UI
  ];
  let ok = true;
  for (const [got, want] of cases) {
    const same = Buffer.compare(got, Buffer.from(want)) === 0;
    console.log(`${same ? "PASS" : "FAIL"}  [${hex(got)}]`);
    if (!same) ok = false;
  }
  process.exit(ok ? 0 : 1);
}

// ---- main ----
function main() {
  const args = process.argv.slice(2);
  const opt = {
    mode: "temp",
    interval: 3000,
    device: null,
    padded: false,
    dryRun: false,
    once: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--mode") opt.mode = args[++i];
    else if (a === "--interval") opt.interval = Number(args[++i]);
    else if (a === "--device") opt.device = args[++i];
    else if (a === "--padded") opt.padded = true;
    else if (a === "--dry-run") opt.dryRun = true;
    else if (a === "--once") opt.once = true;
    else if (a === "--selftest") selftest();
    else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  if (!["temp", "usage", "alt", "off", "init"].includes(opt.mode)) {
    console.error("mode must be one of: temp | usage | alt | off | init");
    process.exit(2);
  }

  const temp = readCpuTempC();
  const usage = readCpuUsagePct(); // primes prevStat; second call gives a value

  if (opt.dryRun) {
    console.log(`cpu temp: ${temp === null ? "n/a" : temp + " C"}`);
    console.log(`cpu usage: ${usage === null ? "n/a (needs two samples)" : usage + " %"}`);
    console.log(`init   : [${hex(pktInit())}]`);
    if (temp !== null) console.log(`temp   : [${hex(pktTemp(temp))}]`);
    if (usage !== null) console.log(`usage  : [${hex(pktUsage(usage))}]`);
    const dev = findDeviceNode(opt.device);
    console.log(`device : ${dev || "NOT FOUND (3633:0004)"}`);
    return;
  }
  if (opt.selftestFlag) selftest();

  let fd = null;
  let devPath = null;
  function connect() {
    devPath = findDeviceNode(opt.device);
    if (!devPath) return false;
    try {
      fd = openDevice(devPath);
      return true;
    } catch (e) {
      console.error(`Cannot open ${devPath}: ${e.message} (need root or udev rule - see README)`);
      return false;
    }
  }
  if (!connect()) {
    console.error("DeepCool AK500S-DIGITAL not found on USB (3633:0004).");
    process.exit(1);
  }
  console.log(`Connected: ${devPath}`);
  writePacket(fd, pktInit(), opt.padded);
  console.log(`Sent init: [${hex(pktInit())}]`);

  let altToggle = false;
  let stopped = false;
  const stop = () => {
    stopped = true;
    try {
      fd && fs.closeSync(fd);
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  function tick() {
    if (stopped) return;
    let packet;
    let label;
    if (opt.mode === "init") {
      packet = pktInit();
      label = "init";
    } else if (opt.mode === "temp") {
      const t = readCpuTempC();
      if (t === null) return setTimeout(tick, opt.interval);
      packet = pktTemp(t);
      label = `temp ${t}C`;
    } else if (opt.mode === "usage") {
      const u = readCpuUsagePct();
      if (u === null) return setTimeout(tick, opt.interval);
      packet = pktUsage(u);
      label = `usage ${u}%`;
    } else if (opt.mode === "alt") {
      altToggle = !altToggle;
      if (altToggle) {
        const t = readCpuTempC();
        if (t === null) return setTimeout(tick, opt.interval);
        packet = pktTemp(t);
        label = `temp ${t}C`;
      } else {
        const u = readCpuUsagePct();
        if (u === null) return setTimeout(tick, opt.interval);
        packet = pktUsage(u);
        label = `usage ${u}%`;
      }
    } else {
      // "off": unverified guess (the app's hideHidSensorDisplay packet is unknown).
      packet = Buffer.from([REPORT, 0x13, 0, 0, 0, 0, 0]);
      label = "off (UNVERIFIED guess)";
    }
    try {
      writePacket(fd, packet, opt.padded);
      console.log(`[${new Date().toISOString()}] ${label} -> [${hex(packet)}]`);
    } catch (e) {
      console.error(`Write failed (${e.message}); retrying discovery in 5s`);
      try {
        fd && fs.closeSync(fd);
      } catch {}
      fd = null;
      setTimeout(() => {
        if (connect()) tick();
        else setTimeout(tick, 5000);
      }, 5000);
      return;
    }
    if (opt.once) return stop();
    setTimeout(tick, opt.interval);
  }
  tick();
}

if (require.main === module) main();

module.exports = {
  pktInit,
  pktTemp,
  pktUsage,
  findDeviceNode,
  readCpuTempC,
  readCpuUsagePct,
  openDevice,
  writePacket,
  hex,
};
