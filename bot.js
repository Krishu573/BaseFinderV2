require('dotenv').config();

const zlib = require('zlib');
const express = require('express');
const mineflayer = require('mineflayer');
const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  EmbedBuilder,
  AttachmentBuilder,
} = require('discord.js');

// ---------- Config ----------
const PORT = Number(process.env.PORT) || 3000;
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const ALLOWED_CHANNEL_ID = (process.env.ALLOWED_CHANNEL_ID || '').trim();
const ALLOWED_USER_ID = (process.env.ALLOWED_USER_ID || '').trim();

const DEFAULT_HOST = process.env.MC_HOST;
const DEFAULT_PORT = Number(process.env.MC_PORT) || 25565;
const DEFAULT_USERNAME = process.env.MC_USERNAME;
const DEFAULT_VERSION =
  process.env.MC_VERSION && process.env.MC_VERSION.toLowerCase() !== 'auto'
    ? process.env.MC_VERSION
    : undefined;
const DEFAULT_AUTH = (process.env.MC_AUTH || 'offline').toLowerCase();

const SHOT_WIDTH = Math.min(Math.max(Number(process.env.SHOT_WIDTH) || 640, 240), 960);
const SHOT_HEIGHT = Math.min(Math.max(Number(process.env.SHOT_HEIGHT) || 360, 135), 540);
const MAX_RENDER_DIST = Math.min(Math.max(Number(process.env.MAX_RENDER_DIST) || 56, 24), 80);
const CHUNK_WAIT_MS = Math.min(Math.max(Number(process.env.CHUNK_WAIT_MS) || 1200, 100), 5000);
const RENDER_FOV = Math.min(Math.max(Number(process.env.RENDER_FOV) || 75, 50), 100);

if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

// ---------- Runtime State ----------
let activeBot = null;
let isConnecting = false;
let isRendering = false;
let lastCommandChannel = null;

// ---------- Keep-Alive HTTP Server ----------
const app = express();
app.get('/', (req, res) => {
  res.status(200).json({ ok: true, botConnected: Boolean(activeBot && activeBot.entity) });
});
app.get('/ping', (req, res) => res.status(200).send('pong'));
app.listen(PORT, '0.0.0.0', () => console.log(`Keep-alive server listening on 0.0.0.0:${PORT}`));

// ---------- General Helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : v | 0);

function formatDimension(dim) {
  if (!dim) return 'Unknown';
  const clean = String(dim).replace(/^minecraft:/, '');
  const labels = { overworld: 'Overworld', the_nether: 'The Nether', the_end: 'The End' };
  return labels[clean] || clean;
}

function cardinalFromYaw(yaw) {
  const deg = (((-yaw * 180) / Math.PI) % 360 + 360) % 360;
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return { dir: dirs[Math.round(deg / 45) % 8], deg: Math.round(deg) };
}

function dirToYaw(token) {
  const t = String(token || '').toLowerCase();
  const named = { n: 0, north: 0, ne: -Math.PI / 4, e: -Math.PI / 2, east: -Math.PI / 2, se: (-3 * Math.PI) / 4, s: Math.PI, south: Math.PI, sw: (3 * Math.PI) / 4, w: Math.PI / 2, west: Math.PI / 2, nw: Math.PI / 4 };
  if (t in named) return named[t];
  const deg = Number(t);
  if (Number.isFinite(deg)) return (-deg * Math.PI) / 180;
  return null;
}

function getSkyColors(dim, timeOfDay) {
  const clean = String(dim || '').replace(/^minecraft:/, '');
  if (clean === 'the_nether') return { top: [52, 14, 14], horizon: [108, 30, 24], ambient: 0.92 };
  if (clean === 'the_end') return { top: [12, 10, 22], horizon: [38, 28, 58], ambient: 0.85 };
  // Keep night readable (bright moonlit tint instead of pitch black)
  const t = typeof timeOfDay === 'number' ? ((timeOfDay % 24000) + 24000) % 24000 : 6000;
  if (t >= 11500 && t <= 13500) return { top: [72, 86, 152], horizon: [232, 148, 102], ambient: 0.88 }; // sunset
  if (t >= 22500 || t <= 1000) return { top: [78, 102, 168], horizon: [230, 174, 128], ambient: 0.9 }; // sunrise
  if (t > 13500 && t < 22500) return { top: [20, 30, 62], horizon: [46, 62, 104], ambient: 0.72 }; // night
  return { top: [88, 146, 232], horizon: [194, 222, 248], ambient: 1.0 }; // day
}

function getNearbyEntities(bot, origin, maxDist = 96) {
  const players = [];
  const mobs = [];
  if (!bot?.entities || !origin) return { players, mobs };
  for (const e of Object.values(bot.entities)) {
    if (!e || !e.position || e.id === bot.entity?.id) continue;
    const dx = e.position.x - origin.x;
    const dy = e.position.y - origin.y;
    const dz = e.position.z - origin.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist > maxDist) continue;
    if (e.type === 'player' && e.username !== bot.username) {
      const yawTo = Math.atan2(-dx, -dz);
      players.push({ name: e.username || 'player', dist, dir: cardinalFromYaw(yawTo).dir, pos: e.position });
    } else if (e.type === 'hostile' || e.type === 'mob') {
      mobs.push({ name: e.name || e.type, dist, hostile: e.type === 'hostile', pos: e.position });
    }
  }
  players.sort((a, b) => a.dist - b.dist);
  mobs.sort((a, b) => a.dist - b.dist);
  return { players, mobs };
}

function cleanupBot(targetBot) {
  if (!targetBot || activeBot === targetBot) {
    activeBot = null;
    isConnecting = false;
  }
}

// ---------- Minimal Pure-JS PNG Encoder (Node zlib) ----------
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function encodePngRgb(width, height, rawScanlines) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(rawScanlines, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

// ---------- Tiny 3x5 Bitmap Font for Crisp HUD Labels ----------
const FONT_3X5 = {
  '0': '111101101101111', '1': '010110010010111', '2': '111001111100111',
  '3': '111001111001111', '4': '101101111001001', '5': '111100111001111',
  '6': '111100111101111', '7': '111001001010010', '8': '111101111101111',
  '9': '111101111001111', 'N': '101111111101101', 'S': '111100111001111',
  'E': '111100110100111', 'W': '101101111111101', 'X': '101101010101101',
  'Y': '101101010010010', 'Z': '111001010100111', '-': '000000111000000',
  ':': '000010000010000', '.': '000000000000010', ' ': '000000000000000',
};

function putPixel(buf, W, H, stride, x, y, r, g, b, a = 1) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const off = y * stride + 1 + x * 3;
  if (a >= 1) {
    buf[off] = r;
    buf[off + 1] = g;
    buf[off + 2] = b;
  } else {
    const inv = 1 - a;
    buf[off] = clampByte(buf[off] * inv + r * a);
    buf[off + 1] = clampByte(buf[off + 1] * inv + g * a);
    buf[off + 2] = clampByte(buf[off + 2] * inv + b * a);
  }
}

function drawRect(buf, W, H, stride, x, y, w, h, r, g, b, a = 1) {
  const x0 = Math.max(0, x | 0);
  const y0 = Math.max(0, y | 0);
  const x1 = Math.min(W, (x + w) | 0);
  const y1 = Math.min(H, (y + h) | 0);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      putPixel(buf, W, H, stride, px, py, r, g, b, a);
    }
  }
}

function drawLine(buf, W, H, stride, x0, y0, x1, y1, r, g, b) {
  x0 = Math.round(x0); y0 = Math.round(y0);
  x1 = Math.round(x1); y1 = Math.round(y1);
  const dx = Math.abs(x1 - x0);
  const dy = Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx - dy;
  for (let i = 0; i < 64; i++) {
    putPixel(buf, W, H, stride, x0, y0, r, g, b, 1);
    if (x0 === x1 && y0 === y1) break;
    const e2 = err * 2;
    if (e2 > -dy) { err -= dy; x0 += sx; }
    if (e2 < dx) { err += dx; y0 += sy; }
  }
}

