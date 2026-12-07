import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { unstable_cache } from 'next/cache';
import { cache } from 'react';
import { BLOB_TAG, POSTS_PREFIX, isBlobConfigured, mapLimit, slugFromPath, vercelBlobOps } from '@/scripts/blog-blob.mjs';

/**
 * 記事の置き場所は2つ。サイトはこのファイルの getAllPosts() だけを使う（一覧・トップの新着・記事・関連記事・sitemap.xml）。
 * - content/blog（Git）：手書きの記事と、2026-12-05 までの自動投稿（GitHub Actions が書いた）
 * - Vercel Blob（blog/posts/<日付>/<slug>.md）：2026-12-07 からの自動投稿（Vercel Cron が書く。scripts/blog-blob.mjs）。
 *   ファイルの形は content/blog と同じ。同じ slug・同じ題材（intent）は content/blog を優先する（Blob の記事を Git に移したときに二重にしない）
 */
export const BLOG_DIR = path.join(process.cwd(), 'content', 'blog');

export const blogCategories = {
  unagi: { label: '鰻のはなし', description: '国産鰻、蒲焼と白焼き、炭火の焼き方について。' },
  yakitori: { label: '焼き鳥のはなし', description: '部位ごとの味わいと、紀州備長炭の焼きについて。' },
  wakayama: { label: '和歌山のこと', description: '南大工町、和歌山市のテイクアウト、紀州の食文化。' },
  shokunin: { label: '店と仕事', description: '毎朝の仕込み、秘伝のタレ、老舗の仕事について。' },
  season: { label: '季節と行事', description: '土用の丑の日、お盆、年末年始、贈りもののこと。' },
} as const;

export type BlogCategory = keyof typeof blogCategories;

export type BlogPost = {
  slug: string;
  title: string;
  description: string;
  publishedAt: string;
  updatedAt: string;
  category: BlogCategory;
  tags: string[];
  /** 本文（Markdown） */
  content: string;
  /** 想定検索クエリ（カニバリ防止のため1記事1クエリで管理） */
  intent?: string;
};

function isCategory(v: unknown): v is BlogCategory {
  return typeof v === 'string' && v in blogCategories;
}

function toDateString(v: unknown, fallback: string): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return fallback;
}

/** 記事ファイル（前付き Markdown）1本を記事の形にする。content/blog と Vercel Blob で共通 */
function parsePost(raw: string, file: string): BlogPost {
  const { data, content } = matter(raw);
  const slug = String(data.slug ?? file.replace(/\.mdx?$/, '')).trim();
  const published = toDateString(data.publishedAt, '1970-01-01');

  return {
    slug,
    title: String(data.title ?? slug),
    description: String(data.description ?? ''),
    publishedAt: published,
    updatedAt: toDateString(data.updatedAt, published),
    category: isCategory(data.category) ? data.category : 'shokunin',
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    intent: typeof data.intent === 'string' ? data.intent : undefined,
    content,
  };
}

const isListed = (p: BlogPost) => Boolean(p.title) && p.publishedAt !== '1970-01-01';

const newestFirst = (a: BlogPost, b: BlogPost) =>
  a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : a.slug < b.slug ? 1 : -1;

let localCache: BlogPost[] | null = null;

/** content/blog の記事（デプロイの中身なので、読むのは1回だけ） */
function getLocalPosts(): BlogPost[] {
  if (localCache) return localCache;
  if (!fs.existsSync(BLOG_DIR)) {
    localCache = [];
    return localCache;
  }

  localCache = fs
    .readdirSync(BLOG_DIR)
    .filter((f) => f.endsWith('.md') || f.endsWith('.mdx'))
    .map((file) => parsePost(fs.readFileSync(path.join(BLOG_DIR, file), 'utf8'), file))
    .filter(isListed)
    .sort(newestFirst);
  return localCache;
}

/*
 * Vercel Blob の記事は Next.js のキャッシュで包む：
 * - 一覧（list）はタグ BLOB_TAG・1時間。Cron が公開したら revalidateTag(BLOB_TAG) ですぐ捨てる（app/api/cron/daily-post）
 * - 本文は pathname と ETag を鍵に持ちつづける（記事は上書きしない。変われば ETag が変わる＝別の鍵）
 */
const cachedBlobList = unstable_cache(async () => vercelBlobOps().list(POSTS_PREFIX), ['toriharu-blob-list-v1'], {
  tags: [BLOB_TAG],
  revalidate: 3600,
});
const cachedBlobText = unstable_cache(
  async (pathname: string, etag: string) => {
    void etag; // キャッシュの鍵にだけ使う
    return vercelBlobOps().read(pathname);
  },
  ['toriharu-blob-text-v1'],
);

async function getBlobPosts(): Promise<BlogPost[]> {
  if (!isBlobConfigured()) return [];
  try {
    const entries = (await cachedBlobList()).filter((e) => e.pathname.endsWith('.md'));
    const texts = await mapLimit(entries, 8, (e) => cachedBlobText(e.pathname, e.etag));
    const posts: BlogPost[] = [];
    entries.forEach((e, k) => {
      const raw = texts[k];
      if (raw === null) return; // 一覧と読み出しの間に消された
      try {
        const post = parsePost(raw, `${slugFromPath(e.pathname)}.md`);
        if (isListed(post)) posts.push(post);
      } catch (err) {
        // 読めない記事（前付けの崩れ）は、その1本だけ外して記録に残す（一覧全体は止めない）
        console.error(`[blog] Vercel Blob の記事を読めませんでした（${e.pathname}）`, err);
      }
    });
    return posts;
  } catch (e) {
    // 読めないときは投げる：実行時は ISR が前のページを出しつづけ、ビルド時は公開が止まる（前の本番がそのまま）。
    // 「記事が消えた一覧」を作って配らないため
    console.error('[blog] Vercel Blob の記事を読めませんでした', e);
    throw e;
  }
}

/** すべての記事（新しい順）。1回の描画の中では1回だけ読む */
export const getAllPosts = cache(async (): Promise<BlogPost[]> => {
  const local = getLocalPosts();
  const slugs = new Set(local.map((p) => p.slug));
  const intents = new Set(local.map((p) => p.intent).filter(Boolean));
  const fromBlob = (await getBlobPosts()).filter((p) => !slugs.has(p.slug) && !(p.intent && intents.has(p.intent)));
  return [...local, ...fromBlob].sort(newestFirst);
});

export async function getPost(slug: string): Promise<BlogPost | undefined> {
  return (await getAllPosts()).find((p) => p.slug === slug);
}

/** 同カテゴリを優先しつつ、足りなければ新着で埋める */
export async function getRelatedPosts(post: BlogPost, limit = 3): Promise<BlogPost[]> {
  const all = (await getAllPosts()).filter((p) => p.slug !== post.slug);
  const sameCategory = all.filter((p) => p.category === post.category);
  const sharedTag = all.filter(
    (p) => p.category !== post.category && p.tags.some((t) => post.tags.includes(t)),
  );
  const rest = all.filter((p) => !sameCategory.includes(p) && !sharedTag.includes(p));
  return [...sameCategory, ...sharedTag, ...rest].slice(0, limit);
}

export async function getPostsByCategory(category: BlogCategory): Promise<BlogPost[]> {
  return (await getAllPosts()).filter((p) => p.category === category);
}

export function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${y}年${Number(m)}月${Number(d)}日`;
}
