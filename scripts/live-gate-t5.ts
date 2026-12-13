// Live gate for task T5 / spike S1 candidate (a): direct Chrome spawn in
// src/screenshot.ts against real pages. Run by hand (needs network + Chrome):
//   bun scripts/live-gate-t5.ts
// Prints, per capture: file bytes, wall time, distinct raw byte values, mean
// raw byte value, decoded distinct colours and mean luminance. Gates:
//   G1 bytes>10000 and distinct colours>20
//   G2 wall time <20s per screenshot
//   G3 dark mean luminance < 0.4 * light mean luminance (per named page)
//   G4 animated page captured after waitMs: settled flag + bytes reported
import { inflateSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { loadConfig } from "../src/config";
import { screenshot, type ScreenshotResult } from "../src/screenshot";

const HOME = "https://sv-animations.vercel.app/";

interface PngStats {
  width: number;
  height: number;
  colorType: number;
  distinctColors: number;
  meanLuminance: number; // 0..1
}

function decodePng(buf: Buffer): PngStats {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error("not a PNG");
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0; colorType = data[9] ?? -1; interlace = data[12] ?? 0;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported PNG (bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace})`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] ?? 0 : 0;
      const b = prev ? prev[x] ?? 0 : 0;
      const c = prev && x >= bpp ? prev[x - bpp] ?? 0 : 0;
      let p = 0;
      if (filter === 1) p = a;
      else if (filter === 2) p = b;
      else if (filter === 3) p = (a + b) >> 1;
      else if (filter === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = ((row[x] ?? 0) + p) & 0xff;
    }
  }
  const colors = new Set<number>();
  let lumSum = 0;
  for (let i = 0; i < px.length; i += bpp) {
    const r = px[i] ?? 0, g = px[i + 1] ?? 0, b = px[i + 2] ?? 0;
    colors.add((r << 16) | (g << 8) | b);
    lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const pixels = width * height;
  return { width, height, colorType, distinctColors: colors.size, meanLuminance: pixels ? lumSum / pixels / 255 : 0 };
}

interface Capture {
  label: string;
  url: string;
  theme: string;
  waitMs: number;
  wallMs: number;
  result: ScreenshotResult;
  fileBytes: number;
  rawDistinct: number;
  rawMean: number;
  png?: PngStats;
  pngError?: string;
}

async function capture(label: string, url: string, cfg: ReturnType<typeof loadConfig>, opts: { dark?: boolean; waitMs?: number }): Promise<Capture> {
  const t0 = performance.now();
  const result = await screenshot(url, cfg, { width: 1280, height: 800, waitMs: opts.waitMs ?? 3000, dark: opts.dark ?? false });
  const wallMs = Math.round(performance.now() - t0);
  if (!result.ok) {
    console.log(`${label} FAILED code=${result.code} wallMs=${wallMs} message=${result.message} blockedAttempts=${result.blockedAttempts?.length ?? 0}`);
    return { label, url, theme: result.ok ? "?" : (opts.dark ? "dark" : "light"), waitMs: opts.waitMs ?? 3000, wallMs, result, fileBytes: 0, rawDistinct: 0, rawMean: 0 };
  }
  const buf = await readFile(result.value.pngPath);
  let rawMean = 0;
  for (const byte of buf) rawMean += byte;
  rawMean = buf.length ? rawMean / buf.length : 0;
  let png: PngStats | undefined; let pngError: string | undefined;
  try { png = decodePng(buf); } catch (e) { pngError = e instanceof Error ? e.message : String(e); }
  console.log(`${label} url=${url} theme=${result.value.theme} settled=${result.value.settled} finalUrl=${result.value.finalUrl}`);
  console.log(`  bytes=${result.value.bytes} wallMs=${wallMs} rawDistinctBytes=${new Set(buf).size} rawMeanByte=${rawMean.toFixed(2)} blockedAttempts=${result.value.blockedAttempts.length}`);
  console.log(`  image=${result.value.width}x${result.value.height} viewport=${result.value.viewportWidth}x${result.value.viewportHeight} finalUrl=${result.value.finalUrl}`);
  for (const attempt of result.value.blockedAttempts) console.log(`  blocked: ${attempt.url} (${attempt.resourceType ?? "?"})`);
  if (png) console.log(`  png=${png.width}x${png.height} colorType=${png.colorType} distinctColors=${png.distinctColors} meanLuminance=${png.meanLuminance.toFixed(4)}`);
  else console.log(`  pngDecodeError=${pngError}`);
  return { label, url, theme: result.value.theme, waitMs: opts.waitMs ?? 3000, wallMs, result, fileBytes: result.value.bytes, rawDistinct: new Set(buf).size, rawMean, png, pngError };
}

function gate(label: string, ok: boolean, detail: string) {
  console.log(`GATE ${label}: ${ok ? "PASS" : "FAIL"} (${detail})`);
  return ok;
}

const config = loadConfig();

// Local scheme-responsive fixture page (same idea as test/screenshot.test.ts),
// used as the named supplementary page for G3 when the homepage is dark-themed.
const PAGE = [
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
  "<title>live-gate fixture</title><style>",
  "html{color-scheme:light dark}body{margin:0;font-family:sans-serif;background:#ffffff;color:#111111}",
  ".hero{height:260px;background:linear-gradient(90deg,#e11d48,#f59e0b,#22c55e,#3b82f6)}",
  "@media (prefers-color-scheme: dark){body{background:#000000;color:#f5f5f5}}",
  "</style></head><body><div class=\"hero\"></div><h1>Live gate fixture</h1>",
  "<p>Scheme-responsive local page for the G3 supplement.</p></body></html>",
].join("");
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }) });
const localUrl = `http://127.0.0.1:${server.port}/`;
const localConfig = loadConfig({ overrides: { allowedHosts: [`127.0.0.1:${server.port}`] } });

console.log(`live-gate-t5 home=${HOME} local=${localUrl}`);
const homeLight = await capture("home-light", HOME, config, { dark: false, waitMs: 3000 });
const homeDark = await capture("home-dark", HOME, config, { dark: true, waitMs: 3000 });

const g1 = (c: Capture) => c.result.ok && c.fileBytes > 10000 && (c.png ? c.png.distinctColors > 20 : c.rawDistinct > 20);
gate("G1 home-light (bytes>10000, distinct>20)", g1(homeLight), `bytes=${homeLight.fileBytes} distinctColors=${homeLight.png?.distinctColors ?? homeLight.rawDistinct} page=${HOME}`);
gate("G1 home-dark (bytes>10000, distinct>20)", g1(homeDark), `bytes=${homeDark.fileBytes} distinctColors=${homeDark.png?.distinctColors ?? homeDark.rawDistinct} page=${HOME}`);
gate("G2 home-light wall<20000ms", homeLight.result.ok && homeLight.wallMs < 20000, `wallMs=${homeLight.wallMs} page=${HOME}`);
gate("G2 home-dark wall<20000ms", homeDark.result.ok && homeDark.wallMs < 20000, `wallMs=${homeDark.wallMs} page=${HOME}`);

const lum = (c: Capture) => c.png?.meanLuminance;
const hl = lum(homeLight), hd = lum(homeDark);
if (hl !== undefined && hd !== undefined) {
  const ok = hd < 0.4 * hl;
  gate("G3 home (darkMean<0.4*lightMean)", ok, `lightMean=${hl.toFixed(4)} darkMean=${hd.toFixed(4)} ratio=${hl ? (hd / hl).toFixed(4) : "?" } page=${HOME}`);
  if (!ok) console.log("NOTE homepage G3 failed; homepage may be dark-themed or ignore prefers-color-scheme. Supplementary local page below.");
} else {
  gate("G3 home (darkMean<0.4*lightMean)", false, `png decode unavailable light=${hl} dark=${hd} page=${HOME}`);
}

const localLight = await capture("local-light", localUrl, localConfig, { dark: false, waitMs: 500 });
const localDark = await capture("local-dark", localUrl, localConfig, { dark: true, waitMs: 500 });
const ll = lum(localLight), ld = lum(localDark);
if (ll !== undefined && ld !== undefined) {
  gate("G3 local-fixture (darkMean<0.4*lightMean)", ld < 0.4 * ll, `lightMean=${ll.toFixed(4)} darkMean=${ld.toFixed(4)} ratio=${ll ? (ld / ll).toFixed(4) : "?"} page=${localUrl}`);
} else {
  gate("G3 local-fixture (darkMean<0.4*lightMean)", false, `png decode unavailable light=${ll} dark=${ld} page=${localUrl}`);
}

const g4cap = await capture("home-animated-wait5000", HOME, config, { dark: false, waitMs: 5000 });
if (g4cap.result.ok) {
  gate("G4 home waitMs=5000 settled+nonblank", g4cap.result.value.settled && g4cap.fileBytes > 1024, `settled=${g4cap.result.value.settled} bytes=${g4cap.fileBytes} distinctColors=${g4cap.png?.distinctColors ?? g4cap.rawDistinct} page=${HOME}`);
} else {
  gate("G4 home waitMs=5000 settled+nonblank", false, `capture failed code=${g4cap.result.ok ? "?" : g4cap.result.code} page=${HOME}`);
}

server.stop(true);
const fatal = ![homeLight, homeDark, g4cap].every((c) => c.result.ok);
console.log(`live-gate-t5 done fatalCaptureFailure=${fatal}`);
process.exit(fatal ? 1 : 0);
