// ═══════════════════════════════════════════════════════════════════
//  Lords Bot Account Rotator — Discord Bot (Production)
//  Runs ALL accounts in back-to-back batches of 10
//  Each batch runs 15–20 min, then next batch starts immediately
//  Checks Lords Bot !status before each batch
//  Full cycle repeats 24/7
//
//  Production features:
//    • File logging with daily rotation
//    • Persistent account stats (survives restarts)
//    • Graceful shutdown (stops running accounts)
//    • Auto-reconnect on Discord disconnection
//    • Retry logic for failed messages
//    • PM2 ready
// ═══════════════════════════════════════════════════════════════════

const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');

// ── Load config ──────────────────────────────────────────────────
const configPath = path.join(__dirname, 'config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const LOGS_DIR = path.join(__dirname, 'logs');
const STATE_FILE = path.join(__dirname, 'state.json');

// Ensure logs directory exists
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

// ── State ────────────────────────────────────────────────────────
let accountStats = new Map();            // account → { totalRuns, lastRun }
let currentlyRunning = [];               // accounts running right now
let paused = false;
let cycleCount = 0;
let batchNumber = 0;
let totalBatches = 0;
let botStartTime = Date.now();
let currentStatus = 'Starting…';
let abortController = null;
let isShuttingDown = false;
let targetChannel = null;

// Build a Set of our account names (lowercase) for fast lookup
const ourAccounts = new Set(config.accounts.map(a => a.toLowerCase()));

totalBatches = Math.ceil(config.accounts.length / config.batchSize);

// ── Logging (Console + File) ─────────────────────────────────────
function getLogFileName() {
  const d = new Date();
  const date = d.toISOString().split('T')[0]; // YYYY-MM-DD
  return path.join(LOGS_DIR, `bot-${date}.log`);
}

function timestamp() {
  return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
}

function log(msg) {
  const line = `[${timestamp()}]  ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(getLogFileName(), line + '\n');
  } catch (_) { /* ignore write errors */ }
}

// ── Persistent State ─────────────────────────────────────────────
function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      cycleCount = data.cycleCount || 0;

      // Load account stats
      if (data.accounts) {
        for (const [acc, stats] of Object.entries(data.accounts)) {
          if (ourAccounts.has(acc.toLowerCase()) || config.accounts.includes(acc)) {
            accountStats.set(acc, stats);
          }
        }
      }
      log(`✔  Loaded saved state: ${cycleCount} previous cycles`);
    }
  } catch (err) {
    log(`⚠  Could not load state: ${err.message}`);
  }

  // Make sure every account has a stats entry
  config.accounts.forEach(acc => {
    if (!accountStats.has(acc)) {
      accountStats.set(acc, { lastRun: 0, totalRuns: 0 });
    }
  });
}

function saveState() {
  try {
    const data = {
      cycleCount,
      savedAt: new Date().toISOString(),
      accounts: Object.fromEntries(accountStats),
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    log(`⚠  Could not save state: ${err.message}`);
  }
}

// Auto-save state every 5 minutes
setInterval(saveState, 5 * 60 * 1000);

// ── Helpers ──────────────────────────────────────────────────────
function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function msToReadable(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || parts.length === 0) parts.push(`${s}s`);
  return parts.join(' ');
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Cancellable sleep
function sleep(ms) {
  return new Promise((resolve, reject) => {
    abortController = { cancelled: false, timer: null };
    const ctrl = abortController;
    ctrl.timer = setTimeout(() => {
      if (!ctrl.cancelled) resolve();
    }, ms);
    ctrl.reject = () => {
      ctrl.cancelled = true;
      clearTimeout(ctrl.timer);
      reject(new Error('CANCELLED'));
    };
  });
}

function cancelSleep() {
  if (abortController && !abortController.cancelled) {
    abortController.reject();
  }
}

function msgDelay(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ── Send with retry ──────────────────────────────────────────────
async function safeSend(channel, text, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await channel.send(text);
      return true;
    } catch (err) {
      log(`  ⚠  Send failed (attempt ${attempt}/${retries}): ${err.message}`);
      if (attempt < retries) {
        await msgDelay(3000 * attempt); // exponential-ish backoff
      }
    }
  }
  return false;
}

// ── Check Lords Bot !status ──────────────────────────────────────
async function checkRunningAccounts(channel) {
  return new Promise(async (resolve) => {
    let collectedText = '';

    const timeout = setTimeout(() => {
      client.removeListener('messageCreate', handler);
      const found = parseOnlineAccounts(collectedText);
      log(`  ⚠  !status response timed out (15s) — found ${found.length} of our accounts online`);
      resolve(found);
    }, 15000);

    const handler = (msg) => {
      if (msg.channel.id !== channel.id) return;
      if (!msg.author.bot) return;

      const msgText = [
        msg.content || '',
        ...msg.embeds.map(e => [
          e.title || '',
          e.description || '',
          ...(e.fields || []).map(f => `${f.name} ${f.value}`)
        ].join('\n'))
      ].join('\n');

      collectedText += '\n' + msgText;

      if (collectedText.includes('-- Offline --')) {
        clearTimeout(timeout);
        client.removeListener('messageCreate', handler);
        const found = parseOnlineAccounts(collectedText);
        resolve(found);
      }
    };

    client.on('messageCreate', handler);

    const sent = await safeSend(channel, '!status', 2);
    if (sent) {
      log('  📡  Sent !status to check running accounts');
    } else {
      clearTimeout(timeout);
      client.removeListener('messageCreate', handler);
      log('  ⚠  Could not send !status after retries');
      resolve([]);
    }
  });
}

function parseOnlineAccounts(fullText) {
  const onlineMatch = fullText.split('-- Online --');
  if (onlineMatch.length < 2) return [];

  let onlineSection = onlineMatch[1];
  const offlineIdx = onlineSection.indexOf('-- Offline --');
  if (offlineIdx !== -1) {
    onlineSection = onlineSection.substring(0, offlineIdx);
  }

  const found = config.accounts.filter(acc =>
    onlineSection.toLowerCase().includes(acc.toLowerCase())
  );
  return found;
}

// ── Stop specific accounts ───────────────────────────────────────
async function stopAccounts(channel, accounts) {
  for (const acc of accounts) {
    await safeSend(channel, `/stop ${acc}`);
    log(`  ⏹  /stop ${acc}`);
    await msgDelay(2000);
  }
}

// ── Discord client ───────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// ── Core rotation loop ──────────────────────────────────────────
async function rotationLoop(channel) {
  while (!isShuttingDown) {
    while (paused && !isShuttingDown) {
      currentStatus = '⏸️ Paused';
      await msgDelay(2000);
    }

    if (isShuttingDown) break;

    cycleCount++;
    saveState();

    const shuffled = shuffle(config.accounts);
    const batches = [];
    for (let i = 0; i < shuffled.length; i += config.batchSize) {
      batches.push(shuffled.slice(i, i + config.batchSize));
    }

    log(`\n${'═'.repeat(60)}`);
    log(`  CYCLE #${cycleCount} — ${batches.length} batches of up to ${config.batchSize}`);
    log(`${'═'.repeat(60)}`);

    for (let b = 0; b < batches.length; b++) {
      if (isShuttingDown) break;

      while (paused && !isShuttingDown) {
        currentStatus = '⏸️ Paused';
        await msgDelay(2000);
      }

      if (isShuttingDown) break;

      const batch = batches[b];
      batchNumber = b + 1;

      // ── CHECK status ──
      log(`\n  ┌─ Batch ${batchNumber}/${batches.length}`);
      currentStatus = `📡 Cycle #${cycleCount} — Batch ${batchNumber}/${batches.length} — Checking status`;

      const alreadyRunning = await checkRunningAccounts(channel);

      if (alreadyRunning.length > 0) {
        log(`  │  Found ${alreadyRunning.length} of our accounts still running: ${alreadyRunning.join(', ')}`);
        log(`  │  Stopping them first…`);
        await stopAccounts(channel, alreadyRunning);
        await msgDelay(3000);
      } else {
        log(`  │  No accounts from our list currently running ✔`);
      }

      if (isShuttingDown) break;

      // ── START batch ──
      log(`  │  Starting ${batch.length} accounts`);
      currentStatus = `▶️ Cycle #${cycleCount} — Batch ${batchNumber}/${batches.length} — Starting`;
      currentlyRunning = [...batch];

      for (const acc of batch) {
        if (isShuttingDown) break;
        const sent = await safeSend(channel, `/start ${acc}`);
        if (sent) {
          log(`  │  ▶  /start ${acc}`);
          accountStats.get(acc).lastRun = Date.now();
          accountStats.get(acc).totalRuns++;
        }
        await msgDelay(2000);
      }

      saveState();

      if (isShuttingDown) break;

      // ── WAIT run time ──
      const runMinutes = randomInt(config.runTimeMinMinutes, config.runTimeMaxMinutes);
      const runMs = runMinutes * 60 * 1000;
      log(`  │  ⏱  Running for ${runMinutes} minutes…`);
      currentStatus = `⏱ Cycle #${cycleCount} — Batch ${batchNumber}/${batches.length} — Running (${runMinutes} min)`;

      try {
        await sleep(runMs);
      } catch (e) {
        if (e.message === 'CANCELLED') {
          log(`  │  ⚠  Sleep cancelled`);
        }
      }

      if (isShuttingDown) break;

      // ── STOP batch ──
      log(`  │  Stopping ${currentlyRunning.length} accounts`);
      currentStatus = `⏹ Cycle #${cycleCount} — Batch ${batchNumber}/${batches.length} — Stopping`;

      await stopAccounts(channel, currentlyRunning);
      currentlyRunning = [];
      log(`  └─ Batch ${batchNumber} complete\n`);

      saveState();
      await msgDelay(5000);
    }

    if (!isShuttingDown) {
      log(`\n  ✔ Cycle #${cycleCount} complete — all ${config.accounts.length} accounts have run`);
      log(`  🔄 Starting next cycle immediately…\n`);
      currentStatus = `✔ Cycle #${cycleCount} done — starting next cycle`;
      saveState();
      await msgDelay(10000);
    }
  }
}