function drawText(buf, W, H, stride, text, x, y, scale, r, g, b) {
  const str = String(text).toUpperCase();
  let cx = x | 0;
  for (let i = 0; i < str.length; i++) {
    const gBits = FONT_3X5[str[i]];
    if (gBits) {
      for (let gy = 0; gy < 5; gy++) {
        for (let gx = 0; gx < 3; gx++) {
          if (gBits[gy * 3 + gx] === '1') {
            drawRect(buf, W, H, stride, cx + gx * scale, y + gy * scale, scale, scale, r, g, b, 1);
          }
        }
      }
    }
    cx += 4 * scale;
  }
}

// ---------- Cached Procedural 16x16 Minecraft-Style Textures ----------
function hash2(x, y, seed) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

const TEX_CACHE = new Map();

function buildTex(key, fn) {
  if (TEX_CACHE.has(key)) return TEX_CACHE.get(key);
  const arr = new Uint8Array(16 * 16 * 3);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const c = fn(x, y);
      const off = (y * 16 + x) * 3;
      arr[off] = clampByte(c[0]);
      arr[off + 1] = clampByte(c[1]);
      arr[off + 2] = clampByte(c[2]);
    }
  }
  TEX_CACHE.set(key, arr);
  return arr;
}

function noiseTex(key, rgb, spread, seed) {
  return buildTex(key, (x, y) => {
    const d = (hash2(x, y, seed) - 0.5) * 2 * spread;
    return [rgb[0] + d, rgb[1] + d, rgb[2] + d];
  });
}

function plankTex(key, rgb, seed) {
  return buildTex(key, (x, y) => {
    const seam = (y % 4 === 0) || (x === ((Math.floor(y / 4) * 5 + 3) % 16));
    const grain = (hash2(Math.floor(x / 2), y, seed) - 0.5) * 18;
    const mult = seam ? 0.72 : 1.0;
    return [(rgb[0] + grain) * mult, (rgb[1] + grain) * mult, (rgb[2] + grain) * mult];
  });
}

function brickTex(key, brickRgb, mortarRgb, seed) {
  return buildTex(key, (x, y) => {
    const row = Math.floor(y / 4);
    const ox = (row & 1) ? 4 : 0;
    const isMortar = (y % 4 === 0) || ((x + ox) % 8 === 0);
    if (isMortar) {
      const m = (hash2(x, y, seed + 9) - 0.5) * 12;
      return [mortarRgb[0] + m, mortarRgb[1] + m, mortarRgb[2] + m];
    }
    const d = (hash2(x, y, seed) - 0.5) * 20;
    return [brickRgb[0] + d, brickRgb[1] + d, brickRgb[2] + d];
  });
}

function oreTex(key, stoneRgb, oreRgb, seed) {
  return buildTex(key, (x, y) => {
    const patch = hash2(x, y, seed + 3);
    const isOre = (x >= 2 && x <= 13 && y >= 2 && y <= 13) && patch > 0.76;
    if (isOre) {
      const s = (hash2(x, y, seed + 7) - 0.5) * 30;
      return [oreRgb[0] + s, oreRgb[1] + s, oreRgb[2] + s];
    }
    const d = (hash2(x, y, seed) - 0.5) * 22;
    return [stoneRgb[0] + d, stoneRgb[1] + d, stoneRgb[2] + d];
  });
}

function logSideTex(key, barkRgb, seed) {
  return buildTex(key, (x, y) => {
    const groove = ((x & 3) === 0 ? -16 : 0) + (hash2(x, Math.floor(y / 2), seed) - 0.5) * 22;
    return [barkRgb[0] + groove, barkRgb[1] + groove, barkRgb[2] + groove];
  });
}

function logTopTex(key, barkRgb, ringRgb, seed) {
  return buildTex(key, (x, y) => {
    const edge = x === 0 || x === 15 || y === 0 || y === 15;
    if (edge) return barkRgb;
    const dist = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5));
    const ring = ((Math.round(dist) & 1) ? -12 : 8) + (hash2(x, y, seed) - 0.5) * 14;
    return [ringRgb[0] + ring, ringRgb[1] + ring, ringRgb[2] + ring];
  });
}

function grassSideTex() {
  return buildTex('grass_side', (x, y) => {
    const fringe = 2 + Math.floor(hash2(x, 0, 11) * 3);
    if (y <= fringe) {
      const g = (hash2(x, y, 12) - 0.5) * 24;
      return [94 + g, 166 + g, 60 + g * 0.6];
    }
    const d = (hash2(x, y, 13) - 0.5) * 24;
    return [132 + d, 94 + d * 0.8, 62 + d * 0.6];
  });
}

function leafTex(key, rgb, seed) {
  return buildTex(key, (x, y) => {
    const r = hash2(x, y, seed);
    if (r < 0.24) return [rgb[0] * 0.55, rgb[1] * 0.55, rgb[2] * 0.55];
    const d = (r - 0.5) * 34;
    return [rgb[0] + d, rgb[1] + d, rgb[2] + d];
  });
}

function chestSideTex(key, woodRgb, trimRgb) {
  return buildTex(key, (x, y) => {
    if (x === 0 || x === 15 || y === 0 || y === 15 || y === 5) return trimRgb;
    if (x >= 7 && x <= 8 && y >= 4 && y <= 6) return [214, 214, 222]; // latch
    const d = (hash2(x, y, 71) - 0.5) * 18;
    return [woodRgb[0] + d, woodRgb[1] + d, woodRgb[2] + d];
  });
}

// ---------- Block Classifier ----------
const SKIP_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'structure_void', 'light', 'barrier',
  'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy',
  'cornflower', 'lily_of_the_valley', 'red_tulip', 'orange_tulip', 'white_tulip',
  'pink_tulip', 'wither_rose', 'rail', 'powered_rail', 'detector_rail',
  'activator_rail', 'redstone_wire', 'tripwire', 'tripwire_hook', 'string',
  'lever', 'oak_button', 'stone_button', 'spruce_button', 'birch_button',
]);

