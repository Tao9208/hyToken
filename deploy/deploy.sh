#!/usr/bin/env bash
# 混元ToKen监控平台 - 服务器部署脚本
# 由 webhook 或手动触发：拉取代码 → 校验 → 原子切换 → 健康检查 → 失败自动回滚
# 用法：bash deploy/deploy.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PM2_APP="${PM2_APP:-tokey-monitor}"
BRANCH="${BRANCH:-main}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health}"
LOCK_FILE="${APP_DIR}/.deploy.lock"
KEEP_BACKUPS="${KEEP_BACKUPS:-5}"

log() { echo "[$(date '+%F %T')] $*"; }
die() { log "ERROR: $*"; exit 1; }

# ---------- 1. 互斥锁：防止并发部署 ----------
if ! mkdir "$LOCK_FILE" 2>/dev/null; then
  die "另一个部署正在进行中（锁目录：$LOCK_FILE）"
fi
trap 'rmdir "$LOCK_FILE" 2>/dev/null || true' EXIT

cd "$APP_DIR"
log "=== 开始部署 ==="

# ---------- 2. 检查 Git 与工作区 ----------
command -v git >/dev/null || die "未安装 git"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "当前目录不是 Git 仓库：$APP_DIR"

# 记录旧版本，用于回滚（首次部署时可能为空）
OLD_COMMIT="$(git rev-parse HEAD 2>/dev/null || echo '')"
log "当前版本：${OLD_COMMIT:-（首次部署）}"

# 拉取前先记录本地是否有未提交改动（数据目录在仓库外，不影响）
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  log "提示：检测到工作区有未提交改动，将用远端版本覆盖代码目录"
fi

git fetch --all --prune || die "git fetch 失败"
git reset --hard "origin/${BRANCH}" || die "git reset 失败（分支：$BRANCH）"
NEW_COMMIT="$(git rev-parse HEAD)"
log "目标版本：${NEW_COMMIT}"

# ---------- 2.5 缓存破坏：每次部署自动刷新前端资源版本号 ----------
# index.html 里所有 ?v=数字 会被替换为本次部署时间戳，浏览器因此重新下载 JS/CSS
CACHE_BUST="$(date +%s)"
if [ -f "$APP_DIR/index.html" ]; then
  sed -i -E "s/\?v=[0-9]+/?v=${CACHE_BUST}/g" "$APP_DIR/index.html"
  log "前端资源版本号已刷新：${CACHE_BUST}"
fi

# ---------- 3. 部署前校验：语法 + 健康检查脚本 ----------
node --version >/dev/null 2>&1 || die "未安装 Node.js"
node --check server.js || die "server.js 语法检查失败"
for f in js/*.js; do
  node --check "$f" || die "$f 语法检查失败"
done
log "语法检查通过"

# ---------- 4. 备份数据（账号、配置、API Key 都在仓库外的数据目录）----------
DATA_DIR="${TOKEY_DATA_DIR:-$APP_DIR/data}"
BACKUP_ROOT="${BACKUP_ROOT:-$APP_DIR/.backups}"
if [ -d "$DATA_DIR" ]; then
  mkdir -p "$BACKUP_ROOT"
  STAMP="$(date '+%Y%m%d-%H%M%S')"
  tar -czf "$BACKUP_ROOT/data-$STAMP.tar.gz" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")" \
    || die "数据备份失败"
  log "数据已备份：$BACKUP_ROOT/data-$STAMP.tar.gz"
  # 清理旧备份
  ls -1t "$BACKUP_ROOT"/data-*.tar.gz 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f
fi

# ---------- 5. 原子切换：PM2 零停机 reload ----------
if command -v pm2 >/dev/null 2>&1; then
  pm2 describe "$PM2_APP" >/dev/null 2>&1 \
    && pm2 reload "$PM2_APP" --update-env \
    || pm2 start "$APP_DIR/deploy/ecosystem.config.js"
  pm2 save || log "警告：pm2 save 失败"
  log "PM2 已切换到新版本"
else
  log "警告：未安装 PM2，跳过进程管理；请手动重启服务"
fi

# ---------- 6. 健康检查（最多等 30 秒）----------
OK=0
for i in $(seq 1 15); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    OK=1
    break
  fi
  sleep 2
done

if [ "$OK" -ne 1 ]; then
  log "健康检查失败！开始回滚..."
  if [ -n "$OLD_COMMIT" ]; then
    git reset --hard "$OLD_COMMIT" || true
    if command -v pm2 >/dev/null 2>&1; then
      pm2 reload "$PM2_APP" --update-env || pm2 restart "$PM2_APP" || true
    fi
    log "已回滚到 $OLD_COMMIT"
  else
    log "首次部署无旧版本可回滚，请手动检查服务"
  fi
  die "部署失败：健康检查未通过"
fi

log "=== 部署成功：$NEW_COMMIT ==="