// ── Graceful shutdown ────────────────────────────────────────────
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  log(`\n⚠  Received ${signal} — shutting down gracefully…`);
  cancelSleep();

  // Stop any currently running accounts
  if (currentlyRunning.length > 0 && targetChannel) {
    log(`  Stopping ${currentlyRunning.length} running accounts before exit…`);
    for (const acc of currentlyRunning) {
      try {
        await targetChannel.send(`/stop ${acc}`);
        log(`  ⏹  /stop ${acc}`);
      } catch (_) {}
      await msgDelay(1500);
    }
    currentlyRunning = [];
  }

  saveState();
  log('✔  State saved. Goodbye!');

  // Give a moment for final messages to send
  await msgDelay(2000);
  client.destroy();
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// ── Bot ready ────────────────────────────────────────────────────
client.on('ready', async () => {
  log(`✔  Bot online as ${client.user.tag}`);

  targetChannel = await client.channels.fetch(config.channelId).catch(() => null);
  if (!targetChannel) {
    log('✖  Could not find the configured channel! Check your channelId in config.json.');
    process.exit(1);
  }

  log(`✔  Target channel: #${targetChannel.name}`);
  log(`✔  Loaded ${config.accounts.length} accounts, batch size ${config.batchSize}`);
  log(`✔  ${totalBatches} batches per cycle`);
  log(`✔  Run time per batch: ${config.runTimeMinMinutes}–${config.runTimeMaxMinutes} min`);
  log(`✔  Estimated cycle time: ${totalBatches * config.runTimeMinMinutes}–${totalBatches * config.runTimeMaxMinutes} min`);
  log('');

  rotationLoop(targetChannel).catch(err => {
    log(`✖  Rotation loop crashed: ${err.message}`);
    log(`   Stack: ${err.stack}`);
    log('   Restarting in 30 seconds…');
    setTimeout(() => rotationLoop(targetChannel), 30000);
  });
});