function classifyBlock(name) {
  if (!name || SKIP_BLOCKS.has(name)) return null;

  // Transparent blocks
  if (name === 'water' || name === 'bubble_column') {
    const t = buildTex('water', (x, y) => {
      const wave = Math.sin((x + y) * 0.65) * 14 + (hash2(x, y, 21) - 0.5) * 12;
      return [48 + wave * 0.5, 118 + wave, 224 + wave];
    });
    return { top: t, side: t, map: [48, 118, 224], alpha: 0.56, emit: false };
  }
  if (name === 'nether_portal') {
    const t = buildTex('portal', (x, y) => {
      const s = Math.sin(x * 0.8 + y * 0.5) * 28;
      return [165 + s, 50 + s * 0.4, 232];
    });
    return { top: t, side: t, map: [165, 50, 232], alpha: 0.68, emit: true };
  }
  if (name === 'tinted_glass' || name.includes('glass')) {
    const isTinted = name === 'tinted_glass';
    const base = isTinted ? [62, 54, 72] : [192, 228, 242];
    const t = buildTex(`glass_${isTinted ? 't' : 'c'}`, (x, y) => {
      const border = x === 0 || x === 15 || y === 0 || y === 15;
      const glint = (x + y === 5 || x + y === 6) && x >= 2 && x <= 5;
      if (border) return [base[0] * 0.82, base[1] * 0.82, base[2] * 0.86];
      if (glint) return [242, 250, 255];
      return base;
    });
    return { top: t, side: t, map: base, alpha: isTinted ? 0.55 : 0.3, emit: false };
  }
  if (name.includes('ice')) {
    const t = noiseTex('ice', [148, 198, 242], 18, 25);
    return { top: t, side: t, map: [148, 198, 242], alpha: 0.62, emit: false };
  }

  // Emissive blocks
  if (name === 'lava') {
    const t = buildTex('lava', (x, y) => {
      const r = hash2(x, y, 31);
      return r > 0.72 ? [255, 212, 68] : [228 + (r - 0.5) * 40, 92 + r * 44, 18];
    });
    return { top: t, side: t, map: [242, 102, 20], alpha: 1, emit: true };
  }
  if (name === 'fire' || name === 'soul_fire') {
    const t = noiseTex('fire', [255, 168, 42], 32, 33);
    return { top: t, side: t, map: [255, 158, 42], alpha: 0.78, emit: true };
  }
  if (name.includes('torch') || name.includes('lantern')) {
    const t = noiseTex('torch', [255, 224, 120], 26, 35);
    return { top: t, side: t, map: [255, 220, 110], alpha: 0.45, emit: true };
  }
  if (name === 'glowstone' || name === 'shroomlight' || name === 'sea_lantern') {
    const t = noiseTex(name, name === 'sea_lantern' ? [184, 226, 220] : [238, 198, 104], 38, 37);
    return { top: t, side: t, map: [238, 198, 104], alpha: 1, emit: true };
  }
  if (name === 'magma_block') {
    const t = buildTex('magma', (x, y) => {
      const v = hash2(x, y, 39);
      return v > 0.65 ? [246, 134, 28] : [78, 36, 28];
    });
    return { top: t, side: t, map: [175, 72, 34], alpha: 1, emit: true };
  }

  // Base indicators
  if (name === 'ender_chest') {
    const s = chestSideTex('echest_s', [30, 62, 68], [16, 30, 34]);
    const t = noiseTex('echest_t', [26, 56, 62], 14, 72);
    return { top: t, side: s, map: [28, 110, 116], alpha: 1, emit: false };
  }
  if (name.includes('chest')) {
    const s = chestSideTex('chest_s', [184, 124, 48], [66, 46, 20]);
    const t = noiseTex('chest_t', [176, 118, 44], 16, 73);
    return { top: t, side: s, map: [222, 162, 54], alpha: 1, emit: false };
  }
  if (name === 'barrel') {
    const s = plankTex('barrel', [132, 92, 52], 74);
    return { top: s, side: s, map: [164, 118, 60], alpha: 1, emit: false };
  }
  if (name.includes('bed')) {
    const top = buildTex('bed_top', (x, y) => (y < 4 ? [232, 232, 232] : [198, 48, 48]));
    const side = buildTex('bed_side', (x, y) => (y < 9 ? [198, 48, 48] : [148, 112, 68]));
    return { top, side, map: [224, 52, 52], alpha: 1, emit: false };
  }
  if (name.includes('shulker_box')) {
    const t = noiseTex('shulker', [168, 96, 192], 18, 75);
    return { top: t, side: t, map: [192, 108, 224], alpha: 1, emit: false };
  }
  if (name === 'crafting_table') {
    const top = buildTex('craft_t', (x, y) => {
      if (x === 0 || x === 15 || y === 0 || y === 15) return [124, 82, 42];
      if (x % 5 === 0 || y % 5 === 0) return [92, 60, 32];
      return [178, 124, 68];
    });
    const side = plankTex('craft_s', [162, 110, 58], 76);
    return { top, side, map: [178, 124, 68], alpha: 1, emit: false };
  }
  if (name === 'furnace' || name === 'smoker' || name === 'blast_furnace') {
    const side = buildTex('furnace_s', (x, y) => {
      if (x >= 4 && x <= 11 && y >= 7 && y <= 13) return [32, 32, 36];
      const d = (hash2(x, y, 77) - 0.5) * 20;
      return [118 + d, 118 + d, 124 + d];
    });
    const top = noiseTex('furnace_t', [118, 118, 124], 20, 78);
    return { top, side, map: [118, 118, 124], alpha: 1, emit: false };
  }
  if (name === 'tnt') {
    const s = buildTex('tnt_s', (x, y) => (y >= 5 && y <= 10 ? [228, 228, 228] : [208, 52, 42]));
    const t = noiseTex('tnt_t', [208, 52, 42], 16, 79);
    return { top: t, side: s, map: [218, 54, 44], alpha: 1, emit: false };
  }

  // Terrain & foliage
  if (name === 'grass_block') {
    const top = noiseTex('grass_top', [94, 166, 62], 22, 14);
    const side = grassSideTex();
    const bottom = noiseTex('dirt', [132, 94, 62], 20, 15);
    return { top, bottom, side, map: [94, 166, 62], alpha: 1, emit: false };
  }
  if (name.includes('leaves') || name === 'azalea' || name === 'moss_block') {
    const t = leafTex(name.includes('cherry') ? 'lf_c' : name.includes('spruce') ? 'lf_s' : 'lf_o',
      name.includes('cherry') ? [228, 174, 188] : name.includes('spruce') ? [48, 92, 54] : [58, 126, 44], 41);
    return { top: t, side: t, map: [58, 126, 44], alpha: 1, emit: false };
  }
  if (name.includes('dirt') || name === 'farmland' || name === 'mud' || name === 'podzol') {
    const t = noiseTex('dirt', [132, 94, 62], 22, 15);
    return { top: t, side: t, map: [132, 94, 62], alpha: 1, emit: false };
  }
  if (name.includes('sandstone')) {
    const t = noiseTex('sandstone', [214, 194, 140], 14, 43);
    return { top: t, side: t, map: [214, 194, 140], alpha: 1, emit: false };
  }
  if (name.includes('sand')) {
    const t = noiseTex('sand', [220, 206, 154], 16, 44);
    return { top: t, side: t, map: [220, 206, 154], alpha: 1, emit: false };
  }
  if (name === 'gravel') {
    const t = noiseTex('gravel', [132, 128, 124], 26, 45);
    return { top: t, side: t, map: [132, 128, 124], alpha: 1, emit: false };
  }
  if (name.includes('snow') || name.includes('quartz') || name === 'calcite' || name === 'diorite') {
    const t = noiseTex(name.includes('snow') ? 'snow' : 'quartz', [230, 234, 240], 10, 46);
    return { top: t, side: t, map: [230, 234, 240], alpha: 1, emit: false };
  }

  // Ores & valuables
  if (name.includes('diamond_ore')) {
    const t = oreTex('ore_dia', [130, 130, 136], [76, 224, 220], 51);
    return { top: t, side: t, map: [76, 224, 220], alpha: 1, emit: false };
  }
  if (name.includes('diamond')) {
    const t = noiseTex('blk_dia', [86, 222, 218], 18, 52);
    return { top: t, side: t, map: [86, 222, 218], alpha: 1, emit: false };
  }
  if (name.includes('emerald')) {
    const t = name.includes('ore') ? oreTex('ore_em', [130, 130, 136], [42, 204, 96], 53) : noiseTex('blk_em', [42, 204, 96], 18, 54);
    return { top: t, side: t, map: [42, 204, 96], alpha: 1, emit: false };
  }
  if (name.includes('gold')) {
    const t = name.includes('ore') ? oreTex('ore_au', [130, 130, 136], [240, 204, 58], 55) : noiseTex('blk_au', [240, 204, 58], 16, 56);
    return { top: t, side: t, map: [240, 204, 58], alpha: 1, emit: false };
  }
  if (name.includes('iron') || name === 'anvil') {
    const t = name.includes('ore') ? oreTex('ore_fe', [130, 130, 136], [216, 178, 148], 57) : noiseTex('blk_fe', [198, 200, 206], 14, 58);
    return { top: t, side: t, map: [198, 200, 206], alpha: 1, emit: false };
  }
  if (name.includes('coal_ore')) {
    const t = oreTex('ore_c', [130, 130, 136], [42, 42, 46], 59);
    return { top: t, side: t, map: [90, 90, 94], alpha: 1, emit: false };
  }
  if (name.includes('obsidian')) {
    const t = oreTex('obsidian', [28, 18, 42], [68, 42, 108], 60);
    return { top: t, side: t, map: [44, 26, 72], alpha: 1, emit: false };
  }
  if (name.includes('redstone')) {
    const t = name.includes('ore') ? oreTex('ore_rs', [130, 130, 136], [210, 38, 30], 61) : noiseTex('blk_rs', [188, 38, 32], 18, 62);
    return { top: t, side: t, map: [188, 38, 32], alpha: 1, emit: false };
  }

  // Wood logs & planks
  if (name.includes('log') || name.includes('stem')) {
    const bark = name.includes('birch') ? [216, 212, 204] : name.includes('spruce') ? [68, 48, 30] : name.includes('dark_oak') ? [56, 38, 22] : [108, 84, 52];
    const ring = name.includes('birch') ? [196, 178, 130] : [156, 122, 74];
    const side = logSideTex(`ls_${name.split('_')[0]}`, bark, 63);
    const top = logTopTex(`lt_${name.split('_')[0]}`, bark, ring, 64);
    return { top, side, map: bark, alpha: 1, emit: false };
  }
  if (name.includes('planks') || name.includes('oak') || name.includes('spruce') || name.includes('birch') || name.includes('jungle') || name.includes('acacia') || name.includes('cherry') || name.includes('bamboo') || name.includes('wood') || name.includes('fence') || name.includes('door')) {
    const rgb = name.includes('spruce') ? [108, 76, 46]
      : name.includes('birch') ? [198, 180, 132]
      : name.includes('dark_oak') ? [68, 44, 24]
      : name.includes('jungle') ? [162, 114, 78]
      : name.includes('acacia') ? [174, 96, 52]
      : name.includes('cherry') ? [224, 172, 180]
      : name.includes('crimson') ? [118, 46, 74]
      : name.includes('warped') ? [42, 118, 114]
      : [164, 128, 76];
    const t = plankTex(`plk_${rgb[0]}_${rgb[1]}`, rgb, 65 + rgb[0]);
    return { top: t, side: t, map: rgb, alpha: 1, emit: false };
  }

  // Stone & bricks
  if (name.includes('cobblestone')) {
    const t = brickTex('cobble', [122, 122, 126], [78, 78, 84], 81);
    return { top: t, side: t, map: [118, 118, 122], alpha: 1, emit: false };
  }
  if (name.includes('bricks') || name === 'brick_block') {
    const brRgb = name.includes('nether') ? [76, 36, 42] : name.includes('deepslate') ? [82, 82, 92] : name.includes('stone') ? [132, 132, 136] : [162, 86, 68];
    const mRgb = name.includes('stone') || name.includes('deepslate') ? [88, 88, 94] : [188, 182, 172];
    const t = brickTex(`brk_${brRgb[0]}_${brRgb[1]}`, brRgb, mRgb, 82 + brRgb[0]);
    return { top: t, side: t, map: brRgb, alpha: 1, emit: false };
  }
  if (name.includes('deepslate')) {
    const t = noiseTex('deepslate', [78, 78, 88], 20, 83);
    return { top: t, side: t, map: [78, 78, 88], alpha: 1, emit: false };
  }
  if (name.includes('blackstone') || name.includes('basalt')) {
    const t = noiseTex('blackstone', [52, 48, 56], 18, 84);
    return { top: t, side: t, map: [52, 48, 56], alpha: 1, emit: false };
  }
  if (name.includes('netherrack')) {
    const t = noiseTex('netherrack', [112, 44, 44], 24, 85);
    return { top: t, side: t, map: [112, 44, 44], alpha: 1, emit: false };
  }
  if (name.includes('end_stone')) {
    const t = noiseTex('end_stone', [218, 214, 160], 20, 86);
    return { top: t, side: t, map: [218, 214, 160], alpha: 1, emit: false };
  }
  if (name.includes('stone') || name.includes('andesite') || name.includes('granite') || name === 'bedrock') {
    const rgb = name === 'bedrock' ? [68, 68, 72] : name.includes('granite') ? [154, 108, 92] : [136, 136, 142];
    const t = noiseTex(`st_${rgb[0]}`, rgb, name === 'bedrock' ? 36 : 18, 87 + rgb[0]);
    return { top: t, side: t, map: rgb, alpha: 1, emit: false };
  }

  // Deterministic textured fallback for any other block
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  const rgb = [
    86 + ((h & 0x7f) % 130),
    86 + (((h >>> 7) & 0x7f) % 130),
    86 + (((h >>> 14) & 0x7f) % 130),
  ];
  const t = noiseTex(`fb_${rgb[0]}_${rgb[1]}_${rgb[2]}`, rgb, 16, h & 0xff);
  return { top: t, side: t, map: rgb, alpha: 1, emit: false };
}

