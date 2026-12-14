#!/usr/bin/env node
"use strict";
/**
 * asar-extract.js — extract one directory subtree from an Electron .asar
 * archive, with zero dependencies (reads the Chromium pickle header directly).
 *
 * Usage: node asar-extract.js <archive.asar> <internal/path> <dest-dir>
 * Example: node asar-extract.js app.asar out/renderer ./renderer
 */
const fs = require("fs");
const path = require("path");

const [archive, subdir, dest] = process.argv.slice(2);
if (!archive || !subdir || !dest) {
  console.error("usage: asar-extract.js <archive.asar> <internal/path> <dest-dir>");
  process.exit(2);
}

const fd = fs.openSync(archive, "r");
try {
  // asar header layout (Chromium pickles):
  //   u32 @0  = 4 (outer pickle payload size)
  //   u32 @4  = S (inner pickle payload size; file data starts at 8 + S)
  //   u32 @12 = J (JSON header length; JSON starts at 16)
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  if (head.readUInt32LE(0) !== 4) throw new Error("not an asar archive (bad pickle)");
  const size = head.readUInt32LE(4);
  const jsonLen = head.readUInt32LE(12);
  const jb = Buffer.alloc(jsonLen);
  fs.readSync(fd, jb, 0, jsonLen, 16);
  const header = JSON.parse(jb.toString("utf8"));
  const base = 8 + size;

  let node = header;
  for (const part of subdir.split("/").filter(Boolean)) {
    node = node.files && node.files[part];
    if (!node) {
      console.error("path not found in archive: " + subdir);
      process.exit(1);
    }
  }

  let count = 0;
  function extract(rel, cur) {
    const outPath = path.join(dest, rel);
    if (cur.files) {
      fs.mkdirSync(outPath, { recursive: true });
      for (const name of Object.keys(cur.files)) {
        extract(path.join(rel, name), cur.files[name]);
      }
      return;
    }
    if (cur.unpacked) {
      console.error("warning: skipping unpacked file " + rel);
      return;
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const len = Number(cur.size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, base + Number(cur.offset));
    fs.writeFileSync(outPath, buf);
    count++;
  }

  fs.mkdirSync(dest, { recursive: true });
  extract("", node);
  console.log("extracted " + count + " files -> " + dest);
} finally {
  fs.closeSync(fd);
}
