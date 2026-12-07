import { randomUUID } from 'node:crypto';
import { BlobError, BlobNotFoundError, BlobPreconditionFailedError, del, get, head, list, put } from '@vercel/blob';

/**
 * 毎日の自動投稿の記事の置き場所：Vercel Blob（非公開のストア toriharu-website-blog・hnd1）。2026-12-07 から。
 *
 * GitHub のアカウントの制限で Actions も Vercel への push の通知も止まったため（依頼者の方針）、
 * 記事を Git に書いて push する方式をやめ、Vercel の中で完結させる（Cron → 書く・検査 → ここへ保存 → ISR で表示）。
 * 手書きの記事と 12/5 までの自動投稿は、これまでどおり content/blog（Git）にある。サイトは両方を読む（lib/blog.ts）。
 *
 * 置き方（pathname。ほかのサイトの自動投稿と同じ形）
 *   blog/posts/<YYYY-MM-DD>/<slug>.md   … 公開した記事。content/blog と同じ前付き Markdown
 *                                         （content/blog/<YYYY-MM-DD>-<slug>.md として、そのまま Git に移せる）。上書きしない
 *   blog/runs/<YYYY-MM-DD>/<HHmmss>-<回>-<結果>[-<題材>].json
 *                                       … 毎回の実行の記録（結果は published・skipped・failed。題材は slug と同じ id。
 *                                         2026-12-07 夕までは、検査・事実確認に通らなかった日を draft と記録していた＝公開しない・下書きとしても待たせない。
 *                                         いまは failed で、通らなかった題材ごとの原稿と指摘を topicAttempts に残す）
 *   blog/locks/<YYYY-MM-DD>.json        … その日の実行の鍵（同時に2つ動かさない。終われば消す。15分より古い鍵は止まった実行の残り）
 *
 * 2026-12-07 夕から（題材が尽きないように・落ちた記事は別の題材で書き直す。scripts/blog-topics.mjs）
 *   blog/state/topics-auto.json         … Claude が足した題材（{ version: 1, topics: [...] }。足すだけで消さない）
 *   blog/state/topic-failures.json      … 検査に通らなかった題材（同じ日に同じ題材を試さない・足した題材は2回落ちたら使わない）
 *   blog/locks/topics.json              … 題材を足す間の鍵（同時に2つ書かない。15分より古い鍵は止まった実行の残り）
 *   blog/runs/<YYYY-MM-DD>/<HHmmss>-topics-<added|skipped|failed>.json … 題材を足した回の記録
 *
 * 環境変数：BLOB_READ_WRITE_TOKEN（ストアをプロジェクトにつなぐと Vercel が入れる）
 */
export const BLOB_TAG = 'blob-posts';
export const POSTS_PREFIX = 'blog/posts/';
export const RUNS_PREFIX = 'blog/runs/';
export const LOCKS_PREFIX = 'blog/locks/';
export const STATE_PREFIX = 'blog/state/';
export const AUTO_TOPICS_PATH = `${STATE_PREFIX}topics-auto.json`;
export const TOPIC_FAILURES_PATH = `${STATE_PREFIX}topic-failures.json`;
export const TOPICS_LOCK_PATH = `${LOCKS_PREFIX}topics.json`;

/** topic-failures.json に残す件数（古いものから捨てる） */
const MAX_FAILURE_ENTRIES = 300;

/** 鍵がこれより古ければ、止まった実行の残りとみなす（関数の上限 maxDuration 800 秒より長く） */
export const LOCK_STALE_MS = 15 * 60 * 1000;

export const isBlobConfigured = () => Boolean(process.env.BLOB_READ_WRITE_TOKEN?.trim());

export const postPath = (date, slug) => `${POSTS_PREFIX}${date}/${slug}.md`;
export const lockPath = (date) => `${LOCKS_PREFIX}${date}.json`;
export const slugFromPath = (p) => p.slice(p.lastIndexOf('/') + 1).replace(/\.md$/, '');
export const dateFromPath = (p) => p.slice(POSTS_PREFIX.length, POSTS_PREFIX.length + 10);

