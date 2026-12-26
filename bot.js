require('dotenv').config();

// Stub optional native 'canvas' when omitted in Docker (Chromium handles rendering)
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'canvas') {
    try {
      return originalLoad.apply(this, arguments);
    } catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') throw err;
      return {
        createCanvas: (w = 0, h = 0) => ({
          width: w,
          height: h,
          getContext: () => ({
            fillRect() {},
            clearRect() {},
            fillText() {},
            measureText: () => ({ width: 0 }),
            drawImage() {},
            save() {},
            restore() {},
            translate() {},
            scale() {},
            rotate() {},
            beginPath() {},
            closePath() {},
            arc() {},
            fill() {},
            stroke() {},
          }),
          toBuffer: () => Buffer.alloc(0),
          toDataURL: () => '',
        }),
        createImageData: () => ({
          data: new Uint8ClampedArray(0),
          width: 0,
          height: 0,
        }),
        Image: class {},
        Canvas: class {},
        loadImage: async () => ({}),
        registerFont: () => {},
      };
    }
  }
  return originalLoad.apply(this, arguments);
};

const net = require('net');
const express = require('express');
const mineflayer = require('mineflayer');
const puppeteer = require('puppeteer-core');
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  AttachmentBuilder,
} = require('discord.js');

let mineflayerViewer;
try {
  mineflayerViewer = require('prismarine-viewer').mineflayer;
} catch {
  mineflayerViewer = require('prismarine-viewer/lib/mineflayer');
}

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

const VIEW_DISTANCE = Math.min(Math.max(Number(process.env.VIEW_DISTANCE) || 4, 2), 6);
const SCREENSHOT_WAIT_MS = Number(process.env.SCREENSHOT_WAIT_MS) || 5000;
const CHROMIUM_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

// ---------- Runtime State ----------
let activeBot = null;
let currentViewerPort = null;
let viewerReady = false;
let isConnecting = false;
let isCapturing = false;
let lastCommandChannel = null;

// ---------- Keep-Alive HTTP Server (starts first to avoid Render 502s) ----------
const app = express();

app.get('/', (req, res) => {
  res.status(200).json({
    ok: true,
    botConnected: Boolean(activeBot && activeBot.entity),
    viewerReady,
  });
});

app.get('/ping', (req, res) => {
  res.status(200).send('pong');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Keep-alive server listening on 0.0.0.0:\${PORT}`);
});

// ---------- Helpers ----------
function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

function formatDimension(dim) {
  if (!dim) return 'Unknown';
  const clean = String(dim).replace(/^minecraft:/, '');
  const labels = {
    overworld: 'Overworld',
    the_nether: 'The Nether',
    the_end: 'The End',
  };
  return labels[clean] || clean;
}

function cleanupBot(targetBot) {
  if (targetBot && targetBot.viewer) {
    try {
      targetBot.viewer.close();
    } catch (err) {
      console.error('Viewer close warning:', err.message);
    }
  }
  if (!targetBot || activeBot === targetBot) {
    activeBot = null;
    currentViewerPort = null;
    viewerReady = false;
    isConnecting = false;
  }
}

async function capturePovScreenshot(viewerPort) {
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROMIUM_PATH,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu-sandbox',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--no-first-run',
        '--no-zygote',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-translate',
        '--mute-audio',
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 640, height: 360, deviceScaleFactor: 1 });

    // Use domcontentloaded because Socket.IO keeps an open connection (networkidle would hang)
    await page.goto(`
