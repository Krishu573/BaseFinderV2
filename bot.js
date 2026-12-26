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

const SHOT_WIDTH = Math.min(Math.max(Number(process.env.SHOT_WIDTH) || 320, 160), 640);
const SHOT_HEIGHT = Math.min(Math.max(Number(process.env.SHOT_HEIGHT) || 180, 90), 360);
const MAX_RENDER_DIST = Math.min(Math.max(Number(process.env.MAX_RENDER_DIST) || 40, 16), 64);
const CHUNK_WAIT_MS = Math.min(Math.max(Number(process.env.CHUNK_WAIT_MS) || 800, 100), 5000);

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

// ---------- Helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : v | 0);

function formatDimension(dim) {
  if (!dim) return 'Unknown';
  const clean = String(dim).replace(/^minecraft:/, '');
  const labels = { overworld: 'Overworld', the_nether: 'The Nether', the_end: 'The End' };
  return labels[clean] || clean;
}

function facingLabel(yaw) {
  // Mineflayer yaw: 0 = North (-Z), -PI/2 = East (+X), PI = South (+Z), +PI/2 = West (-X)
  const deg = ((-yaw * 180) / Math.PI % 360 + 360) % 360;
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return `${dirs[Math.round(deg / 45) % 8]} (${Math.round(deg)}°)`;
}

function getSkyColors(dim) {
  const clean = String(dim || '').replace(/^minecraft:/, '');
  if (clean === 'the_nether') return { top: [46, 12, 12], horizon: [96, 26, 22] };
  if (clean === 'the_end') return { top: [10, 8, 18], horizon: [34, 24, 52] };
  return { top: [92, 146, 228], horizon: [192, 220, 248] };
}

function getNearbyPlayers(bot, origin) {
  const list = [];
  if (!bot?.entities || !origin) return list;
  for (const e of Object.values(bot.entities)) {
    if (e.type !== 'player' || !e.position || e.username === bot.username) continue;
    const dist = origin.distanceTo(e.position);
    if (dist <= 96) list.push({ name: e.username || 'player', dist });
  }
  list.sort((a, b) => a.dist - b.dist);
  return list;
}

function cleanupBot(targetBot) {
  if (!targetBot || activeBot === targetBot) {
    activeBot = null;
    isConnecting = false;
  }
}

// ---------- Minimal Pure-JS PNG Encoder (uses Node zlib) ----------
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
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(rawScanlines, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

// ---------- Block Color Palette ----------
const SKIP_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'structure_void', 'light', 'barrier',
]);

