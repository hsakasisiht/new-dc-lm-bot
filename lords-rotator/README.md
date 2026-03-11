# Lords Bot Account Rotator 🤖

A Discord bot that automatically rotates your Lords Bot accounts in batches.

## Setup

### 1. Install Node.js
Download from [nodejs.org](https://nodejs.org/) (LTS version).

### 2. Install dependencies
```bash
cd lords-rotator
npm install
```

### 3. Configure
Edit **`config.json`**:

| Field | Description |
|-------|------------|
| `botToken` | Your Discord bot token |
| `channelId` | The channel ID where Lords Bot listens |
| `accounts` | Replace the 60 placeholder names with your real account names |
| `batchSize` | Accounts per cycle (default: 10) |
| `runTimeMinMinutes` / `runTimeMaxMinutes` | How long each batch runs (default: 15–20 min) |
| `cooldownMinMinutes` / `cooldownMaxMinutes` | Time between cycles (default: 2–3 hours) |

### 4. Run
```bash
node bot.js
```

To keep it running 24/7, use [PM2](https://pm2.keymetrics.io/):
```bash
npm install -g pm2
pm2 start bot.js --name lords-rotator
pm2 save
```

## Discord Commands

| Command | Description |
|---------|------------|
| `!status` | Shows running accounts, next cycle, uptime |
| `!pause` | Pauses rotation and stops running accounts |
| `!resume` | Resumes rotation |
| `!force` | Immediately triggers the next cycle |
| `!accounts` | Shows run stats for all accounts |
| `!help` | Shows command list |

## How It Works

1. Shuffles all **60 accounts** randomly
2. **Batch 1**: Sends `/start` for 10 accounts → waits **15–20 min** → sends `/stop` for each
3. **Batch 2**: Immediately starts next 10 → waits **15–20 min** → stops them
4. Continues through **all 6 batches** (all 60 accounts run)
5. Full cycle takes ~**1.5–2 hours**
6. Reshuffles and **repeats forever** ♻️ — 24/7