function rayBoxDist(ox, oy, oz, dx, dy, dz, b) {
  let tmin = -Infinity;
  let tmax = Infinity;
  if (dx !== 0) {
    const t1 = (b.minX - ox) / dx;
    const t2 = (b.maxX - ox) / dx;
    tmin = Math.max(tmin, Math.min(t1, t2));
    tmax = Math.min(tmax, Math.max(t1, t2));
  } else if (ox < b.minX || ox > b.maxX) return Infinity;
  if (dy !== 0) {
    const t1 = (b.minY - oy) / dy;
    const t2 = (b.maxY - oy) / dy;
    tmin = Math.max(tmin, Math.min(t1, t2));
    tmax = Math.min(tmax, Math.max(t1, t2));
  } else if (oy < b.minY || oy > b.maxY) return Infinity;
  if (dz !== 0) {
    const t1 = (b.minZ - oz) / dz;
    const t2 = (b.maxZ - oz) / dz;
    tmin = Math.max(tmin, Math.min(t1, t2));
    tmax = Math.min(tmax, Math.max(t1, t2));
  } else if (oz < b.minZ || oz > b.maxZ) return Infinity;
  return tmax >= 0 && tmin <= tmax && tmin > 0.15 ? tmin : Infinity;
}

// ---------- World Context (Shared Across Views & Mini-Map) ----------
function createWorldContext(bot, snap) {
  const eyeX = snap.position.x;
  const eyeY = snap.position.y + snap.eyeHeight;
  const eyeZ = snap.position.z;

  const minWorldY = bot.game?.minY ?? -64;
  const maxWorldY = minWorldY + (bot.game?.height ?? 384) - 1;
  const sky = getSkyColors(snap.rawDim, bot.time?.timeOfDay);

  const rXZ = MAX_RENDER_DIST;
  const rY = Math.min(MAX_RENDER_DIST, 36);
  const bx = Math.floor(eyeX);
  const by = Math.floor(eyeY);
  const bz = Math.floor(eyeZ);

  const minX = bx - rXZ;
  const minY = by - rY;
  const minZ = bz - rXZ;
  const sizeX = rXZ * 2 + 1;
  const sizeY = rY * 2 + 1;
  const sizeZ = rXZ * 2 + 1;
  const voxelCache = new Uint16Array(sizeX * sizeY * sizeZ);

  const minCx = minX >> 4;
  const maxCx = (minX + sizeX - 1) >> 4;
  const minCz = minZ >> 4;
  const maxCz = (minZ + sizeZ - 1) >> 4;
  const gridW = maxCx - minCx + 1;
  const gridD = maxCz - minCz + 1;
  const colGrid = new Array(gridW * gridD);

  for (let cz = minCz; cz <= maxCz; cz++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      let col = null;
      try { col = bot.world?.getColumn(cx, cz) || null; } catch { col = null; }
      colGrid[(cz - minCz) * gridW + (cx - minCx)] = col;
    }
  }

  const probeVec = snap.position.clone();
  const hasWorldStateId =
    typeof bot.world?.getBlockStateId === 'function' && Boolean(bot.registry?.blocksByStateId);

  let useDirectCol = false;
  if (hasWorldStateId) {
    try {
      const col = bot.world.getColumn(bx >> 4, bz >> 4);
      if (col && typeof col.getBlockStateId === 'function') {
        const lv = snap.position.clone();
        lv.set(bx & 15, by, bz & 15);
        probeVec.set(bx, by, bz);
        const a1 = col.getBlockStateId(lv);
        const b1 = bot.world.getBlockStateId(probeVec);
        lv.set(bx & 15, by - 1, bz & 15);
        probeVec.set(bx, by - 1, bz);
        const a2 = col.getBlockStateId(lv);
        const b2 = bot.world.getBlockStateId(probeVec);
        useDirectCol = a1 === b1 && a2 === b2;
      }
    } catch {
      useDirectCol = false;
    }
  }

  const palette = [null, null]; // 0 = uncached, 1 = air/skip, 2+ = block
  const nameToPid = new Map();
  const stateToPid = new Map();

  function pidForName(name) {
    let pid = nameToPid.get(name);
    if (pid !== undefined) return pid;
    const info = classifyBlock(name);
    if (!info) {
      nameToPid.set(name, 1);
      return 1;
    }
    pid = palette.length;
    palette.push({ ...info, name });
    nameToPid.set(name, pid);
    return pid;
  }

  function sample(wx, wy, wz) {
    if (wy < minWorldY || wy > maxWorldY) return 1;
    const lx = wx - minX;
    const ly = wy - minY;
    const lz = wz - minZ;
    if (lx < 0 || lx >= sizeX || ly < 0 || ly >= sizeY || lz < 0 || lz >= sizeZ) return 1;
    const idx = (ly * sizeX + lx) * sizeZ + lz;
    const cached = voxelCache[idx];
    if (cached !== 0) return cached;

    const col = colGrid[((wz >> 4) - minCz) * gridW + ((wx >> 4) - minCx)];
    if (!col) {
      voxelCache[idx] = 1;
      return 1;
    }

    let pid = 1;
    try {
      if (useDirectCol) {
        probeVec.set(wx & 15, wy, wz & 15);
        const sid = col.getBlockStateId(probeVec);
        if (sid != null) {
          pid = stateToPid.get(sid);
          if (pid === undefined) {
            const def = bot.registry.blocksByStateId[sid];
            pid = def && def.name ? pidForName(def.name) : 1;
            stateToPid.set(sid, pid);
          }
        }
      } else if (hasWorldStateId) {
        probeVec.set(wx, wy, wz);
        const sid = bot.world.getBlockStateId(probeVec);
        if (sid != null) {
          pid = stateToPid.get(sid);
          if (pid === undefined) {
            const def = bot.registry.blocksByStateId[sid];
            pid = def && def.name ? pidForName(def.name) : 1;
            stateToPid.set(sid, pid);
          }
        }
      } else {
        probeVec.set(wx, wy, wz);
        const blk = bot.blockAt(probeVec, false);
        pid = blk && blk.name ? pidForName(blk.name) : 1;
      }
    } catch {
      pid = 1;
    }
    voxelCache[idx] = pid;
    return pid;
  }

  function isSolid(wx, wy, wz) {
    const pid = sample(wx, wy, wz);
    return pid > 1 && palette[pid].alpha >= 1;
  }

  // Entity boxes for rendering players (red) and mobs (orange)
  const entityBoxes = [];
  for (const p of snap.nearbyPlayers) {
    if (p.dist <= MAX_RENDER_DIST) {
      entityBoxes.push({
        minX: p.pos.x - 0.3, maxX: p.pos.x + 0.3,
        minY: p.pos.y, maxY: p.pos.y + 1.8,
        minZ: p.pos.z - 0.3, maxZ: p.pos.z + 0.3,
        color: [255, 58, 92],
      });
    }
  }
  for (const m of snap.nearbyMobs.slice(0, 20)) {
    if (m.dist <= 36) {
      entityBoxes.push({
        minX: m.pos.x - 0.35, maxX: m.pos.x + 0.35,
        minY: m.pos.y, maxY: m.pos.y + 1.5,
        minZ: m.pos.z - 0.35, maxZ: m.pos.z + 0.35,
        color: m.hostile ? [255, 136, 36] : [255, 224, 96],
      });
    }
  }

  return {
    eyeX, eyeY, eyeZ, bx, by, bz,
    minWorldY, maxWorldY, sky, palette, entityBoxes,
    colGrid, minCx, minCz, gridW, gridD,
    sample, isSolid,
  };
}

