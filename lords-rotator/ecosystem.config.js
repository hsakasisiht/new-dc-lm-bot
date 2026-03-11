module.exports = {
  apps: [{
    name: 'lords-rotator',
    script: 'bot.js',
    cwd: __dirname,
    watch: false,
    max_memory_restart: '200M',
    restart_delay: 10000,
    max_restarts: 50,
    autorestart: true,
    env: {
      NODE_ENV: 'production'
    }
  }]
};