/** 実行の記録の置き場所。topicId は題材の id（記事の slug と同じ。英小文字・数字・ハイフン） */
export const runPath = (date, time, slot, status, topicId) =>
  `${RUNS_PREFIX}${date}/${time}-${slot}-${status}${topicId && /^[a-z0-9-]+$/.test(topicId) ? `-${topicId}` : ''}.json`;

/** 実行の記録の名前を読む（形が違えば null） */
export function parseRunPath(p) {
  if (!p.startsWith(RUNS_PREFIX)) return null;
  const m = p
    .slice(RUNS_PREFIX.length)
    .match(/^(\d{4}-\d{2}-\d{2})\/(\d{6})-([a-z]+)-(published|skipped|draft|failed|added)(?:-([a-z0-9-]+))?\.json$/);
  return m ? { date: m[1], time: m[2], slot: m[3], status: m[4], topicId: m[5] } : null;
}

/**
 * @typedef {{ pathname: string; etag: string; uploadedAt: string; size: number }} BlobEntry
 * @typedef {{
 *   list(prefix: string): Promise<BlobEntry[]>;
 *   read(pathname: string, opts?: { fresh?: boolean }): Promise<string | null>;
 *   head(pathname: string): Promise<BlobEntry | null>;
 *   create(pathname: string, body: string, contentType: string): Promise<'created' | 'exists'>;
 *   replace(pathname: string, body: string, contentType: string, ifMatch: string): Promise<'replaced' | 'conflict'>;
 *   remove(pathname: string): Promise<void>;
 * }} BlobOps
 */

/** @returns {BlobEntry} */
const toEntry = (b) => ({
  pathname: b.pathname,
  etag: b.etag,
  uploadedAt: new Date(b.uploadedAt).toISOString(),
  size: b.size ?? 0,
});

/**
 * 本物の Vercel Blob（非公開）。記事は変えないので、キャッシュの時間は既定のまま。鍵だけ 60 秒。
 * @returns {BlobOps}
 */
export function vercelBlobOps() {
  const access = 'private';
  const headOf = async (pathname) => {
    try {
      return toEntry(await head(pathname));
    } catch (e) {
      if (e instanceof BlobNotFoundError) return null;
      throw e;
    }
  };
  return {
    async list(prefix) {
      const out = [];
      let cursor;
      do {
        const r = await list({ prefix, cursor, limit: 1000 });
        out.push(...r.blobs.map(toEntry));
        cursor = r.hasMore ? r.cursor : undefined;
      } while (cursor);
      return out;
    },
    async read(pathname, opts) {
      // fresh：CDN のキャッシュを通さずに読む（書き換えるもの＝鍵を読むとき）
      const r = await get(pathname, { access, useCache: !opts?.fresh });
      if (!r || r.statusCode !== 200) return null;
      return await new Response(r.stream).text();
    },
    head: headOf,
    async create(pathname, body, contentType) {
      try {
        await put(pathname, body, {
          access,
          contentType,
          allowOverwrite: false,
          // 書き換えるもの（鍵・blog/state の状態）は CDN に長く置かない
          ...(pathname.startsWith(LOCKS_PREFIX) || pathname.startsWith(STATE_PREFIX) ? { cacheControlMaxAge: 60 } : {}),
        });
        return 'created';
      } catch (e) {
        // 「This blob already exists」は BlobError で返る。文言に頼り切らず、そこに物があれば「ある」と答える
        // （送った直後に通信が切れて、SDK が送り直したときなど）
        if (e instanceof BlobError && /already exists/i.test(e.message)) return 'exists';
        if (await headOf(pathname).catch(() => null)) return 'exists';
        throw e;
      }
    },
    async replace(pathname, body, contentType, ifMatch) {
      try {
        await put(pathname, body, { access, contentType, allowOverwrite: true, ifMatch, cacheControlMaxAge: 60 });
        return 'replaced';
      } catch (e) {
        if (e instanceof BlobPreconditionFailedError) return 'conflict';
        throw e;
      }
    },
    async remove(pathname) {
      await del(pathname);
    },
  };
}