function raycastCenterBlock(ctx, yaw, pitch) {
  const cosP = Math.cos(pitch);
  const dx = -Math.sin(yaw) * cosP;
  const dy = Math.sin(pitch);
  const dz = -Math.cos(yaw) * cosP;

  let x = ctx.bx; let y = ctx.by; let z = ctx.bz;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;
  let tMaxX = stepX > 0 ? (x + 1 - ctx.eyeX) / dx : stepX < 0 ? (ctx.eyeX - x) / -dx : Infinity;
  let tMaxY = stepY > 0 ? (y + 1 - ctx.eyeY) / dy : stepY < 0 ? (ctx.eyeY - y) / -dy : Infinity;
  let tMaxZ = stepZ > 0 ? (z + 1 - ctx.eyeZ) / dz : stepZ < 0 ? (ctx.eyeZ - z) / -dz : Infinity;

  for (let i = 0; i < MAX_RENDER_DIST * 2; i++) {
    let tHit;
    if (tMaxX < tMaxY) {
      if (tMaxX < tMaxZ) { tHit = tMaxX; x += stepX; tMaxX += tDeltaX; }
      else { tHit = tMaxZ; z += stepZ; tMaxZ += tDeltaZ; }
    } else if (tMaxY < tMaxZ) { tHit = tMaxY; y += stepY; tMaxY += tDeltaY; }
    else { tHit = tMaxZ; z += stepZ; tMaxZ += tDeltaZ; }
    if (tHit > MAX_RENDER_DIST) break;
    const pid = ctx.sample(x, y, z);
    if (pid > 1) return { name: ctx.palette[pid].name, dist: tHit };
  }
  return null;
}

