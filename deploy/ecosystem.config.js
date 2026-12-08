/**
 * PM2 进程配置
 * 用法：pm2 start deploy/ecosystem.config.js && pm2 save
 * 数据目录放在仓库外，避免 git reset 时被覆盖。
 */
module.exports = {
  apps: [{
    name: 'tokey-monitor',
    script: 'server.js',
    cwd: __dirname + '/..',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    max_memory_restart: '256M',
    env: {
      NODE_ENV: 'production',
      PORT: 3000,
      TOKEY_DATA_DIR: process.env.TOKEY_DATA_DIR || '/var/lib/tokey-monitor/data'
    },
    error_file: process.env.LOG_DIR || '/var/log/tokey-monitor/error.log',
    out_file: process.env.LOG_DIR || '/var/log/tokey-monitor/out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z'
  }]
};