// ── Auto-reconnect ───────────────────────────────────────────────
client.on('shardDisconnect', (event, id) => {
  log(`⚠  Shard ${id} disconnected (code ${event.code}). Discord.js will auto-reconnect.`);
});

client.on('shardReconnecting', (id) => {
  log(`🔄  Shard ${id} reconnecting…`);
});

client.on('shardResume', (id) => {
  log(`✔  Shard ${id} resumed.`);
});

// ── User commands ────────────────────────────────────────────────
client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;

  const content = msg.content.trim().toLowerCase();

  // ─── !rstatus ───
  if (content === '!rstatus') {
    const uptime = msToReadable(Date.now() - botStartTime);
    const running = currentlyRunning.length
      ? currentlyRunning.join(', ')
      : 'None';

    const embed = new EmbedBuilder()
      .setTitle('🤖 Lords Rotator — Status')
      .setColor(paused ? 0xff4444 : 0x44ff44)
      .addFields(
        { name: '📊 State', value: currentStatus, inline: true },
        { name: '🔄 Full Cycles', value: `${cycleCount}`, inline: true },
        { name: '⏱ Uptime', value: uptime, inline: true },
        { name: '🎮 Currently Running', value: running },
        { name: '📦 Batch', value: `${batchNumber}/${totalBatches}`, inline: true },
        { name: '👥 Total Accounts', value: `${config.accounts.length}`, inline: true },
      )
      .setFooter({ text: 'Lords Bot Account Rotator' })
      .setTimestamp();

    msg.reply({ embeds: [embed] });
    return;
  }

  // ─── !rpause ───
  if (content === '!rpause') {
    if (paused) {
      msg.reply('⏸️ Already paused.');
      return;
    }
    paused = true;
    cancelSleep();
    msg.reply('⏸️ Rotation **paused**. Current batch will stop, then pause.\nUse `!rresume` to continue.');
    log('⏸  Rotation paused by user.');
    return;
  }

  // ─── !rresume ───
  if (content === '!rresume') {
    if (!paused) {
      msg.reply('▶️ Already running.');
      return;
    }
    paused = false;
    msg.reply('▶️ Rotation **resumed**!');
    log('▶  Rotation resumed by user.');
    return;
  }

  // ─── !rforce ───
  if (content === '!rforce') {
    cancelSleep();
    msg.reply('⚡ Skipping current wait — moving to next step immediately.');
    log('⚡ Force-skipped by user.');
    return;
  }

  // ─── !raccounts ───
  if (content === '!raccounts') {
    const sorted = [...accountStats.entries()]
      .sort((a, b) => b[1].totalRuns - a[1].totalRuns);

    let table = '```\n';
    table += 'Account'.padEnd(25) + 'Runs'.padEnd(8) + 'Last Run\n';
    table += '─'.repeat(55) + '\n';
    for (const [acc, stats] of sorted) {
      const lastRun = stats.lastRun
        ? new Date(stats.lastRun).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
        : 'Never';
      table += acc.padEnd(25) + String(stats.totalRuns).padEnd(8) + lastRun + '\n';
    }
    table += '```';

    if (table.length > 1900) {
      const lines = table.split('\n');
      let chunk = '```\n';
      for (const line of lines) {
        if (line === '```') continue;
        if ((chunk + line + '\n```').length > 1900) {
          msg.channel.send(chunk + '```');
          chunk = '```\n';
        }
        chunk += line + '\n';
      }
      if (chunk.length > 5) msg.channel.send(chunk + '```');
    } else {
      msg.reply(table);
    }
    return;
  }

  // ─── !yell ───
  if (msg.content.trim().toLowerCase().startsWith('!yell ')) {
    const yellMsg = msg.content.trim().substring(6);
    if (yellMsg.length > 0) {
      await safeSend(msg.channel, yellMsg);
    }
    return;
  }

  // ─── !rhelp ───
  if (content === '!rhelp') {
    const embed = new EmbedBuilder()
      .setTitle('🤖 Lords Rotator — Commands')
      .setColor(0x5865f2)
      .setDescription(
        '`!rstatus`    — Current state, running accounts, batch info\n' +
        '`!rpause`     — Pause rotation (finishes stopping current batch)\n' +
        '`!rresume`    — Resume rotation\n' +
        '`!rforce`     — Skip current wait timer\n' +
        '`!raccounts`  — Run stats for all accounts\n' +
        '`!yell <msg>` — Bot sends your message as its own\n' +
        '`!rhelp`      — This message'
      )
      .setFooter({ text: 'Lords Bot Account Rotator' });

    msg.reply({ embeds: [embed] });
    return;
  }
});

// ── Error handling ───────────────────────────────────────────────
client.on('error', (err) => log(`Discord error: ${err.message}`));
process.on('unhandledRejection', (err) => {
  if (err && err.message === 'CANCELLED') return;
  log(`Unhandled rejection: ${err}`);
});
process.on('uncaughtException', (err) => {
  log(`Uncaught exception: ${err.message}`);
  log(`Stack: ${err.stack}`);
  saveState();
});

// ── Boot ─────────────────────────────────────────────────────────
log('═══════════════════════════════════════════════');
log('  Lords Rotator Bot — Starting (Production)');
log('═══════════════════════════════════════════════');
loadState();

client.login(config.botToken).catch((err) => {
  log(`✖  Failed to login: ${err.message}`);
  log('   Make sure your botToken in config.json is correct.');
  process.exit(1);
});