function classifyBlock(name) {
  if (!name || SKIP_BLOCKS.has(name)) return null;

  // Transparent blocks
  if (name === 'water' || name === 'bubble_column') return { rgb: [45, 112, 224], alpha: 0.55, emit: false, grass: false };
  if (name === 'nether_portal') return { rgb: [165, 50, 232], alpha: 0.65, emit: true, grass: false };
  if (name === 'tinted_glass') return { rgb: [60, 52, 70], alpha: 0.55, emit: false, grass: false };
  if (name.includes('glass')) return { rgb: [195, 230, 242], alpha: 0.34, emit: false, grass: false };
  if (name.includes('ice')) return { rgb: [148, 198, 242], alpha: 0.58, emit: false, grass: false };

  // Emissive / bright blocks
  if (name === 'lava') return { rgb: [242, 102, 20], alpha: 1, emit: true, grass: false };
  if (name === 'fire' || name === 'soul_fire') return { rgb: [255, 158, 42], alpha: 1, emit: true, grass: false };
  if (name.includes('torch') || name.includes('lantern') || name === 'glowstone' || name === 'shroomlight') {
    return { rgb: [250, 222, 128], alpha: 1, emit: true, grass: false };
  }
  if (name === 'magma_block') return { rgb: [175, 72, 34], alpha: 1, emit: true, grass: false };

  // High-value base indicators
  if (name === 'ender_chest') return { rgb: [28, 62, 66], alpha: 1, emit: false, grass: false };
  if (name.includes('chest')) return { rgb: [186, 126, 52], alpha: 1, emit: false, grass: false };
  if (name === 'barrel') return { rgb: [138, 98, 56], alpha: 1, emit: false, grass: false };
  if (name.includes('bed')) return { rgb: [204, 52, 52], alpha: 1, emit: false, grass: false };
  if (name.includes('shulker_box')) return { rgb: [164, 96, 182], alpha: 1, emit: false, grass: false };
  if (name === 'crafting_table') return { rgb: [172, 118, 64], alpha: 1, emit: false, grass: false };
  if (name === 'furnace' || name === 'smoker' || name === 'blast_furnace') return { rgb: [116, 116, 120], alpha: 1, emit: false, grass: false };
  if (name === 'hopper') return { rgb: [72, 72, 78], alpha: 1, emit: false, grass: false };
  if (name === 'spawner') return { rgb: [40, 68, 86], alpha: 1, emit: false, grass: false };
  if (name === 'tnt') return { rgb: [210, 56, 46], alpha: 1, emit: false, grass: false };

  // Terrain & foliage
  if (name === 'grass_block') return { rgb: [132, 94, 62], alpha: 1, emit: false, grass: true };
  if (name.includes('leaves') || name === 'vine' || name.includes('azalea') || name === 'moss_block') {
    return { rgb: [56, 128, 44], alpha: 1, emit: false, grass: false };
  }
  if (name.includes('grass') || name.includes('fern') || name === 'sugar_cane' || name === 'cactus') {
    return { rgb: [82, 152, 56], alpha: 1, emit: false, grass: false };
  }
  if (name.includes('dirt') || name === 'farmland' || name === 'mud' || name === 'podzol') {
    return { rgb: [132, 94, 62], alpha: 1, emit: false, grass: false };
  }
  if (name.includes('sandstone')) return { rgb: [216, 198, 146], alpha: 1, emit: false, grass: false };
  if (name.includes('sand')) return { rgb: [218, 204, 152], alpha: 1, emit: false, grass: false };
  if (name === 'gravel') return { rgb: [134, 130, 126], alpha: 1, emit: false, grass: false };
  if (name.includes('snow') || name.includes('quartz') || name === 'calcite' || name === 'diorite') {
    return { rgb: [228, 232, 238], alpha: 1, emit: false, grass: false };
  }

  // Ores & valuable blocks
  if (name.includes('diamond')) return { rgb: [78, 218, 214], alpha: 1, emit: false, grass: false };
  if (name.includes('emerald')) return { rgb: [42, 198, 92], alpha: 1, emit: false, grass: false };
  if (name.includes('gold')) return { rgb: [236, 200, 58], alpha: 1, emit: false, grass: false };
  if (name.includes('iron') || name === 'anvil') return { rgb: [198, 200, 206], alpha: 1, emit: false, grass: false };
  if (name.includes('redstone')) return { rgb: [188, 38, 32], alpha: 1, emit: false, grass: false };
  if (name.includes('obsidian')) return { rgb: [34, 22, 52], alpha: 1, emit: false, grass: false };

  // Wood types
  if (name.includes('spruce')) return { rgb: [104, 74, 44], alpha: 1, emit: false, grass: false };
  if (name.includes('birch')) return { rgb: [198, 180, 132], alpha: 1, emit: false, grass: false };
  if (name.includes('dark_oak')) return { rgb: [66, 44, 24], alpha: 1, emit: false, grass: false };
  if (name.includes('jungle')) return { rgb: [162, 114, 78], alpha: 1, emit: false, grass: false };
  if (name.includes('acacia')) return { rgb: [172, 96, 50], alpha: 1, emit: false, grass: false };
  if (name.includes('cherry')) return { rgb: [226, 174, 182], alpha: 1, emit: false, grass: false };
  if (name.includes('crimson')) return { rgb: [116, 46, 72], alpha: 1, emit: false, grass: false };
  if (name.includes('warped')) return { rgb: [42, 118, 114], alpha: 1, emit: false, grass: false };
  if (name.includes('planks') || name.includes('log') || name.includes('oak') || name.includes('wood') || name.includes('fence') || name.includes('door')) {
    return { rgb: [160, 124, 74], alpha: 1, emit: false, grass: false };
  }

  // Stone & dimensions
  if (name.includes('deepslate')) return { rgb: [82, 82, 92], alpha: 1, emit: false, grass: false };
  if (name.includes('cobblestone')) return { rgb: [120, 120, 124], alpha: 1, emit: false, grass: false };
  if (name.includes('blackstone') || name.includes('basalt')) return { rgb: [52, 48, 56], alpha: 1, emit: false, grass: false };
  if (name.includes('netherrack') || name.includes('nether_brick')) return { rgb: [110, 44, 44], alpha: 1, emit: false, grass: false };
  if (name.includes('end_stone')) return { rgb: [216, 214, 162], alpha: 1, emit: false, grass: false };
  if (name.includes('stone') || name.includes('andesite') || name.includes('granite') || name.includes('brick')) {
    return { rgb: [140, 140, 146], alpha: 1, emit: false, grass: false };
  }

  // Deterministic shade fallback for all other blocks
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return {
    rgb: [90 + ((h & 0x7f) % 120), 90 + (((h >>> 7) & 0x7f) % 120), 90 + (((h >>> 14) & 0x7f) % 120)],
    alpha: 1,
    emit: false,
    grass: false,
  };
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

// ---------- Fast Pure-JS 3D First-Person Raycaster ----------
function renderPovPng(bot, snap) {
  const t0 = Date.now();
  const W = SHOT_WIDTH;
  const H = SHOT_HEIGHT;
  const eyeX = snap.position.x;
  const eyeY = snap.position.y + snap.eyeHeight;
  const eyeZ = snap.position.z;

  const minWorldY = bot.game?.minY ?? -64;
  const maxWorldY = minWorldY + (bot.game?.height ?? 384) - 1;
  const sky = getSkyColors(snap.rawDim);

  // Camera basis (Mineflayer yaw=0 faces North/-Z)
  const cosP = Math.cos(snap.pitch);
  const sinP = Math.sin(snap.pitch);
  const cosY = Math.cos(snap.yaw);
  const sinY = Math.sin(snap.yaw);

  const fx = -sinY * cosP;
  const fy = sinP;
  const fz = -cosY * cosP;
  const rx = cosY;
  const rz = -sinY;
  const ux = sinY * sinP;
  const uy = cosP;
  const uz = cosY * sinP;

  const fovScale = Math.tan((70 * Math.PI) / 360);
  const aspect = W / H;

  // Voxel lookup cache around eye position (0 = unknown, 1 = empty/skip, 2+ = palette index)
  const rXZ = MAX_RENDER_DIST;
  const rY = Math.min(MAX_RENDER_DIST, 32);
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

  const palette = [null, null]; // index 0/1 empty
  const nameToPid = new Map();
  const stateToPid = new Map();
  const chunkLoaded = new Map();
  const probeVec = snap.position.clone();
  const hasStateId =
    typeof bot.world?.getBlockStateId === 'function' && Boolean(bot.registry?.blocksByStateId);

  function getPidForName(name) {
    if (nameToPid.has(name)) return nameToPid.get(name);
    const info = classifyBlock(name);
    if (!info) {
      nameToPid.set(name, 1);
      return 1;
    }
    const id = palette.length;
    palette.push(info);
    nameToPid.set(name, id);
    return id;
  }

  function isChunkReady(wx, wz) {
    const cx = wx >> 4;
    const cz = wz >> 4;
    const key = (cx + 0x100000) * 0x200000 + (cz + 0x100000);
    if (chunkLoaded.has(key)) return chunkLoaded.get(key);
    let ok = false;
    try {
      ok = Boolean(bot.world?.getColumn(cx, cz));
    } catch {
      ok = false;
    }
    chunkLoaded.set(key, ok);
    return ok;
  }

  function sampleVoxel(wx, wy, wz) {
    if (wy < minWorldY || wy > maxWorldY) return 1;
    const lx = wx - minX;
    const ly = wy - minY;
    const lz = wz - minZ;
    if (lx < 0 || lx >= sizeX || ly < 0 || ly >= sizeY || lz < 0 || lz >= sizeZ) return 1;
    const idx = (ly * sizeX + lx) * sizeZ + lz;
    const cached = voxelCache[idx];
    if (cached !== 0) return cached;

    if (!isChunkReady(wx, wz)) {
      voxelCache[idx] = 1;
      return 1;
    }

    let pid = 1;
    try {
      probeVec.set(wx, wy, wz);
      if (hasStateId) {
        const sid = bot.world.getBlockStateId(probeVec);
        if (sid != null) {
          if (stateToPid.has(sid)) {
            pid = stateToPid.get(sid);
          } else {
            const def = bot.registry.blocksByStateId[sid];
            pid = def && def.name ? getPidForName(def.name) : 1;
            stateToPid.set(sid, pid);
          }
        }
      } else {
        const blk = bot.blockAt(probeVec, false);
        pid = blk && blk.name ? getPidForName(blk.name) : 1;
      }
    } catch {
      pid = 1;
    }
    voxelCache[idx] = pid;
    return pid;
  }

  // Nearby player AABBs rendered in bright red
  const playerBoxes = [];
  if (bot.entities) {
    for (const e of Object.values(bot.entities)) {
      if (e.type !== 'player' || !e.position || e.username === bot.username) continue;
      const p = e.position;
      if (snap.position.distanceTo(p) <= MAX_RENDER_DIST) {
        playerBoxes.push({
          minX: p.x - 0.3, maxX: p.x + 0.3,
          minY: p.y, maxY: p.y + 1.8,
          minZ: p.z - 0.3, maxZ: p.z + 0.3,
        });
      }
    }
  }

  const rowStride = 1 + W * 3;
  const raw = Buffer.alloc(H * rowStride);
  const maxSteps = Math.ceil(MAX_RENDER_DIST * 2.2);
  const fogStart = MAX_RENDER_DIST * 0.45;
  const fogSpan = MAX_RENDER_DIST * 0.55;

  for (let py = 0; py < H; py++) {
    const rowOff = py * rowStride;
    raw[rowOff] = 0; // PNG filter: None
    const ndcY = (1 - ((py + 0.5) / H) * 2) * fovScale;

    for (let px = 0; px < W; px++) {
      const ndcX = (((px + 0.5) / W) * 2 - 1) * aspect * fovScale;
      let dx = fx + rx * ndcX + ux * ndcY;
      let dy = fy + uy * ndcY;
      let dz = fz + rz * ndcX + uz * ndcY;
      const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      dx *= invLen;
      dy *= invLen;
      dz *= invLen;

      // Nearest player box check
      let playerDist = Infinity;
      for (let i = 0; i < playerBoxes.length; i++) {
        const d = rayBoxDist(eyeX, eyeY, eyeZ, dx, dy, dz, playerBoxes[i]);
        if (d < playerDist) playerDist = d;
      }

      // 3D DDA traversal
      let x = bx;
      let y = by;
      let z = bz;
      const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
      const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
      const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
      const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
      const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
      const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;
      let tMaxX = stepX > 0 ? (x + 1 - eyeX) / dx : stepX < 0 ? (eyeX - x) / -dx : Infinity;
      let tMaxY = stepY > 0 ? (y + 1 - eyeY) / dy : stepY < 0 ? (eyeY - y) / -dy : Infinity;
      let tMaxZ = stepZ > 0 ? (z + 1 - eyeZ) / dz : stepZ < 0 ? (eyeZ - z) / -dz : Infinity;

      let outR = 0;
      let outG = 0;
      let outB = 0;
      let trans = 1.0;
      let prevPid = 1;
      let tHit = 0;
      let axis = 1;

      for (let step = 0; step < maxSteps; step++) {
        if (tMaxX < tMaxY) {
          if (tMaxX < tMaxZ) {
            tHit = tMaxX;
            x += stepX;
            tMaxX += tDeltaX;
            axis = 0;
          } else {
            tHit = tMaxZ;
            z += stepZ;
            tMaxZ += tDeltaZ;
            axis = 2;
          }
        } else if (tMaxY < tMaxZ) {
          tHit = tMaxY;
          y += stepY;
          tMaxY += tDeltaY;
          axis = 1;
        } else {
          tHit = tMaxZ;
          z += stepZ;
          tMaxZ += tDeltaZ;
          axis = 2;
        }

        if (tHit > MAX_RENDER_DIST) break;

        if (playerDist < tHit) {
          outR += 255 * trans;
          outG += 68 * trans;
          outB += 86 * trans;
          trans = 0;
          break;
        }

        const pid = sampleVoxel(x, y, z);
        if (pid === 1) {
          prevPid = 1;
          continue;
        }

        const info = palette[pid];
        if (info.alpha < 1 && pid === prevPid) continue; // skip internal water/glass faces
        prevPid = pid;

        let cr = info.rgb[0];
        let cg = info.rgb[1];
        let cb = info.rgb[2];

        const fxHit = Math.min(Math.max(eyeX + dx * tHit - x, 0), 1);
        const fyHit = Math.min(Math.max(eyeY + dy * tHit - y, 0), 1);
        const fzHit = Math.min(Math.max(eyeZ + dz * tHit - z, 0), 1);

        if (info.grass && ((axis === 1 && stepY < 0) || (axis !== 1 && fyHit > 0.8))) {
          cr = 92;
          cg = 166;
          cb = 62;
        }

        let shade = 1.0;
        if (!info.emit) {
          if (axis === 1) shade = stepY < 0 ? 1.0 : 0.54;
          else if (axis === 2) shade = 0.82;
          else shade = 0.68;

          // Subtle block edge outline for depth
          const onEdge =
            axis === 0
              ? fyHit < 0.045 || fyHit > 0.955 || fzHit < 0.045 || fzHit > 0.955
              : axis === 1
                ? fxHit < 0.045 || fxHit > 0.955 || fzHit < 0.045 || fzHit > 0.955
                : fxHit < 0.045 || fxHit > 0.955 || fyHit < 0.045 || fyHit > 0.955;
          if (onEdge) shade *= 0.85;
        }

        cr *= shade;
        cg *= shade;
        cb *= shade;

        const fog = tHit > fogStart ? Math.min(1, (tHit - fogStart) / fogSpan) : 0;
        if (fog > 0) {
          cr = cr * (1 - fog) + sky.horizon[0] * fog;
          cg = cg * (1 - fog) + sky.horizon[1] * fog;
          cb = cb * (1 - fog) + sky.horizon[2] * fog;
        }

        outR += cr * info.alpha * trans;
        outG += cg * info.alpha * trans;
        outB += cb * info.alpha * trans;
        trans *= 1 - info.alpha;
        if (trans < 0.06) {
          trans = 0;
          break;
        }
      }

      if (trans > 0) {
        if (playerDist <= MAX_RENDER_DIST) {
          outR += 255 * trans;
          outG += 68 * trans;
          outB += 86 * trans;
        } else {
          const grad = Math.min(1, Math.max(0, dy * 1.4));
          const sr = sky.horizon[0] * (1 - grad) + sky.top[0] * grad;
          const sg = sky.horizon[1] * (1 - grad) + sky.top[1] * grad;
          const sb = sky.horizon[2] * (1 - grad) + sky.top[2] * grad;
          outR += sr * trans;
          outG += sg * trans;
          outB += sb * trans;
        }
      }

      const off = rowOff + 1 + px * 3;
      raw[off] = clampByte(outR);
      raw[off + 1] = clampByte(outG);
      raw[off + 2] = clampByte(outB);
    }
  }

  // Center crosshair
  const cx = (W >> 1);
  const cy = (H >> 1);
  for (let d = -4; d <= 4; d++) {
    const p1 = cy * rowStride + 1 + (cx + d) * 3;
    raw[p1] = 255 - raw[p1]; raw[p1 + 1] = 255 - raw[p1 + 1]; raw[p1 + 2] = 255 - raw[p1 + 2];
    if (d !== 0) {
      const p2 = (cy + d) * rowStride + 1 + cx * 3;
      raw[p2] = 255 - raw[p2]; raw[p2 + 1] = 255 - raw[p2 + 1]; raw[p2 + 2] = 255 - raw[p2 + 2];
    }
  }

  const png = encodePngRgb(W, H, raw);
  const ms = Date.now() - t0;
  console.log(`POV rendered (${W}x${H}, ${png.length} bytes) in ${ms} ms`);
  return { png, ms };
}

function takeSnapshot(bot) {
  const pos = bot.entity.position.clone();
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
    nearby: getNearbyPlayers(bot, pos),
  };
}

