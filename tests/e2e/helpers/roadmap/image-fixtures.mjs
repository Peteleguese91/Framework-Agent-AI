import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { runProcess } from "../../fixtures/workspace-sandbox.mjs";

const FONT_PATH = "/usr/share/fonts/adwaita-mono-fonts/AdwaitaMono-Bold.ttf";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeSolidOrPatternPng(width, height, pixelFn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelFn(x, y);
      const px = rowOff + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }

  const idat = zlib.deflateSync(raw, { level: 1 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function runPilScript(script, payload) {
  const res = await runProcess("python3", ["-c", script], {
    stdin: JSON.stringify(payload),
    timeoutMs: 15_000,
  });
  return res;
}

export async function createFormatSampleImages(sb) {
  const pngPath = sb.resolve("sample.png");
  const jpgPath = sb.resolve("sample.jpg");
  const webpPath = sb.resolve("sample.webp");

  const pyScript = `
import json, sys
from PIL import Image, ImageDraw
cfg = json.load(sys.stdin)
img = Image.new("RGB", (320, 160), (245, 248, 252))
draw = ImageDraw.Draw(img)
draw.rectangle([20, 20, 300, 140], outline=(30, 80, 190), width=4)
draw.rectangle([40, 45, 160, 115], fill=(220, 70, 50))
img.save(cfg["png"], format="PNG")
img.save(cfg["jpg"], format="JPEG", quality=90)
img.save(cfg["webp"], format="WEBP", quality=90)
print("ok")
`;
  const res = await runPilScript(pyScript, { png: pngPath, jpg: jpgPath, webp: webpPath });
  if (res.code !== 0) {
    throw new Error(`PIL failed generating format sample images: ${res.stderr || res.stdout}`);
  }
  return {
    png: "sample.png",
    jpg: "sample.jpg",
    webp: "sample.webp",
    width: 320,
    height: 160,
  };
}

export async function createOcrTextPng(sb, relPath, options = {}) {
  const {
    text = "GRAVITYFORGE 4279",
    width = 800,
    height = 200,
    fontSize = 52,
    x = 48,
    y = 68,
  } = options;
  const outPath = sb.resolve(relPath);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });

  const pyScript = `
import json, os, sys
from PIL import Image, ImageDraw, ImageFont
cfg = json.load(sys.stdin)
img = Image.new("RGB", (cfg["width"], cfg["height"]), (255, 255, 255))
draw = ImageDraw.Draw(img)
font = ImageFont.truetype(cfg["font"], cfg["fontSize"]) if os.path.exists(cfg["font"]) else ImageFont.load_default()
draw.text((cfg["x"], cfg["y"]), cfg["text"], fill=(0, 0, 0), font=font)
img.save(cfg["out"], format="PNG")
`;
  const res = await runPilScript(pyScript, {
    out: outPath,
    text,
    width,
    height,
    fontSize,
    x,
    y,
    font: FONT_PATH,
  });
  if (res.code !== 0) {
    throw new Error(`Failed generating OCR PNG '${relPath}': ${res.stderr || res.stdout}`);
  }
  return relPath;
}

export async function createMultiRegionOcrPng(sb, relPath, options = {}) {
  const {
    headerText = "HEADER_ALPHA",
    footerText = "FOOTER_OMEGA",
    width = 900,
    height = 400,
    fontSize = 44,
  } = options;
  const outPath = sb.resolve(relPath);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });

  const pyScript = `
import json, os, sys
from PIL import Image, ImageDraw, ImageFont
cfg = json.load(sys.stdin)
img = Image.new("RGB", (cfg["width"], cfg["height"]), (255, 255, 255))
draw = ImageDraw.Draw(img)
font = ImageFont.truetype(cfg["font"], cfg["fontSize"]) if os.path.exists(cfg["font"]) else ImageFont.load_default()
draw.text((60, 40), cfg["header"], fill=(0, 0, 0), font=font)
draw.text((60, 280), cfg["footer"], fill=(0, 0, 0), font=font)
img.save(cfg["out"], format="PNG")
`;
  const res = await runPilScript(pyScript, {
    out: outPath,
    header: headerText,
    footer: footerText,
    width,
    height,
    fontSize,
    font: FONT_PATH,
  });
  if (res.code !== 0) {
    throw new Error(`Failed generating multi-region OCR PNG '${relPath}': ${res.stderr || res.stdout}`);
  }
  return relPath;
}

export async function createOversizedPng(sb, relPath, { width = 3840, height = 2160 } = {}) {
  const buf = encodeSolidOrPatternPng(width, height, (x, y) => {
    const stripe = ((x >> 6) + (y >> 6)) & 1;
    return stripe ? [24, 96, 180] : [235, 240, 248];
  });
  await sb.writeFile(relPath, buf);
  return relPath;
}

export async function createBlankPng(sb, relPath, { width = 400, height = 200 } = {}) {
  const buf = encodeSolidOrPatternPng(width, height, () => [255, 255, 255]);
  await sb.writeFile(relPath, buf);
  return relPath;
}

export async function createCorruptImageSamples(sb) {
  await sb.writeFile("empty.png", Buffer.alloc(0));
  await sb.writeFile("corrupt.png", Buffer.from("NOT_A_VALID_PNG_STREAM_12345", "utf8"));
  await sb.writeFile("fake.jpg", Buffer.from("Actually plain ASCII pretending to be JPEG", "utf8"));
  await sb.writeFile("notes.txt", "Plain text file, not an image.\n");
  return {
    empty: "empty.png",
    corrupt: "corrupt.png",
    fakeJpg: "fake.jpg",
    unsupported: "notes.txt",
  };
}

export function inspectImageHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return { valid: false, format: "unknown", width: 0, height: 0 };
  }
  // PNG
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.subarray(0, 8).equals(pngSig) && buffer.length >= 24 && buffer.toString("ascii", 12, 16) === "IHDR") {
    return {
      valid: true,
      format: "png",
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  // JPEG
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (offset + 2 > buffer.length) break;
      const segLen = buffer.readUInt16BE(offset);
      if (marker >= 0xc0 && marker <= 0xc3 && offset + 7 < buffer.length) {
        return {
          valid: true,
          format: "jpeg",
          height: buffer.readUInt16BE(offset + 3),
          width: buffer.readUInt16BE(offset + 5),
        };
      }
      offset += segLen;
    }
    return { valid: true, format: "jpeg", width: 0, height: 0 };
  }
  // WebP
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    let width = 0;
    let height = 0;
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buffer.length >= 30) {
      width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
      height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
    } else if (chunk === "VP8 " && buffer.length >= 30) {
      width = buffer.readUInt16LE(26) & 0x3fff;
      height = buffer.readUInt16LE(28) & 0x3fff;
    } else if (chunk === "VP8L" && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    }
    return { valid: true, format: "webp", width, height };
  }
  return { valid: false, format: "unknown", width: 0, height: 0 };
}

export function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") {
    throw new Error(`Expected data URL string, got ${typeof dataUrl}`);
  }
  const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) {
    throw new Error(`Invalid image data URL: ${dataUrl.slice(0, 80)}`);
  }
  const buffer = Buffer.from(m[2], "base64");
  const header = inspectImageHeader(buffer);
  return { mimeType: m[1], buffer, ...header };
}
