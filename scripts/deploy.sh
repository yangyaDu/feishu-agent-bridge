#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/4] 检查配置文件..."
if [[ ! -f .env ]]; then
  echo "缺少 .env 文件，请先执行: cp .env.example .env" >&2
  exit 1
fi
if [[ ! -f projects.json ]]; then
  echo "缺少 projects.json 文件，请先执行: cp projects.example.json projects.json" >&2
  exit 1
fi

echo "==> [2/4] 运行代码检查 (lint / typecheck / test)..."
bun run lint
bun run typecheck
bun test --pass-with-no-tests

echo "==> [3/4] 构建并启动本机 Docker 容器..."
docker compose -f docker/docker-compose.yml up -d --build --remove-orphans

echo "==> [4/4] 当前容器状态:"
docker compose -f docker/docker-compose.yml ps
