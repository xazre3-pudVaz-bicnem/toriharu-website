import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // このリポジトリ単体をルートとして扱う（親ディレクトリの lockfile を拾わせない）
  turbopack: { root: path.resolve(process.cwd()) },
  reactStrictMode: true,
  poweredByHeader: false,
  // 実行時に content/blog の記事を読む関数に、記事を必ず同梱する（2026-12-07 から）
  // - 毎日の自動投稿（Vercel Cron → app/api/cron/daily-post）：その日の記事の有無・使った題材・内部リンクの検査
  // - sitemap.xml（要求ごとに作る。app/sitemap.ts）・ISR で描き直すページ：content/blog と Vercel Blob の記事を合わせて出す
  // 鍵は「/」と「/**」（すべての関数）。Next.js 16 の Turbopack のビルドでは、ルートの名前で絞る鍵が効くか確かめられないため
  // （同じ仕組みのほかのサイトで、この2つの鍵で Cron の関数から content/blog が読めたことを確かめた）。記事は小さいので全部に入れても軽い
  outputFileTracingIncludes: {
    '/': ['./content/blog/**/*'],
    '/**': ['./content/blog/**/*'],
  },
  images: {
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [360, 480, 640, 750, 828, 1080, 1200, 1440, 1920, 2048],
    imageSizes: [96, 128, 200, 256, 320, 384],
  },
};

export default nextConfig;