// ---------- Core Textured 3D Raycaster ----------
function renderViewInto(ctx, yaw, pitch, raw, fullW, stride, ox, oy, W, H) {
  const { eyeX, eyeY, eyeZ, bx, by, bz, sky, palette, sample, isSolid } = ctx;
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);

  const fx = -sinY * cosP;
  const fy = sinP;
  const fz = -cosY * cosP;
  const rx = cosY;
  const rz = -sinY;
  const ux = sinY * sinP;
  const uy = cosP;
  const uz = cosY * sinP;

  const fovScale = Math.tan((RENDER_FOV * Math.PI) / 360);
  const aspect = W / H;
  const maxSteps = Math.ceil(MAX_RENDER_DIST * 2.1);
  const fogStart = MAX_RENDER_DIST * 0.42;
  const fogSpan = MAX_RENDER_DIST * 0.58;

  // Keep only entities roughly in front of this camera
  const boxes = [];
  for (let i = 0; i < ctx.entityBoxes.length; i++) {
    const b = ctx.entityBoxes[i];
    const ex = (b.minX + b.maxX) * 0.5 - eyeX;
    const ey = (b.minY + b.maxY) * 0.5 - eyeY;
    const ez = (b.minZ + b.maxZ) * 0.5 - eyeZ;
    if (ex * fx + ey * fy + ez * fz > -0.6) boxes.push(b);
  }
  const hasBoxes = boxes.length > 0;

  for (let py = 0; py < H; py++) {
    const rowOff = (oy + py) * stride + 1 + ox * 3;
    const ndcY = (1 - ((py + 0.5) / H) * 2) * fovScale;
    const wyBase = fy + uy * ndcY;

    for (let px = 0; px < W; px++) {
      const ndcX = (((px + 0.5) / W) * 2 - 1) * aspect * fovScale;
      let dx = fx + rx * ndcX + ux * ndcY;
      let dy = wyBase;
      let dz = fz + rz * ndcX + uz * ndcY;
      const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      dx *= invLen; dy *= invLen; dz *= invLen;

      let entDist = Infinity;
      let entColor = null;
      if (hasBoxes) {
        for (let i = 0; i < boxes.length; i++) {
          const d = rayBoxDist(eyeX, eyeY, eyeZ, dx, dy, dz, boxes[i]);
          if (d < entDist) { entDist = d; entColor = boxes[i].color; }
        }
      }

      let x = bx; let y = by; let z = bz;
      const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
      const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
      const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
      const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
      const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
      const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;
      let tMaxX = stepX > 0 ? (x + 1 - eyeX) / dx : stepX < 0 ? (eyeX - x) / -dx : Infinity;
      let tMaxY = stepY > 0 ? (y + 1 - eyeY) / dy : stepY < 0 ? (eyeY - y) / -dy : Infinity;
      let tMaxZ = stepZ > 0 ? (z + 1 - eyeZ) / dz : stepZ < 0 ? (eyeZ - z) / -dz : Infinity;

      let outR = 0; let outG = 0; let outB = 0;
      let trans = 1.0;
      let prevPid = 1;
      let tHit = 0;
      let axis = 1;

      for (let step = 0; step < maxSteps; step++) {
        if (tMaxX < tMaxY) {
          if (tMaxX < tMaxZ) { tHit = tMaxX; x += stepX; tMaxX += tDeltaX; axis = 0; }
          else { tHit = tMaxZ; z += stepZ; tMaxZ += tDeltaZ; axis = 2; }
        } else if (tMaxY < tMaxZ) { tHit = tMaxY; y += stepY; tMaxY += tDeltaY; axis = 1; }
        else { tHit = tMaxZ; z += stepZ; tMaxZ += tDeltaZ; axis = 2; }

        if (tHit > MAX_RENDER_DIST) break;

        if (entDist < tHit) {
          outR += entColor[0] * trans;
          outG += entColor[1] * trans;
          outB += entColor[2] * trans;
          trans = 0;
          break;
        }

        const pid = sample(x, y, z);
        if (pid === 1) { prevPid = 1; continue; }

        const info = palette[pid];
        if (info.alpha < 1 && pid === prevPid) continue;
        prevPid = pid;

        const fxH = eyeX + dx * tHit - x;
        const fyH = eyeY + dy * tHit - y;
        const fzH = eyeZ + dz * tHit - z;

        let u, v, tex;
        if (axis === 1) {
          u = fxH; v = fzH;
          tex = stepY < 0 ? info.top : (info.bottom || info.side);
        } else if (axis === 0) {
          u = fzH; v = 1 - fyH;
          tex = info.side;
        } else {
          u = fxH; v = 1 - fyH;
          tex = info.side;
        }

        const tx = u >= 1 ? 15 : u <= 0 ? 0 : (u * 16) | 0;
        const ty = v >= 1 ? 15 : v <= 0 ? 0 : (v * 16) | 0;
        const tOff = (ty * 16 + tx) * 3;
        let cr = tex[tOff];
        let cg = tex[tOff + 1];
        let cb = tex[tOff + 2];

        let shade = 1.0;
        if (!info.emit) {
          if (axis === 1) shade = (stepY < 0 ? 1.0 : 0.56) * sky.ambient;
          else if (axis === 2) shade = 0.82 * sky.ambient;
          else shade = 0.7 * sky.ambient;

          // Smooth corner ambient occlusion (only checked near face edges)
          if (info.alpha >= 1 && tHit < 30 && (u < 0.3 || u > 0.7 || v < 0.3 || v > 0.7)) {
            const nx = axis === 0 ? x - stepX : x;
            const ny = axis === 1 ? y - stepY : y;
            const nz = axis === 2 ? z - stepZ : z;
            const du = u < 0.3 ? -1 : u > 0.7 ? 1 : 0;
            const dv = v < 0.3 ? -1 : v > 0.7 ? 1 : 0;
            const wu = du < 0 ? (0.3 - u) / 0.3 : du > 0 ? (u - 0.7) / 0.3 : 0;
            const wv = dv < 0 ? (0.3 - v) / 0.3 : dv > 0 ? (v - 0.7) / 0.3 : 0;

            let occ = 0;
            if (axis === 1) {
              if (du && isSolid(nx + du, ny, nz)) occ += wu * 0.25;
              if (dv && isSolid(nx, ny, nz + dv)) occ += wv * 0.25;
              if (du && dv && isSolid(nx + du, ny, nz + dv)) occ += wu * wv * 0.2;
            } else if (axis === 0) {
              if (du && isSolid(nx, ny, nz + du)) occ += wu * 0.25;
              if (dv && isSolid(nx, ny - dv, nz)) occ += wv * 0.25;
              if (du && dv && isSolid(nx, ny - dv, nz + du)) occ += wu * wv * 0.2;
            } else {
              if (du && isSolid(nx + du, ny, nz)) occ += wu * 0.25;
              if (dv && isSolid(nx, ny - dv, nz)) occ += wv * 0.25;
              if (du && dv && isSolid(nx + du, ny - dv, nz)) occ += wu * wv * 0.2;
            }
            shade *= Math.max(0.55, 1 - occ);
          }
        }

        cr *= shade; cg *= shade; cb *= shade;

        if (tHit > fogStart) {
          const fog = Math.min(1, (tHit - fogStart) / fogSpan);
          cr = cr * (1 - fog) + sky.horizon[0] * fog;
          cg = cg * (1 - fog) + sky.horizon[1] * fog;
          cb = cb * (1 - fog) + sky.horizon[2] * fog;
        }

        outR += cr * info.alpha * trans;
        outG += cg * info.alpha * trans;
        outB += cb * info.alpha * trans;
        trans *= 1 - info.alpha;
        if (trans < 0.05) { trans = 0; break; }
      }

      if (trans > 0) {
        if (entDist <= MAX_RENDER_DIST) {
          outR += entColor[0] * trans;
          outG += entColor[1] * trans;
          outB += entColor[2] * trans;
        } else {
          const grad = Math.min(1, Math.max(0, dy * 1.4));
          const sr = sky.horizon[0] * (1 - grad) + sky.top[0] * grad;
          const sg = sky.horizon[1] * (1 - grad) + sky.top[1] * grad;
          const sb = sky.horizon[2] * (1 - grad) + sky.top[2] * grad;
          outR += sr * trans; outG += sg * trans; outB += sb * trans;
        }
      }

      const off = rowOff + px * 3;
      raw[off] = clampByte(outR);
      raw[off + 1] = clampByte(outG);
      raw[off + 2] = clampByte(outB);
    }
  }
}

// ---------- North-Up Mini-Map Overlay ----------
function drawMiniMap(ctx, snap, raw, W, H, stride) {
  const radius = Math.min(20, Math.floor(Math.min(W, H) * 0.075));
  if (radius < 8) return;
  const tile = 2;
  const span = radius * 2 + 1;
  const mapW = span * tile;
  const mx0 = W - mapW - 10;
  const my0 = 10;
  if (mx0 < 8 || my0 + mapW >= H) return;

  drawRect(raw, W, H, stride, mx0 - 2, my0 - 2, mapW + 4, mapW + 4, 20, 24, 30, 0.85);

  const scanTop = Math.min(ctx.maxWorldY, ctx.by + 8);
  const scanBot = Math.max(ctx.minWorldY, ctx.by - 12);

  for (let dz = -radius; dz <= radius; dz++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const wx = ctx.bx + dx;
      const wz = ctx.bz + dz;
      const cx = (wx >> 4) - ctx.minCx;
      const cz = (wz >> 4) - ctx.minCz;
      const loaded = cx >= 0 && cx < ctx.gridW && cz >= 0 && cz < ctx.gridD && ctx.colGrid[cz * ctx.gridW + cx];

      let r = 24; let g = 28; let b = 36;
      if (loaded) {
        for (let wy = scanTop; wy >= scanBot; wy--) {
          const pid = ctx.sample(wx, wy, wz);
          if (pid > 1) {
            const m = ctx.palette[pid].map;
            const shade = Math.min(1.25, Math.max(0.55, 1 + (wy - ctx.by) * 0.04));
            r = clampByte(m[0] * shade);
            g = clampByte(m[1] * shade);
            b = clampByte(m[2] * shade);
            break;
          }
        }
      }
      drawRect(raw, W, H, stride, mx0 + (dx + radius) * tile, my0 + (dz + radius) * tile, tile, tile, r, g, b, 1);
    }
  }

  // Nearby mobs (orange) and players (red)
  for (const m of snap.nearbyMobs.slice(0, 15)) {
    const px = mx0 + Math.round((m.pos.x - ctx.eyeX + radius) * tile);
    const py = my0 + Math.round((m.pos.z - ctx.eyeZ + radius) * tile);
    if (px >= mx0 && px < mx0 + mapW - 1 && py >= my0 && py < my0 + mapW - 1) {
      drawRect(raw, W, H, stride, px, py, 2, 2, 255, 148, 36, 1);
    }
  }
  for (const p of snap.nearbyPlayers) {
    const px = mx0 + Math.round((p.pos.x - ctx.eyeX + radius) * tile) - 1;
    const py = my0 + Math.round((p.pos.z - ctx.eyeZ + radius) * tile) - 1;
    if (px >= mx0 && px < mx0 + mapW - 2 && py >= my0 && py < my0 + mapW - 2) {
      drawRect(raw, W, H, stride, px, py, 3, 3, 255, 48, 86, 1);
    }
  }

  // Facing direction line + bot center dot
  const cX = mx0 + radius * tile + 1;
  const cY = my0 + radius * tile + 1;
  const fx = -Math.sin(snap.yaw);
  const fz = -Math.cos(snap.yaw);
  drawLine(raw, W, H, stride, cX, cY, cX + fx * 11, cY + fz * 11, 255, 240, 64);
  drawRect(raw, W, H, stride, cX - 1, cY - 1, 3, 3, 255, 255, 255, 1);

  // Crisp N marker at top center
  drawRect(raw, W, H, stride, cX - 5, my0 - 1, 9, 8, 16, 20, 26, 0.85);
  drawText(raw, W, H, stride, 'N', cX - 2, my0 + 1, 1, 255, 240, 96);
}