/** 試験用（メモリーの中）。age() で「止まった実行の古い鍵」を作れる */
export function memoryBlobOps() {
  /** @type {Map<string, { body: string; etag: string; uploadedAt: string }>} */
  const files = new Map();
  let n = 0;
  const entry = (pathname) => {
    const f = files.get(pathname);
    return f ? { pathname, etag: f.etag, uploadedAt: f.uploadedAt, size: Buffer.byteLength(f.body) } : null;
  };
  const write = (pathname, body) => files.set(pathname, { body, etag: `"m${++n}"`, uploadedAt: new Date().toISOString() });
  return {
    files,
    age(pathname, ms) {
      const f = files.get(pathname);
      if (f) f.uploadedAt = new Date(Date.parse(f.uploadedAt) - ms).toISOString();
    },
    async list(prefix) {
      return [...files.keys()]
        .filter((p) => p.startsWith(prefix))
        .sort()
        .map((p) => entry(p));
    },
    async read(pathname) {
      return files.get(pathname)?.body ?? null;
    },
    async head(pathname) {
      return entry(pathname);
    },
    async create(pathname, body) {
      if (files.has(pathname)) return 'exists';
      write(pathname, body);
      return 'created';
    },
    async replace(pathname, body, _type, ifMatch) {
      if (files.get(pathname)?.etag !== ifMatch) return 'conflict';
      write(pathname, body);
      return 'replaced';
    },
    async remove(pathname) {
      files.delete(pathname);
    },
  };
}

/**
 * 少しずつ並べて読む（記事が数百本になっても、一度に数百の要求を出さない）
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

/**
 * 鍵を取る（その日の鍵 blog/locks/<日付>.json と、題材を足す鍵 blog/locks/topics.json で共通）。
 * 「無いときだけ作る」。あれば、15分以内は実行中として取らない。15分より古い鍵（関数の上限で止まった実行の残り）は、
 * ETag が同じときだけ書き換えて引き継ぐ（2つが同時に引き継がない）。
 * @param {BlobOps} ops
 * @param {string} p
 * @param {string} runId
 * @param {string} busyReason
 * @returns {Promise<{ ok: true; ref: string; reused: boolean } | { ok: false; reason: string }>}
 */
export async function acquireBlobLock(ops, p, runId, busyReason = '実行中の鍵があります') {
  const body = JSON.stringify({ runId, startedAt: new Date().toISOString() });
  if ((await ops.create(p, body, 'application/json')) === 'created') return { ok: true, ref: p, reused: false };
  const held = await ops.head(p);
  if (!held) {
    // ちょうど前の実行が終わって消した
    if ((await ops.create(p, body, 'application/json')) === 'created') return { ok: true, ref: p, reused: false };
    return { ok: false, reason: '同じ時刻に別の実行が始まったため、こちらは止めました' };
  }
  if (Date.now() - Date.parse(held.uploadedAt) < LOCK_STALE_MS) {
    // 自分が置いた鍵が、送り直しで「すでにある」と返った場合は、自分の鍵
    const raw = await ops.read(p, { fresh: true }).catch(() => null);
    if (raw?.includes(runId)) return { ok: true, ref: p, reused: false };
    return { ok: false, reason: busyReason };
  }
  if ((await ops.replace(p, body, 'application/json', held.etag)) === 'replaced') return { ok: true, ref: p, reused: true };
  return { ok: false, reason: '同じ時刻に別の実行が始まったため、こちらは止めました' };
}

/** 鍵を消す（失敗しても止めない。15分たつと、次の実行が古い鍵として引き継ぐ） */
export async function releaseBlobLock(ops, ref) {
  if (typeof ref !== 'string' || !ref.startsWith(LOCKS_PREFIX)) return;
  await ops
    .remove(ref)
    .catch((e) => console.warn('[blog] 鍵を消せませんでした（15分たつと、次の実行が古い鍵として引き継ぎます）', e));
}

/**
 * blog/state の JSON を読む（CDN のキャッシュを通さない）。無ければ { data: null, etag: null }。
 * 中身が壊れていれば投げる（読めないまま上書きして、足した題材を消さないため）
 * @param {BlobOps} ops
 * @param {string} p
 */
export async function readJsonState(ops, p) {
  const head = await ops.head(p);
  if (!head) return { data: null, etag: null };
  const raw = await ops.read(p, { fresh: true });
  if (raw === null) return { data: null, etag: null };
  return { data: JSON.parse(raw), etag: head.etag };
}

