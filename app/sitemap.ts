import type { MetadataRoute } from 'next';
import { unstable_cache } from 'next/cache';
import { getAllPosts } from '@/lib/blog';
import { siteUrl } from '@/lib/site';
import { BLOB_TAG } from '@/scripts/blog-blob.mjs';

const staticRoutes: { path: string; priority: number; changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency'] }[] = [
  { path: '/', priority: 1, changeFrequency: 'weekly' },
  { path: '/unagi', priority: 0.9, changeFrequency: 'monthly' },
  { path: '/yakitori', priority: 0.9, changeFrequency: 'monthly' },
  { path: '/menu', priority: 0.85, changeFrequency: 'monthly' },
  { path: '/takeout', priority: 0.8, changeFrequency: 'monthly' },
  { path: '/about', priority: 0.7, changeFrequency: 'yearly' },
  { path: '/seasonal', priority: 0.7, changeFrequency: 'monthly' },
  { path: '/access', priority: 0.7, changeFrequency: 'yearly' },
  { path: '/faq', priority: 0.6, changeFrequency: 'monthly' },
  { path: '/blog', priority: 0.7, changeFrequency: 'daily' },
];

/**
 * lastmod は、中身が実際に変わった日だけを書く。ビルドのたびに今日の日付を入れると
 * 毎日すべてのページが「更新された」ことになり、Google が lastmod を信用しなくなる。
 * 最新記事が載るトップと /blog だけ、最新記事の日付にする。
 */
const showsLatestPosts = new Set(['/', '/blog']);

/*
 * 2026-12-07 から、自動投稿の記事はデプロイなしで増える（Vercel Blob。lib/blog.ts）。
 * **要求ごとに関数で返す（force-dynamic）**。中身は Next.js のキャッシュに1時間置き（デプロイごとに別の鍵）、
 * Cron が記事を公開したら revalidateTag(BLOB_TAG) で捨てる（app/api/cron/daily-post）→ 次の要求から新しい記事が載る。
 * ISR（revalidate）にしない理由：Vercel のビルド（Next.js 16 のビルドアダプター）は、ビルドで作った /sitemap.xml を
 * ただの静的ファイルにするので、revalidate も revalidateTag も効かない（2026-12-07、同じ仕組みのほかのサイトの本番で確認。
 * この店の本番の /sitemap.xml も Content-Disposition: inline; filename="sitemap.xml" の静的ファイルだった）
 */
export const dynamic = 'force-dynamic';

const cachedSitemap = unstable_cache(buildSitemap, ['toriharu-sitemap-v1', process.env.VERCEL_DEPLOYMENT_ID ?? 'local'], {
  tags: [BLOB_TAG],
  revalidate: 3600,
});

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // キャッシュから戻ると日付は文字列（JSON）になるが、lastModified は文字列でも同じ <lastmod> になる
  return cachedSitemap();
}

async function buildSitemap(): Promise<MetadataRoute.Sitemap> {
  // 本番URLが決まらないとき（手元・プレビュー）は何も出力しない（誤インデックス防止）
  if (!siteUrl) return [];
  const base = siteUrl;

  const posts = await getAllPosts();
  const latest = posts[0]?.updatedAt;

  return [
    ...staticRoutes.map((r) => ({
      url: new URL(r.path, base).toString(),
      ...(showsLatestPosts.has(r.path) && latest ? { lastModified: new Date(latest) } : {}),
      changeFrequency: r.changeFrequency,
      priority: r.priority,
    })),
    ...posts.map((p) => ({
      url: new URL(`/blog/${p.slug}`, base).toString(),
      lastModified: new Date(p.updatedAt),
      changeFrequency: 'monthly' as const,
      priority: 0.6,
    })),
  ];
}
