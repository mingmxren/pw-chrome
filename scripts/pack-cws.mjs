#!/usr/bin/env node
/**
 * pack-cws.mjs - Preflight validator & Chrome Web Store ZIP packager for PW Browser Bridge.
 *
 * Strips the local development `"key"` field from manifest.json by default (required for
 * first-time Chrome Web Store upload; pass `--keep-key` once CWS has assigned the store key),
 * runs automated CWS policy/asset checks, and writes dist/pw-browser-bridge-cws-v<version>.zip.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const extDir = path.join(repoRoot, "extension");

export function inspectPngPadding(filePath) {
  const data = fs.readFileSync(filePath);
  if (data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error(`${filePath}: not a valid PNG`);
  }
  let pos = 8;
  let w = 0;
  let h = 0;
  let bitDepth = -1;
  let colorType = -1;
  let interlace = -1;
  let sawIhdr = false;
  const idatParts = [];
  while (pos < data.length) {
    if (pos + 12 > data.length) {
      throw new Error(`${filePath}: truncated PNG chunk`);
    }
    const len = data.readUInt32BE(pos);
    const type = data.subarray(pos + 4, pos + 8).toString("ascii");
    const body = data.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      if (body.length < 13) throw new Error(`${filePath}: invalid PNG IHDR length ${body.length}`);
      sawIhdr = true;
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      bitDepth = body[8];
      colorType = body[9];
      interlace = body[12];
    } else if (type === "IDAT") {
      idatParts.push(body);
    }
  }
  if (!sawIhdr || w <= 0 || h <= 0) {
    throw new Error(`${filePath}: missing or invalid PNG IHDR`);
  }
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(
      `${filePath}: unsupported PNG IHDR (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}; expected 8-bit non-interlaced RGBA)`
    );
  }
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = w * 4;
  const recon = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const rowOff = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? recon[y * stride + x - 4] : 0;
      const b = y > 0 ? recon[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? recon[(y - 1) * stride + x - 4] : 0;
      const v = raw[rowOff + x];
      let out = v;
      if (ft === 1) out = (v + a) & 0xff;
      else if (ft === 2) out = (v + b) & 0xff;
      else if (ft === 3) out = (v + ((a + b) >> 1)) & 0xff;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        out = (v + pr) & 0xff;
      }
      recon[y * stride + x] = out;
    }
  }
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (recon[(y * w + x) * 4 + 3] > 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return {
    width: w,
    height: h,
    artWidth: maxX - minX + 1,
    artHeight: maxY - minY + 1,
    padLeft: minX,
    padRight: w - 1 - maxX,
    padTop: minY,
    padBottom: h - 1 - maxY,
  };
}

function collectFiles(dir, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const full = path.join(dir, entry.name);
    const nextRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...collectFiles(full, nextRel));
    else if (entry.isFile()) out.push({ full, rel: nextRel });
  }
  return out;
}

export function validateExtensionForCws(dir = extDir) {
  const errors = [];
  const manifestPath = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (manifest.manifest_version !== 3) errors.push("manifest_version must be 3");
  if (!manifest.name || /\bchrome\b/i.test(manifest.name)) {
    errors.push(`manifest.name '${manifest.name}' must not embed the Google 'Chrome' trademark`);
  }
  if (!manifest.minimum_chrome_version) errors.push("manifest.minimum_chrome_version is required");
  if (!manifest.homepage_url) errors.push("manifest.homepage_url is required");
  if (manifest.host_permissions && manifest.host_permissions.length > 0) {
    errors.push("host_permissions should remain empty (use minimal permissions)");
  }

  let icon128 = null;
  try {
    icon128 = inspectPngPadding(path.join(dir, manifest.icons?.["128"] || "icons/icon-128.png"));
    if (icon128.width !== 128 || icon128.height !== 128) {
      errors.push(`icon-128.png must be 128x128, got ${icon128.width}x${icon128.height}`);
    }
    const minPad = Math.min(icon128.padLeft, icon128.padRight, icon128.padTop, icon128.padBottom);
    if (minPad < 14) {
      errors.push(
        `icon-128.png transparent padding is ${minPad}px (CWS guideline expects 16px around 96x96 artwork)`
      );
    }
  } catch (err) {
    errors.push(err?.message || String(err));
  }

  const jsFiles = collectFiles(dir).filter((f) => /\.(?:m?js)$/i.test(f.rel));
  if (jsFiles.length === 0) {
    errors.push("extension directory contains no JS files");
  }
  for (const file of jsFiles) {
    const src = fs.readFileSync(file.full, "utf8");
    if (/\.innerHTML\s*=/.test(src)) errors.push(`${file.rel} contains .innerHTML assignment`);
    if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(src)) errors.push(`${file.rel} contains dynamic code eval`);
    if (/https?:\/\/[^\s"'`]+\.js\b/i.test(src)) errors.push(`${file.rel} references remote JS URL`);
  }

  return { ok: errors.length === 0, errors, manifest, icon128 };
}

export function packCws({ keepKey = false, outPath = "" } = {}) {
  const check = validateExtensionForCws(extDir);
  if (!check.ok) {
    throw new Error(`CWS preflight failed:\n  - ${check.errors.join("\n  - ")}`);
  }

  const version = check.manifest.version || "0.1.0";
  const destZip =
    outPath || path.join(repoRoot, "dist", `pw-browser-bridge-cws-v${version}.zip`);
  fs.mkdirSync(path.dirname(destZip), { recursive: true });
  if (fs.existsSync(destZip)) fs.unlinkSync(destZip);

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "pw-cws-pack-"));
  try {
    for (const file of collectFiles(extDir)) {
      const dst = path.join(stage, file.rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (file.rel === "manifest.json" && !keepKey) {
        const m = JSON.parse(fs.readFileSync(file.full, "utf8"));
        delete m.key;
        fs.writeFileSync(dst, JSON.stringify(m, null, 2) + "\n", "utf8");
      } else {
        fs.copyFileSync(file.full, dst);
      }
    }

    const res = spawnSync("zip", ["-rq", destZip, "."], { cwd: stage, encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`zip failed: ${res.stderr || res.stdout}`);
    }
    const stat = fs.statSync(destZip);
    return {
      zipPath: destZip,
      bytes: stat.size,
      version,
      strippedKey: !keepKey,
      icon128: check.icon128,
    };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const keepKey = process.argv.includes("--keep-key");
  const outArg = process.argv.find((a) => a.startsWith("--out="));
  const outPath = outArg ? outArg.slice("--out=".length) : "";
  const result = packCws({ keepKey, outPath });
  console.log(`Built CWS package: ${result.zipPath} (${result.bytes} bytes)`);
  console.log(
    `  version=${result.version} | key=${result.strippedKey ? "stripped (ready for first upload)" : "kept"} | icon-128 art=${result.icon128.artWidth}x${result.icon128.artHeight} (pad=${result.icon128.padLeft}px)`
  );
}