function drawCrosshair(raw, W, H, stride) {
  const cx = W >> 1;
  const cy = H >> 1;
  for (let d = -5; d <= 5; d++) {
    const p1 = cy * stride + 1 + (cx + d) * 3;
    raw[p1] = 255 - raw[p1]; raw[p1 + 1] = 255 - raw[p1 + 1]; raw[p1 + 2] = 255 - raw[p1 + 2];
    if (d !== 0) {
      const p2 = (cy + d) * stride + 1 + cx * 3;
      raw[p2] = 255 - raw[p2]; raw[p2 + 1] = 255 - raw[p2 + 1]; raw[p2 + 2] = 255 - raw[p2 + 2];
    }
  }
}

function renderPovPng(bot, snap) {
  const t0 = Date.now();
  const W = SHOT_WIDTH;
  const H = SHOT_HEIGHT;
  const stride = 1 + W * 3;
  const raw = Buffer.alloc(H * stride);
  const ctx = createWorldContext(bot, snap);

  renderViewInto(ctx, snap.yaw, snap.pitch, raw, W, stride, 0, 0, W, H);
  const lookingAt = raycastCenterBlock(ctx, snap.yaw, snap.pitch);

  drawCrosshair(raw, W, H, stride);
  drawMiniMap(ctx, snap, raw, W, H, stride);

  // Top-left coordinate & facing HUD badge
  const fInfo = cardinalFromYaw(snap.yaw);
  const hud = `${fInfo.dir} ${Math.round(snap.position.x)} ${Math.round(snap.position.y)} ${Math.round(snap.position.z)}`;
  const badgeW = hud.length * 4 + 8;
  drawRect(raw, W, H, stride, 8, 8, badgeW, 11, 16, 20, 26, 0.72);
  drawText(raw, W, H, stride, hud, 12, 11, 1, 240, 248, 255);

  const png = encodePngRgb(W, H, raw);
  const ms = Date.now() - t0;
  console.log(`POV rendered (${W}x${H}, ${png.length} bytes) in ${ms} ms`);
  return { png, ms, lookingAt };
}

function renderScanPng(bot, snap) {
  const t0 = Date.now();
  const W = SHOT_WIDTH;
  const H = SHOT_HEIGHT;
  const pw = W >> 1;
  const ph = H >> 1;
  const stride = 1 + W * 3;
  const raw = Buffer.alloc(H * stride);
  const ctx = createWorldContext(bot, snap);

  const views = [
    { label: 'N', yaw: 0, ox: 0, oy: 0 },
    { label: 'E', yaw: -Math.PI / 2, ox: pw, oy: 0 },
    { label: 'S', yaw: Math.PI, ox: 0, oy: ph },
    { label: 'W', yaw: Math.PI / 2, ox: pw, oy: ph },
  ];

  for (const v of views) {
    renderViewInto(ctx, v.yaw, -0.06, raw, W, stride, v.ox, v.oy, pw, ph);
    drawRect(raw, W, H, stride, v.ox + 6, v.oy + 6, 18, 15, 16, 20, 26, 0.78);
    drawText(raw, W, H, stride, v.label, v.ox + 12, v.oy + 9, 2, 255, 240, 96);
  }

  // Crisp dividers
  drawRect(raw, W, H, stride, pw - 1, 0, 2, H, 22, 26, 32, 1);
  drawRect(raw, W, H, stride, 0, ph - 1, W, 2, 22, 26, 32, 1);

  const png = encodePngRgb(W, H, raw);
  const ms = Date.now() - t0;
  console.log(`360 scan rendered (${W}x${H}, ${png.length} bytes) in ${ms} ms`);
  return { png, ms };
}

function takeSnapshot(bot) {
  const pos = bot.entity.position.clone();
  let standingOn = 'unknown';
  let biome = 'unknown';
  try {
    const below = bot.blockAt(pos.clone().offset(0, -0.2, 0), false);
    if (below) {
      if (below.name === 'air' || below.name === 'cave_air' || below.name === 'void_air') {
        const lower = bot.blockAt(pos.clone().offset(0, -1.2, 0), false);
        standingOn = lower && lower.name !== 'air' ? `${lower.name} (above)` : 'air';
      } else {
        standingOn = below.name;
      }
    }
  } catch {}
  try {
    const here = bot.blockAt(pos, false);
    if (here?.biome?.name) biome = here.biome.name;
  } catch {}

  const { players, mobs } = getNearbyEntities(bot, pos, 96);
  return {
    username: bot.username,
    position: pos,
    yaw: bot.entity.yaw || 0,
    pitch: bot.entity.pitch || 0,
    eyeHeight: bot.entity.eyeHeight || 1.62,
    rawDim: bot.game?.dimension,
    dimension: formatDimension(bot.game?.dimension),
    hp: bot.health != null ? bot.health.toFixed(1) : '?',
    food: bot.food != null ? bot.food : '?',
    standingOn,
    biome,
    nearbyPlayers: players,
    nearbyMobs: mobs,
  };
}

async function sendStatusReport(bot, snap, replyTarget, scanMode = false) {
  const pos = snap.position;
  const f = cardinalFromYaw(snap.yaw);
  const pitchDeg = Math.round((snap.pitch * 180) / Math.PI);
  const coordsText = `X: \`${pos.x.toFixed(1)}\`  Y: \`${pos.y.toFixed(1)}\`  Z: \`${pos.z.toFixed(1)}\``;
  const nearbyText =
    snap.nearbyPlayers.length > 0
      ? snap.nearbyPlayers.slice(0, 6).map((p) => `${p.name} (${p.dist.toFixed(0)}m ${p.dir})`).join(', ')
      : 'None within 96m';

  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle(scanMode ? `360° Scan - ${snap.username}` : `Status - ${snap.username}`)
    .addFields(
      { name: 'Coordinates', value: coordsText, inline: false },
      { name: 'Dimension', value: snap.dimension, inline: true },
      { name: 'Standing On', value: `\`${snap.standingOn}\``, inline: true },
      { name: 'Facing', value: `${f.dir} (${f.deg}°), Pitch ${pitchDeg}°`, inline: true },
      { name: 'Health / Food', value: `${snap.hp} HP | ${snap.food} Food`, inline: true },
      { name: 'Nearby Players', value: nearbyText, inline: false }
    )
    .setTimestamp();

  if (snap.biome !== 'unknown') {
    embed.addFields({ name: 'Biome', value: `\`${snap.biome}\``, inline: true });
  }

  if (isRendering) {
    embed.setFooter({ text: 'Another render is in progress.' });
    return replyTarget.send({ embeds: [embed] });
  }

  isRendering = true;
  try {
    const result = scanMode ? renderScanPng(bot, snap) : renderPovPng(bot, snap);
    if (!scanMode && result.lookingAt) {
      embed.addFields({
        name: 'Looking At',
        value: `\`${result.lookingAt.name}\` (${result.lookingAt.dist.toFixed(1)}m)`,
        inline: true,
      });
    }
    const fname = scanMode ? 'scan.png' : 'pov.png';
    const attachment = new AttachmentBuilder(result.png, { name: fname });
    embed.setImage(`attachment://${fname}`);
    embed.setFooter({ text: `${SHOT_WIDTH}x${SHOT_HEIGHT} ${scanMode ? '360° Scan' : 'POV'} • ${result.ms} ms` });
    await replyTarget.send({ embeds: [embed], files: [attachment] });
  } catch (err) {
    console.error('POV render error:', err);
    embed.setFooter({ text: `POV failed: ${err.message.slice(0, 120)}` });
    await replyTarget.send({ embeds: [embed] });
  } finally {
    isRendering = false;
  }
}