async function sendStatusReport(bot, snap, replyTarget) {
  const pos = snap.position;
  const coordsText = `X: \`${pos.x.toFixed(1)}\`  Y: \`${pos.y.toFixed(1)}\`  Z: \`${pos.z.toFixed(1)}\``;
  const nearbyText =
    snap.nearby.length > 0
      ? snap.nearby.slice(0, 6).map((p) => `${p.name} (${p.dist.toFixed(0)}m)`).join(', ')
      : 'None within 96m';

  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle(`Status - ${snap.username}`)
    .addFields(
      { name: 'Coordinates', value: coordsText, inline: false },
      { name: 'Dimension', value: snap.dimension, inline: true },
      { name: 'Health / Food', value: `${snap.hp} HP | ${snap.food} Food`, inline: true },
      { name: 'Facing', value: facingLabel(snap.yaw), inline: true },
      { name: 'Nearby Players', value: nearbyText, inline: false }
    )
    .setTimestamp();

  if (isRendering) {
    embed.setFooter({ text: 'Another POV render is in progress.' });
    return replyTarget.send({ embeds: [embed] });
  }

  isRendering = true;
  try {
    const { png, ms } = renderPovPng(bot, snap);
    const attachment = new AttachmentBuilder(png, { name: 'pov.png' });
    embed.setImage('attachment://pov.png');
    embed.setFooter({ text: `${SHOT_WIDTH}x${SHOT_HEIGHT} POV • ${ms} ms` });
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
  let latestSnap = null;

  bot.once('spawn', async () => {
    if (activeBot !== bot || spawnHandled) return;
    spawnHandled = true;
    isConnecting = false;
    latestSnap = takeSnapshot(bot);

    if (peekMode) {
      // Wait briefly for the spawn chunk (abort early if server kicks)
      const deadline = Date.now() + CHUNK_WAIT_MS;
      while (!disconnected && Date.now() < deadline) {
        const cx = Math.floor(latestSnap.position.x) >> 4;
        const cz = Math.floor(latestSnap.position.z) >> 4;
        try {
          if (bot.world?.getColumn(cx, cz)) break;
        } catch {}
        await sleep(80);
      }
      if (!disconnected && bot.entity) latestSnap = takeSnapshot(bot);
      await sendStatusReport(bot, latestSnap, lastCommandChannel);

      if (!disconnected && activeBot === bot) {
        cleanupBot(bot);
        try { bot.quit('Peek complete'); } catch { try { bot.end(); } catch {} }
        lastCommandChannel?.send('Peek complete - left the server.').catch(() => {});
      }
      return;
    }

    const pos = latestSnap.position;
    await lastCommandChannel.send(
      `Joined as **${latestSnap.username}** in **${latestSnap.dimension}** at \`X: ${pos.x.toFixed(1)}, Y: ${pos.y.toFixed(1)}, Z: ${pos.z.toFixed(1)}\`.`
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
  if (ALLOWED_USER_ID) {
    try {
      const user = await readyClient.users.fetch(ALLOWED_USER_ID);
      await user.send('Bot is online! Commands: `!join [id]`, `!status`, `!peek [id]`, `!leave`.');
    } catch (err) {
      console.error('Startup DM failed:', err.message);
    }
  } else if (ALLOWED_CHANNEL_ID) {
    try {
      const ch = await readyClient.channels.fetch(ALLOWED_CHANNEL_ID);
      if (ch && ch.isTextBased()) {
        await ch.send('Bot is online! Commands: `!join [id]`, `!status`, `!peek [id]`, `!leave`.');
      }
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

  if (cmd === '!join') {
    return connectMinecraftBot(message, parts[1] || DEFAULT_USERNAME, false);
  }
  if (cmd === '!peek') {
    return connectMinecraftBot(message, parts[1] || DEFAULT_USERNAME, true);
  }
  if (cmd === '!leave') {
    if (!activeBot && !isConnecting) return message.reply('Bot is not connected right now.');
    const botToClose = activeBot;
    cleanupBot(botToClose);
    try { botToClose?.quit('Left via Discord !leave'); } catch { try { botToClose?.end(); } catch {} }
    return message.reply('Left the Minecraft server.');
  }
  if (cmd === '!status') {
    if (!activeBot || !activeBot.entity) {
      return message.reply(isConnecting ? 'Still spawning. Try `!status` in a moment.' : 'Bot is offline. Send `!join` first.');
    }
    return sendStatusReport(activeBot, takeSnapshot(activeBot), message.channel);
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
