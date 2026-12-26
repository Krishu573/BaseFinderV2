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

const VIEW_DISTANCE = Math.min(Math.max(Number(process.env.VIEW_DISTANCE) || 4, 2), 6);
const SCREENSHOT_WAIT_MS = Number(process.env.SCREENSHOT_WAIT_MS) || 5000;
const CHROMIUM_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

// Runtime state
let activeBot = null;
let currentViewerPort = null;
let viewerReady = false;
let isConnecting = false;
let isCapturing = false;
let lastCommandChannel = null;

// Keep-alive HTTP server (prevents Render 502s)
const app = express();
app.get('/', (req, res) => {
  res.status(200).json({ ok: true, botConnected: Boolean(activeBot && activeBot.entity), viewerReady });
});
app.get('/ping', (req, res) => res.status(200).send('pong'));
app.listen(PORT, '0.0.0.0', () => console.log(`Keep-alive server listening on 0.0.0.0:${PORT}`));

// Helpers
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
  const labels = { overworld: 'Overworld', the_nether: 'The Nether', the_end: 'The End' };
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
        '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        '--disable-gpu-sandbox', '--use-gl=angle', '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-first-run',
        '--no-zygote', '--disable-extensions', '--disable-background-networking',
        '--disable-sync', '--disable-translate', '--mute-audio',
      ],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 640, height: 360, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${viewerPort}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForSelector('canvas', { timeout: 15000 });
    await new Promise((r) => setTimeout(r, SCREENSHOT_WAIT_MS));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const pngBuffer = await page.screenshot({ type: 'png' });
    return Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

function isAuthorized(message) {
  if (message.author.bot) return false;
  if (ALLOWED_USER_ID && message.author.id !== ALLOWED_USER_ID) return false;
  if (ALLOWED_CHANNEL_ID && message.channel.id !== ALLOWED_CHANNEL_ID) return false;
  return true;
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
      await user.send('Bot is online! Send `!join` to connect.');
    } catch (err) {
      console.error('Startup DM failed:', err.message);
    }
  } else if (ALLOWED_CHANNEL_ID) {
    try {
      const ch = await readyClient.channels.fetch(ALLOWED_CHANNEL_ID);
      if (ch && ch.isTextBased()) {
        await ch.send('Bot is online! Send `!join` to connect.');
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

  // !join [username]
  if (cmd === '!join') {
    if (activeBot || isConnecting) return message.reply('Already connected or connecting. Send `!leave` first.');
    const username = parts[1] || DEFAULT_USERNAME;
    if (!DEFAULT_HOST) return message.reply('`MC_HOST` is not set in environment variables.');
    if (!username) return message.reply('Provide an ID (`!join YourID`) or set `MC_USERNAME`.');
    if (DEFAULT_AUTH === 'offline' && !/^[a-zA-Z0-9_]{3,16}$/.test(username)) {
      return message.reply('Invalid username format. Use 3-16 letters, numbers, or underscores.');
    }

    lastCommandChannel = message.channel;
    isConnecting = true;
    await message.reply(`Connecting to \`${DEFAULT_HOST}:${DEFAULT_PORT}\` as **${username}**...`);

    let bot;
    try {
      bot = mineflayer.createBot({
        host: DEFAULT_HOST,
        port: DEFAULT_PORT,
        username,
        version: DEFAULT_VERSION,
        auth: DEFAULT_AUTH,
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
      try {
        const viewerPort = await getFreePort();
        mineflayerViewer(bot, { port: viewerPort, firstPerson: true, viewDistance: VIEW_DISTANCE });
        currentViewerPort = viewerPort;
        setTimeout(() => { if (activeBot === bot) viewerReady = true; }, 600);
        const pos = bot.entity.position;
        const dim = formatDimension(bot.game?.dimension);
        await lastCommandChannel.send(
          `Joined as **${bot.username}** in **${dim}** at \`X: ${pos.x.toFixed(1)}, Y: ${pos.y.toFixed(1)}, Z: ${pos.z.toFixed(1)}\`.`
        );
      } catch (err) {
        console.error('Viewer startup error:', err);
        await lastCommandChannel.send(`Joined as **${bot.username}**, but the POV viewer failed: \`${err.message}\``);
      }
    });

    bot.on('kicked', (reason) => {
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
      if (activeBot !== bot) return;
      console.log('Bot disconnected:', reason);
      cleanupBot(bot);
      lastCommandChannel?.send(`Disconnected from server (\`${reason || 'unknown'}\`).`).catch(() => {});
    });
    return;
  }

  // !leave
  if (cmd === '!leave') {
    if (!activeBot && !isConnecting) return message.reply('Bot is not connected right now.');
    const botToClose = activeBot;
    cleanupBot(botToClose);
    try {
      botToClose?.quit('Left via Discord !leave');
    } catch {
      try { botToClose?.end(); } catch {}
    }
    return message.reply('Left the Minecraft server.');
  }

  // !status
  if (cmd === '!status') {
    if (!activeBot || !activeBot.entity) {
      return message.reply(isConnecting ? 'Still spawning. Wait a few seconds and try `!status` again.' : 'Bot is offline. Send `!join` first.');
    }
    if (isCapturing) return message.reply('A screenshot is already being captured. Give it a few seconds.');

    const statusMsg = await message.reply('Reading position and capturing POV screenshot...');
    const pos = activeBot.entity.position;
    const coordsText = `X: \`${pos.x.toFixed(1)}\`  Y: \`${pos.y.toFixed(1)}\`  Z: \`${pos.z.toFixed(1)}\``;
    const dimText = formatDimension(activeBot.game?.dimension);
    const hp = activeBot.health != null ? activeBot.health.toFixed(1) : '?';
    const food = activeBot.food != null ? activeBot.food : '?';

    const embed = new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle(`Status - ${activeBot.username}`)
      .addFields(
        { name: 'Coordinates', value: coordsText, inline: false },
        { name: 'Dimension', value: dimText, inline: true },
        { name: 'Health / Food', value: `${hp} HP | ${food} Food`, inline: true }
      )
      .setTimestamp();

    if (!viewerReady || !currentViewerPort) {
      embed.setFooter({ text: 'POV viewer is not ready yet - screenshot skipped.' });
      return statusMsg.edit({ content: null, embeds: [embed] });
    }

    isCapturing = true;
    try {
      const pngBuffer = await capturePovScreenshot(currentViewerPort);
      const attachment = new AttachmentBuilder(pngBuffer, { name: 'pov.png' });
      embed.setImage('attachment://pov.png');
      await statusMsg.edit({ content: null, embeds: [embed], files: [attachment] });
    } catch (err) {
      console.error('Screenshot error:', err);
      embed.setFooter({ text: `Screenshot failed: ${err.message.slice(0, 120)}` });
      await statusMsg.edit({ content: null, embeds: [embed] });
    } finally {
      isCapturing = false;
    }
  }
});

// Process safety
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
