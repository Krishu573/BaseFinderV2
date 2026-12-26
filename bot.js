require('dotenv').config();

// Stub optional native 'canvas' when omitted in Docker (Chromium renders WebGL instead)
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
            fillRect() {}, clearRect() {}, fillText() {},
            measureText: () => ({ width: 0 }), drawImage() {},
            save() {}, restore() {}, translate() {}, scale() {}, rotate() {},
            beginPath() {}, closePath() {}, arc() {}, fill() {}, stroke() {},
          }),
          toBuffer: () => Buffer.alloc(0),
          toDataURL: () => '',
        }),
        createImageData: () => ({ data: new Uint8ClampedArray(0), width: 0, height: 0 }),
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
  Partials,
  Events,
  EmbedBuilder,
  AttachmentBuilder,
} = require('discord.js');

let mineflayerViewer;
try {
  mineflayerViewer = require('prismarine-viewer').mineflayer;
} catch {
  mineflayerViewer = require('prismarine-viewer/lib/mineflayer');
}

// Config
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

const VIEW_DISTANCE = Math.min(Math.max(Number(process.env.VIEW_DISTANCE) || 2, 2), 6);
const SCREENSHOT_WAIT_MS = Number(process.env.SCREENSHOT_WAIT_MS) || 1500;
const SHOT_WIDTH = Math.min(Math.max(Number(process.env.SHOT_WIDTH) || 480, 240), 1280);
const SHOT_HEIGHT = Math.min(Math.max(Number(process.env.SHOT_HEIGHT) || 270, 135), 720);
const SHOT_QUALITY = Math.min(Math.max(Number(process.env.SHOT_QUALITY) || 65, 30), 95);
const KEEP_BROWSER_WARM = String(process.env.KEEP_BROWSER_WARM || 'false').toLowerCase() === 'true';
const CHROMIUM_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

// Runtime state
let activeBot = null;
let viewerServerRef = null;
let pendingViewerClose = null;
let currentViewerPort = null;
let viewerReady = false;
let isConnecting = false;
let isCapturing = false;
let lastCommandChannel = null;

// Optional warm Chromium state
let warmBrowser = null;
let warmPage = null;
let warmPort = null;
let warmPageErrors = [];

// Keep-alive HTTP server (prevents Render 502s)
const app = express();
app.get('/', (req, res) => {
  res.status(200).json({
    ok: true,
    botConnected: Boolean(activeBot && activeBot.entity),
    viewerReady,
    warmBrowser: Boolean(warmBrowser && warmBrowser.isConnected()),
  });
});
app.get('/ping', (req, res) => res.status(200).send('pong'));
app.listen(PORT, '0.0.0.0', () => console.log(`Keep-alive server listening on 0.0.0.0:${PORT}`));

// Helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function waitForPort(port, timeoutMs = 4000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function attempt() {
      const socket = net.createConnection({ port, host: '127.0.0.1' });
      let done = false;
      const finish = (ok, err) => {
        if (done) return;
        done = true;
        socket.destroy();
        if (ok) return resolve();
        if (Date.now() - start >= timeoutMs) return reject(err || new Error('Viewer port timeout'));
        setTimeout(attempt, 60);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', (err) => finish(false, err));
      socket.setTimeout(500, () => finish(false, new Error('Port check timeout')));
    }
    attempt();
  });
}

function formatDimension(dim) {
  if (!dim) return 'Unknown';
  const clean = String(dim).replace(/^minecraft:/, '');
  const labels = { overworld: 'Overworld', the_nether: 'The Nether', the_end: 'The End' };
  return labels[clean] || clean;
}

function closeViewerObj(viewer) {
  if (!viewer) return;
  try {
    viewer.close();
  } catch (err) {
    console.error('Viewer close warning:', err.message);
  }
}

function flushPendingViewer() {
  if (pendingViewerClose) {
    const v = pendingViewerClose;
    pendingViewerClose = null;
    closeViewerObj(v);
  }
}

async function closeWarmBrowser() {
  const b = warmBrowser;
  warmBrowser = null;
  warmPage = null;
  warmPort = null;
  warmPageErrors = [];
  if (b) {
    await b.close().catch(() => {});
  }
}

function cleanupBot(targetBot, deferViewer = false) {
  if (!targetBot || activeBot === targetBot) {
    const v = (targetBot && targetBot.viewer) || viewerServerRef;
    viewerServerRef = null;
    currentViewerPort = null;
    viewerReady = false;
    activeBot = null;
    isConnecting = false;
    if (deferViewer && isCapturing && v) {
      pendingViewerClose = v;
    } else {
      closeViewerObj(v);
    }
    if (warmPage && !isCapturing) {
      warmPort = null;
      warmPage.goto('about:blank').catch(() => {});
    }
  }
}

function launchBrowser() {
  return puppeteer.launch({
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
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-translate',
      '--mute-audio',
      '--js-flags=--max-old-space-size=192',
    ],
  });
}

