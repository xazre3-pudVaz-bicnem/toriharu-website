import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // このリポジトリ単体をルートとして扱う（親ディレクトリの lockfile を拾わせない）
  turbopack: { root: path.resolve(process.cwd()) },
  reactStrictMode: true,
  poweredByHeader: false,
  // 実行時に content/blog の記事を読む関数に、記事を必ず同梱する（2026-12-07 から）
  // - 毎日の自動投稿（Vercel Cron → app/api/cron/daily-post）：その日の記事の有無・使った題材・内部リンクの検査
  // - sitemap.xml（要求ごとに作る。app/sitemap.ts）：content/blog と Vercel Blob の記事を合わせて載せる
  outputFileTracingIncludes: {
    '/api/cron/daily-post': ['./content/blog/**/*'],
    '/sitemap.xml': ['./content/blog/**/*'],
  },
  images: {
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [360, 480, 640, 750, 828, 1080, 1200, 1440, 1920, 2048],
    imageSizes: [96, 128, 200, 256, 320, 384],
  },
};

export default nextConfig;
