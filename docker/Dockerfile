FROM oven/bun:1 AS base
WORKDIR /app

# 先拷贝依赖清单以利用 Docker 层缓存
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

# 拷贝源码与 Drizzle 迁移文件
COPY tsconfig.json drizzle.config.ts ./
COPY src ./src
COPY drizzle ./drizzle

RUN mkdir -p /app/data

ENV NODE_ENV=production
CMD ["bun", "run", "start"]