/**
 * blog/state の JSON を書き換える。update(いまの中身か null) → 新しい中身。ETag が変わっていたら（ほかの実行が先に書いた）、
 * 読み直してもう一度（2回まで）。書けなければ投げる
 * @param {BlobOps} ops
 * @param {string} p
 * @param {(current: any) => any} update
 */
export async function updateJsonState(ops, p, update) {
  for (let i = 0; i < 2; i += 1) {
    const { data, etag } = await readJsonState(ops, p);
    const next = update(data);
    const body = JSON.stringify(next, null, 2);
    const r = etag ? await ops.replace(p, body, 'application/json', etag) : await ops.create(p, body, 'application/json');
    if (r === 'replaced' || r === 'created') return next;
  }
  throw new Error(`${p} を書き換えられませんでした（ほかの実行と重なりました）`);
}

/** 足した題材（blog/state/topics-auto.json）。無ければ空 */
export async function readAutoTopics(ops) {
  const { data } = await readJsonState(ops, AUTO_TOPICS_PATH);
  return Array.isArray(data?.topics) ? data.topics : [];
}

/** 検査に通らなかった題材の記録（blog/state/topic-failures.json）。無い・読めなければ空（題材選びは止めない） */
export async function readTopicFailures(ops) {
  try {
    const { data } = await readJsonState(ops, TOPIC_FAILURES_PATH);
    return Array.isArray(data?.failures) ? data.failures : [];
  } catch (e) {
    console.warn('[blog] topic-failures.json を読めませんでした', e);
    return [];
  }
}

const byFile = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);

/**
 * Vercel Blob に書く保存先（2026-12-07 から本番。Vercel Cron → app/api/cron/daily-post/route.ts →
 * scripts/generate-blog-post.mjs の runDailyPost → ここ）。content/blog に書く fileStore と同じ形の口を持つ。
 *
 * 二重投稿の防止（Vercel Cron は「同じ回を2回呼ぶことがある」「失敗しても再試行しない」）：
 *   1. その日（日本時間）の記事が Blob か content/blog（日付で始まるファイル。もとのスクリプトと同じ判定）にあれば、何もしない
 *   2. その日の鍵（blog/locks/<日付>.json）を「無いときだけ作る」。あれば、15分以内は実行中として何もしない。
 *      15分より古い鍵（関数の上限で止まった実行の残り）は、ETag が同じときだけ書き換えて引き継ぐ（2つが同時に引き継がない）
 *   3. 鍵を取ったあとと、保存の直前に、もう一度その日の記事を探す。記事は「無いときだけ作る」（上書きしない）
 *   4. 鍵は、公開・見送り・失敗のどれでも消す（runDailyPost の finally）→ 予備の回がすぐやり直せる
 *
 * readLocal：content/blog の記事（scripts/generate-blog-post.mjs の readExistingPosts）。
 * parseMeta：記事ファイルから題材選び用の項目を読む（同じく parsePostMeta）。ops は試験用（既定は本物の Vercel Blob）
 */
export class BlobStore {
  kind = 'blob';
  runId = randomUUID();

  constructor({ ops = vercelBlobOps(), readLocal, parseMeta }) {
    this.ops = ops;
    this.readLocal = readLocal;
    this.parseMeta = parseMeta;
  }

  /** その日の記事（Blob → content/blog の順に探す）。二重投稿の防止と、予備の回の公開の確認に使う */
  async todaysPost(date) {
    const entries = (await this.ops.list(`${POSTS_PREFIX}${date}/`)).filter((e) => e.pathname.endsWith('.md'));
    if (entries.length > 0) {
      const e = entries[0];
      const raw = await this.ops.read(e.pathname).catch(() => null);
      // 読めない記事でも「その日の記事がある」には数える（二重投稿にしない）
      const meta = raw ? this.parseMeta(raw, `${date}-${slugFromPath(e.pathname)}.md`) : null;
      return { slug: meta?.slug || slugFromPath(e.pathname), title: meta?.title ?? '', source: 'blob' };
    }
    const local = this.readLocal().find((p) => p.file.startsWith(date));
    return local ? { slug: local.slug, title: local.title, source: 'local' } : null;
  }