function attachPageListeners(page, errorBucket) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log('[viewer error]', msg.text());
  });
  page.on('pageerror', (err) => {
    console.error('[viewer pageerror]', err.message);
    errorBucket.push(err.message);
  });
  page.on('requestfailed', (req) => {
    console.error('[viewer requestfailed]', req.url(), req.failure()?.errorText);
  });
}

async function waitAndCaptureJpeg(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  const jpgBuffer = await page.screenshot({
    type: 'jpeg',
    quality: SHOT_QUALITY,
    timeout: 15000,
  });
  const buf = Buffer.isBuffer(jpgBuffer) ? jpgBuffer : Buffer.from(jpgBuffer);
  console.log('Captured POV JPEG bytes:', buf.length);
  return buf;
}

async function capturePovScreenshot(viewerPort) {
  const url = `http://127.0.0.1:${viewerPort}`;
  const t0 = Date.now();

  if (KEEP_BROWSER_WARM) {
    try {
      if (!warmBrowser || !warmBrowser.isConnected()) {
        await closeWarmBrowser();
        warmBrowser = await launchBrowser();
      }
      if (!warmPage || warmPage.isClosed()) {
        warmPage = await warmBrowser.newPage();
        warmPage.setDefaultTimeout(15000);
        await warmPage.setViewport({ width: SHOT_WIDTH, height: SHOT_HEIGHT, deviceScaleFactor: 1 });
        warmPageErrors = [];
        attachPageListeners(warmPage, warmPageErrors);
        warmPort = null;
      }

      warmPageErrors.length = 0;
      if (warmPort !== viewerPort) {
        await warmPage.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await warmPage.waitForSelector('canvas', { timeout: 12000 });
        await sleep(SCREENSHOT_WAIT_MS);
        warmPort = viewerPort;
      } else {
        await sleep(250);
      }

      const buf = await waitAndCaptureJpeg(warmPage);
      console.log(`POV captured (warm) in ${Date.now() - t0} ms`);
      return buf;
    } catch (err) {
      const detail = warmPageErrors.length ? `${err.message} | viewer: ${warmPageErrors[0]}` : err.message;
      await closeWarmBrowser();
      throw new Error(detail);
    }
  }

  let browser;
  const pageErrors = [];
  try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.setViewport({ width: SHOT_WIDTH, height: SHOT_HEIGHT, deviceScaleFactor: 1 });
    attachPageListeners(page, pageErrors);

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('canvas', { timeout: 12000 });
    await sleep(SCREENSHOT_WAIT_MS);

    const buf = await waitAndCaptureJpeg(page);
    console.log(`POV captured in ${Date.now() - t0} ms`);
    return buf;
  } catch (err) {
    if (pageErrors.length) throw new Error(`${err.message} | viewer: ${pageErrors[0]}`);
    throw err;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function startViewer(bot) {
  const viewerPort = await getFreePort();
  mineflayerViewer(bot, { port: viewerPort, firstPerson: true, viewDistance: VIEW_DISTANCE });
  viewerServerRef = bot.viewer;
  currentViewerPort = viewerPort;
  await waitForPort(viewerPort, 4000);
  if (activeBot === bot) viewerReady = true;
  return viewerPort;
}

async function sendStatusReport(botSnapshot, replyTarget) {
  const pos = botSnapshot.position;
  const coordsText = `X: \`${pos.x.toFixed(1)}\`  Y: \`${pos.y.toFixed(1)}\`  Z: \`${pos.z.toFixed(1)}\``;

  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle(`Status - ${botSnapshot.username}`)
    .addFields(
      { name: 'Coordinates', value: coordsText, inline: false },
      { name: 'Dimension', value: botSnapshot.dimension, inline: true },
      { name: 'Health / Food', value: `${botSnapshot.hp} HP | ${botSnapshot.food} Food`, inline: true }
    )
    .setFooter({ text: 'Capturing POV screenshot...' })
    .setTimestamp();

  // Send coordinates and dimension immediately before Chromium runs
  const statusMsg = await replyTarget.send({ embeds: [embed] });

  if (!botSnapshot.viewerPort) {
    embed.setFooter({ text: 'POV viewer is not ready yet - screenshot skipped.' });
    await statusMsg.edit({ embeds: [embed] }).catch(() => {});
    return;
  }

  if (isCapturing) {
    embed.setFooter({ text: 'Another screenshot is already running.' });
    await statusMsg.edit({ embeds: [embed] }).catch(() => {});
    return;
  }

  isCapturing = true;
  try {
    const jpgBuffer = await capturePovScreenshot(botSnapshot.viewerPort);
    const attachment = new AttachmentBuilder(jpgBuffer, { name: 'pov.jpg' });
    embed.setImage('attachment://pov.jpg');
    embed.setFooter({ text: `${SHOT_WIDTH}x${SHOT_HEIGHT} JPEG` });
    await statusMsg.edit({ embeds: [embed], files: [attachment] });
  } catch (err) {
    console.error('Screenshot error:', err);
    embed.setFooter({ text: `Screenshot failed: ${err.message.slice(0, 140)}` });
    await statusMsg.edit({ embeds: [embed] }).catch(() => {});
  } finally {
    isCapturing = false;
    flushPendingViewer();
    if (!activeBot && warmPage) {
      warmPort = null;
      warmPage.goto('about:blank').catch(() => {});
    }
  }
}

function makeSnapshot(bot) {
  return {
    username: bot.username,
    position: bot.entity.position.clone(),
    dimension: formatDimension(bot.game?.dimension),
    hp: bot.health != null ? bot.health.toFixed(1) : '?',
    food: bot.food != null ? bot.food : '?',
    viewerPort: viewerReady ? currentViewerPort : null,
  };
}

function isAuthorized(message) {
  if (message.author.bot) return false;
  if (ALLOWED_USER_ID && message.author.id !== ALLOWED_USER_ID) return false;
  if (ALLOWED_CHANNEL_ID && message.channel.id !== ALLOWED_CHANNEL_ID) return false;
  return true;
}

// Shared connector for !join and !peek
async function connectMinecraftBot(message, username, peekMode) {
  if (activeBot || isConnecting) {
    return message.reply('Already connected or connecting. Send `!leave` first.');
  }
  if (isCapturing) {
    return message.reply('Finishing a screenshot right now. Try again in a moment.');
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
      ? `Peeking \`${DEFAULT_HOST}:${DEFAULT_PORT}\` as **${username}** (auto-leave after screenshot)...`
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
    console.error('Failed to create bot:', err.message);
    return message.reply(`Failed to start connection: \`${err.message}\``);
  }

  activeBot = bot;
  let spawnHandled = false;

  bot.once('spawn', async () => {
    if (activeBot !== bot || spawnHandled) return;
    spawnHandled = true;
    isConnecting = false;

    let viewerPort = null;
    try {
      viewerPort = await startViewer(bot);
    } catch (err) {
      console.error('Viewer startup error:', err);
      lastCommandChannel?.send(`Joined as **${bot.username}**, but the POV viewer failed: \`${err.message}\``).catch(() => {});
    }

    if (peekMode) {
      const snap = {
        username: bot.username,
        position: bot.entity.position.clone(),
        dimension: formatDimension(bot.game?.dimension),
        hp: bot.health != null ? bot.health.toFixed(1) : '?',
        food: bot.food != null ? bot.food : '?',
        viewerPort,
      };
      await sendStatusReport(snap, lastCommandChannel);
      if (activeBot === bot) {
        cleanupBot(bot, false);
        try {
          bot.quit('Peek complete');
        } catch {
          try { bot.end(); } catch {}
        }
        lastCommandChannel?.send('Peek complete - left the server.').catch(() => {});
      }
      return;
    }

    if (activeBot === bot && bot.entity) {
      const pos = bot.entity.position;
      const dim = formatDimension(bot.game?.dimension);
      await lastCommandChannel.send(
        `Joined as **${bot.username}** in **${dim}** at \`X: ${pos.x.toFixed(1)}, Y: ${pos.y.toFixed(1)}, Z: ${pos.z.toFixed(1)}\`.`
      ).catch(() => {});
    }
  });

  bot.on('kicked', (reason) => {
    if (activeBot !== bot) return;
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    console.warn('Bot kicked:', text);
    cleanupBot(bot, true);
    lastCommandChannel?.send(`Kicked from server: \`${text.slice(0, 300)}\``).catch(() => {});
  });

  bot.on('error', (err) => {
    if (activeBot !== bot) return;
    console.error('Minecraft bot error:', err.message);
    lastCommandChannel?.send(`Connection error: \`${err.message}\``).catch(() => {});
  });

  bot.on('end', (reason) => {
    if (activeBot !== bot) return;
    console.log('Bot disconnected:', reason);
    cleanupBot(bot, true);
    lastCommandChannel?.send(`Disconnected from server (\`${reason || 'unknown'}\`).`).catch(() => {});
  });
}

// Discord client (supports server channels and DMs)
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
    cleanupBot(botToClose, false);
    try {
      botToClose?.quit('Left via Discord !leave');
    } catch {
      try { botToClose?.end(); } catch {}
    }
    return message.reply('Left the Minecraft server.');
  }

  if (cmd === '!status') {
    if (!activeBot || !activeBot.entity) {
      return message.reply(isConnecting ? 'Still spawning. Try `!status` in a moment.' : 'Bot is offline. Send `!join` first.');
    }
    return sendStatusReport(makeSnapshot(activeBot), message.channel);
  }
});

// Process safety
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
process.on('SIGTERM', async () => {
  cleanupBot(activeBot, false);
  await closeWarmBrowser();
  discord.destroy();
  process.exit(0);
});

discord.login(DISCORD_TOKEN).catch((err) => {
  console.error('Discord login failed (check DISCORD_TOKEN and intents):', err.message);
  process.exit(1);
});
// === END OF bot.js ===