function isAuthorized(message) {
  if (message.author.bot) return false;
  if (ALLOWED_USER_ID && message.author.id !== ALLOWED_USER_ID) return false;
  if (ALLOWED_CHANNEL_ID && message.channel.id !== ALLOWED_CHANNEL_ID) return false;
  return true;
}

// ---------- Connector for !join and !peek ----------
async function connectMinecraftBot(message, username, peekMode) {
  if (activeBot || isConnecting) {
    return message.reply('Already connected or connecting. Send `!leave` first.');
  }
  if (!DEFAULT_HOST) return message.reply('`MC_HOST` is not set in environment variables.');
  if (!username) return message.reply('Provide an ID (`!join YourID`) or set `MC_USERNAME`.');
  if (DEFAULT_AUTH === 'offline' && !/^[a-zA-Z0-9_]{3,16}$/.test(username)) {
    return message.reply('Invalid username format. Use 3-16 letters, numbers, or underscores.');
  }

  lastCommandChannel = message.channel;
  isConnecting = true;
  await message.reply(
    peekMode
      ? `Peeking \`${DEFAULT_HOST}:${DEFAULT_PORT}\` as **${username}** (auto-leave after POV)...`
      : `Connecting to \`${DEFAULT_HOST}:${DEFAULT_PORT}\` as **${username}**...`
  );

  let bot;
  try {
    bot = mineflayer.createBot({
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      username,
      version: DEFAULT_VERSION,
      auth: DEFAULT_AUTH,
      checkTimeoutInterval: 60000,
    });
  } catch (err) {
    isConnecting = false;
    return message.reply(`Failed to start connection: \`${err.message}\``);
  }

  activeBot = bot;
  let spawnHandled = false;
  let disconnected = false;

  bot.once('spawn', async () => {
    if (activeBot !== bot || spawnHandled) return;
    spawnHandled = true;
    isConnecting = false;
    let latestSnap = takeSnapshot(bot);

    if (peekMode) {
      const deadline = Date.now() + CHUNK_WAIT_MS;
      while (!disconnected && Date.now() < deadline) {
        const cx = Math.floor(latestSnap.position.x) >> 4;
        const cz = Math.floor(latestSnap.position.z) >> 4;
        let loaded = 0;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            try { if (bot.world?.getColumn(cx + dx, cz + dz)) loaded++; } catch {}
          }
        }
        if (loaded >= 5) break;
        await sleep(70);
      }
      if (!disconnected && bot.entity) latestSnap = takeSnapshot(bot);
      await sendStatusReport(bot, latestSnap, lastCommandChannel, false);

      if (!disconnected && activeBot === bot) {
        cleanupBot(bot);
        try { bot.quit('Peek complete'); } catch { try { bot.end(); } catch {} }
        lastCommandChannel?.send('Peek complete - left the server.').catch(() => {});
      }
      return;
    }

    const pos = latestSnap.position;
    const f = cardinalFromYaw(latestSnap.yaw);
    await lastCommandChannel.send(
      `Joined as **${latestSnap.username}** in **${latestSnap.dimension}** at \`X: ${pos.x.toFixed(1)}, Y: ${pos.y.toFixed(1)}, Z: ${pos.z.toFixed(1)}\` facing **${f.dir}** on \`${latestSnap.standingOn}\`.`
    ).catch(() => {});
  });

  bot.on('kicked', (reason) => {
    disconnected = true;
    if (activeBot !== bot) return;
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    console.warn('Bot kicked:', text);
    cleanupBot(bot);
    lastCommandChannel?.send(`Kicked from server: \`${text.slice(0, 300)}\``).catch(() => {});
  });

  bot.on('error', (err) => {
    if (activeBot !== bot) return;
    console.error('Minecraft bot error:', err.message);
    lastCommandChannel?.send(`Connection error: \`${err.message}\``).catch(() => {});
  });

  bot.on('end', (reason) => {
    disconnected = true;
    if (activeBot !== bot) return;
    console.log('Bot disconnected:', reason);
    cleanupBot(bot);
    lastCommandChannel?.send(`Disconnected from server (\`${reason || 'unknown'}\`).`).catch(() => {});
  });
}

// ---------- Discord Client ----------
const discord = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

discord.once(Events.ClientReady, async (readyClient) => {
  console.log(`Discord bot online as ${readyClient.user.tag}`);
  const msg = 'Bot is online! Commands: `!join [id]`, `!status`, `!scan`, `!look <n/e/s/w/deg> [pitch]`, `!peek [id]`, `!leave`.';
  if (ALLOWED_USER_ID) {
    try {
      const user = await readyClient.users.fetch(ALLOWED_USER_ID);
      await user.send(msg);
    } catch (err) {
      console.error('Startup DM failed:', err.message);
    }
  } else if (ALLOWED_CHANNEL_ID) {
    try {
      const ch = await readyClient.channels.fetch(ALLOWED_CHANNEL_ID);
      if (ch && ch.isTextBased()) await ch.send(msg);
    } catch (err) {
      console.error('Startup channel message failed:', err.message);
    }
  }
});

discord.on('error', (err) => console.error('Discord client error:', err.message));

discord.on('messageCreate', async (message) => {
  if (!isAuthorized(message)) return;
  const content = message.content.trim();
  if (!content.startsWith('!')) return;

  const parts = content.split(/\s+/);
  const cmd = parts[0].toLowerCase();

  if (cmd === '!join') return connectMinecraftBot(message, parts[1] || DEFAULT_USERNAME, false);
  if (cmd === '!peek') return connectMinecraftBot(message, parts[1] || DEFAULT_USERNAME, true);

  if (cmd === '!leave') {
    if (!activeBot && !isConnecting) return message.reply('Bot is not connected right now.');
    const botToClose = activeBot;
    cleanupBot(botToClose);
    try { botToClose?.quit('Left via Discord !leave'); } catch { try { botToClose?.end(); } catch {} }
    return message.reply('Left the Minecraft server.');
  }

  if (cmd === '!look') {
    if (!activeBot || !activeBot.entity) return message.reply('Bot is offline. Send `!join` first.');
    const yaw = dirToYaw(parts[1]);
    if (yaw === null) return message.reply('Usage: `!look <n|ne|e|se|s|sw|w|nw|degrees> [pitch]` (e.g. `!look n -15`).');
    const pitchDeg = parts[2] != null && Number.isFinite(Number(parts[2])) ? Math.max(-85, Math.min(85, Number(parts[2]))) : 0;
    const pitch = (pitchDeg * Math.PI) / 180;
    try {
      await activeBot.look(yaw, pitch, true);
      return sendStatusReport(activeBot, takeSnapshot(activeBot), message.channel, false);
    } catch (err) {
      return message.reply(`Failed to turn: \`${err.message}\``);
    }
  }

  if (cmd === '!scan') {
    if (!activeBot || !activeBot.entity) {
      return message.reply(isConnecting ? 'Still spawning. Try `!scan` in a moment.' : 'Bot is offline. Send `!join` first.');
    }
    return sendStatusReport(activeBot, takeSnapshot(activeBot), message.channel, true);
  }

  if (cmd === '!status') {
    if (!activeBot || !activeBot.entity) {
      return message.reply(isConnecting ? 'Still spawning. Try `!status` in a moment.' : 'Bot is offline. Send `!join` first.');
    }
    return sendStatusReport(activeBot, takeSnapshot(activeBot), message.channel, false);
  }
});

// ---------- Process Safety ----------
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('SIGTERM', () => {
  cleanupBot(activeBot);
  discord.destroy();
  process.exit(0);
});

discord.login(DISCORD_TOKEN).catch((err) => {
  console.error('Discord login failed (check DISCORD_TOKEN and intents):', err.message);
  process.exit(1);
});
// === END OF bot.js ===