  /** その日に公開できなかった回数（記事の実行の記録の draft・failed。題材を足した回は数えない） */
  async failedRunsToday(date) {
    return (await this.ops.list(`${RUNS_PREFIX}${date}/`)).filter((e) => {
      const r = parseRunPath(e.pathname);
      return r !== null && r.slot !== 'topics' && /^(draft|failed)$/.test(r.status);
    }).length;
  }

  /**
   * その日に検査に通らなかった題材の id（topic-failures.json の今日の分＋今日の実行の記録の名前）。
   * 同じ日に同じ題材をもう一度試さない（予備の回・同じ回の2つ目以降の題材）
   */
  async failedTopicsToday(date) {
    const ids = new Set((await this.topicFailures()).filter((f) => f.date === date).map((f) => f.topicId));
    for (const e of await this.ops.list(`${RUNS_PREFIX}${date}/`)) {
      const r = parseRunPath(e.pathname);
      if (r && r.slot !== 'topics' && /^(draft|failed)$/.test(r.status) && r.topicId) ids.add(r.topicId);
    }
    return ids;
  }

  /** 検査に通らなかった題材の記録（新しいものが後ろ） */
  async topicFailures() {
    return readTopicFailures(this.ops);
  }

  /** 検査に通らなかった題材を記録に足す（その日の鍵を持っている間に呼ぶ。古いものから捨てて最大300件） */
  async recordTopicFailures(entries) {
    if (!entries.length) return;
    await updateJsonState(this.ops, TOPIC_FAILURES_PATH, (cur) => ({
      version: 1,
      failures: [...(Array.isArray(cur?.failures) ? cur.failures : []), ...entries].slice(-MAX_FAILURE_ENTRIES),
    }));
  }

  /** Claude が足した題材（blog/state/topics-auto.json） */
  async listAutoTopics() {
    return readAutoTopics(this.ops);
  }

  async acquireLock(date) {
    const lock = await this.takeLock(date);
    if (!lock.ok) return lock;
    // 鍵を取る間に、ほかの実行が公開を終えて鍵を消していた場合
    const done = await this.todaysPost(date);
    if (done) {
      await this.release(lock.ref);
      return { ok: false, reason: `${date} の記事はすでにあります（${done.slug}）。何もしません。` };
    }
    return lock;
  }

  async takeLock(date) {
    return acquireBlobLock(this.ops, lockPath(date), this.runId, '今日の自動投稿が実行中です');
  }

  /** content/blog と Blob の記事（題材の重複・内部リンクの検査用）。同じ slug は content/blog を優先。ファイル名（日付）の順 */
  async listExisting() {
    const local = this.readLocal();
    const seen = new Set(local.map((p) => p.slug));
    const entries = (await this.ops.list(POSTS_PREFIX)).filter((e) => e.pathname.endsWith('.md'));
    const texts = await mapLimit(entries, 8, (e) => this.ops.read(e.pathname));
    const fromBlob = [];
    entries.forEach((e, k) => {
      if (texts[k] === null) return; // 一覧と読み出しの間に消された
      const meta = this.parseMeta(texts[k], `${dateFromPath(e.pathname)}-${slugFromPath(e.pathname)}.md`);
      if (!seen.has(meta.slug)) fromBlob.push(meta);
    });
    return [...local, ...fromBlob].sort(byFile);
  }

  async save({ date, slug, content }) {
    // 保存の直前に、もう一度その日の記事を探す（ほかの実行が先に公開していたら、こちらは保存しない）
    const done = await this.todaysPost(date);
    if (done) {
      throw new Error(`保存の直前に、同じ日の記事が見つかりました（${done.slug}）。ほかの実行が先に公開したため、こちらは保存しません`);
    }
    const p = postPath(date, slug);
    if ((await this.ops.create(p, content, 'text/markdown; charset=utf-8')) === 'exists') {
      throw new Error(`同じ名前の記事がすでにあります（${p}）`);
    }
    return { location: p };
  }

  async release(ref) {
    await releaseBlobLock(this.ops, ref);
  }
}
