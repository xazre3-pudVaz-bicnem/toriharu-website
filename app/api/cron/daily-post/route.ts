import { timingSafeEqual } from 'node:crypto';
import { revalidatePath, revalidateTag } from 'next/cache';

import facts from '@/data/verified-facts.json';
import { siteUrl } from '@/lib/site';
import { BLOB_TAG, BlobStore, isBlobConfigured, runPath, vercelBlobOps } from '@/scripts/blog-blob.mjs';
import { recordTopicsRun, replenishTopics } from '@/scripts/blog-topics.mjs';
import { createClient, parsePostMeta, readExistingPosts, runDailyPost, todayJst } from '@/scripts/generate-blog-post.mjs';

/**
 * 毎日1本の自動投稿（Vercel Cron：vercel.json の crons）。**2026-12-07 から本番**
 * （GitHub のアカウントの制限で Actions と Vercel への push の通知が止まったため、Vercel の中で完結させる。依頼者の方針）。
 *
 *   毎朝 9:20（日本時間）GET /api/cron/daily-post              … 書く → 機械の検査・事実確認 → 通れば Vercel Blob に保存
 *                                                               → サイトを描き直す（ISR。GitHub への push も再デプロイも要らない）
 *   予備 14:20           GET /api/cron/daily-post?slot=backup  … その日の記事が無ければ書く（その日に落ちた題材は選ばない）。
 *                                                               あれば本番のページで公開を確かめる（出ていなければ描き直しをもう一度指示する）
 *   題材 6:20            GET /api/cron/daily-post?slot=topics  … まだ書いていない題材が30本を切っていたら、Claude に題材を足させる
 *                                                               （scripts/blog-topics.mjs。2026-12-07 夕から。30本以上なら Claude を呼ばずに skipped）
 *   ?dry=1 … 書いて検査するだけ（保存しない。原稿を応答に出す。記事の回だけ）
 *
 * 中身は scripts/generate-blog-post.mjs の runDailyPost（もとの GitHub Actions と同じ書かせ方・検査・事実確認。
 * 通った記事だけをそのまま公開する＝下書きにしない。通らなければ公開せず、時間が許せば同じ回のうちに別の題材で書き直す：最大3題材。
 * 題材は scripts/topics.mjs が先、使い切ったら Claude が足した題材。1つも無ければ、その場で1回だけ足す）。
 * 保存先は scripts/blog-blob.mjs の BlobStore（鍵・二重投稿の防止）。
 * 認証：Authorization: Bearer CRON_SECRET（Vercel Cron が自動で付ける）。手で動かすとき：`vercel crons run /api/cron/daily-post`
 * Cron は転送を追わない・失敗しても再試行しない（→ 予備の回）。同じ回を2回呼ぶことがある（→ 鍵とその日の記事の確かめ）。
 * 関数の上限はチーム（Pro・Fluid compute）の 800 秒。新しい直しは 560 秒までに始め、Claude API の呼び出しは 740 秒で打ち切る。
 * 2つ目・3つ目の題材は「経過＋1.3×（いちばん長くかかった題材）＋60秒 < 600 秒」のときだけ始める（RUN_BUDGET_MS）。
 * 毎回の結果は Vercel Blob の blog/runs/<日付>/<時刻>-<回>-<結果>-<題材>.json に残す（通らなかった題材の原稿と指摘は topicAttempts）。
 * 題材を足した回は blog/runs/<日付>/<時刻>-topics-<added|skipped|failed>.json。
 * ログは Vercel の Logs で "blog.daily" を検索。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 800;

const BUDGET_MS = 560_000;
const HARD_STOP_MS = 740_000;
/** 2つ目・3つ目の題材を始めてよいかの枠（canStartAnotherTopic） */
const RUN_BUDGET_MS = 600_000;

type RunResult = {
  status: 'published' | 'skipped' | 'failed' | 'dry-run';
  reason?: string;
  date: string;
  topicId?: string;
  slug?: string;
  title?: string;
  article?: unknown;
  content?: string;
  [key: string]: unknown;
};
type PageCheck = { ok: boolean; url: string; detail: string };

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(req.headers.get('authorization') ?? '');
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * 公開のサイトの URL（公開の確認に使う）。Vercel Cron はデプロイの URL（xxx-….vercel.app）を呼ぶが、
 * そこはチームの保護でログインの画面に転送されるので、本番のドメイン（lib/site.ts の siteUrl）へ行く。
 */
function publicOrigin(url: URL): string {
  return siteUrl ?? url.origin;
}

/**
 * サイトを描き直す（route handler では、応答を返したあとに効く）。記事の一覧のキャッシュ（BLOB_TAG）と、全ページ。
 * 「/」の layout のタグは全ページに付くので、トップ・一覧・記事がまとめて描き直される。
 * sitemap.xml は要求ごとに作り、中身を BLOB_TAG のキャッシュに置いている（app/sitemap.ts）ので、revalidateTag で新しくなる
 * （Vercel のビルドでは /sitemap.xml を ISR にすると静的ファイルになり、revalidatePath でも描き直されない）
 */
function refreshSite() {
  revalidateTag(BLOB_TAG, { expire: 0 });
  revalidatePath('/', 'layout');
}

const normTitle = (s: string) =>
  s
    .replace(/<[^>]*>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, '');

/**
 * 公開した記事が本番のページに出ているか（/blog/<slug> が 200・転送で別のページへ移っていない・h1 が題名と同じ）。
 * 公開した回の中では確かめない（描き直しは応答のあとに効くので、同じ実行の中では古いページを見てしまう）。予備の回で確かめる
 */
async function verifyPublishedPage(origin: string, slug: string, title: string): Promise<PageCheck> {
  const url = `${origin.replace(/\/$/, '')}/blog/${encodeURIComponent(slug)}`;
  let detail = '';
  for (let i = 1; i <= 2; i++) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        cache: 'no-store',
        headers: { 'user-agent': 'toriharu-blog-verify' },
        signal: AbortSignal.timeout(20_000),
      });
      const html = await res.text();
      const finalPath = new URL(res.url).pathname;
      const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '';
      if (res.status === 200 && finalPath === new URL(url).pathname && normTitle(h1) === normTitle(title)) {
        return { ok: true, url, detail: `確認済み（${i} 回目）` };
      }
      detail = `HTTP ${res.status}・最終 URL ${finalPath}・h1「${normTitle(h1).slice(0, 40)}」`;
    } catch (e) {
      detail = String(e).slice(0, 200);
    }
    if (i < 2) await new Promise((r) => setTimeout(r, 5_000));
  }
  return { ok: false, url, detail };
}

/** 実行の記録を Blob に残す（失敗しても本体は止めない）。検査に通らなかった日は、最後の原稿と指摘も残す（人が読んで直せるように） */
async function recordRun(slot: string, topicOffset: number, result: RunResult, log: string[], check?: PageCheck) {
  if (!isBlobConfigured() || result.status === 'dry-run') return;
  const now = new Date();
  const time = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(11, 19).replaceAll(':', '');
  const { article, content, ...rest } = result;
  void content;
  const body = { at: now.toISOString(), slot, topicOffset, ...rest, check, log, ...(article ? { article } : {}) };
  await vercelBlobOps()
    .create(runPath(result.date, time, slot, result.status, result.topicId), JSON.stringify(body, null, 2), 'application/json')
    .catch((e: unknown) => console.warn('[blog] 実行の記録を残せませんでした', e));
}

export async function GET(req: Request) {
  if (!authorized(req)) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });

  const started = Date.now();
  const url = new URL(req.url);
  const slotParam = url.searchParams.get('slot');
  const slot = slotParam === 'backup' ? 'backup' : slotParam === 'topics' ? 'topics' : 'main';
  const dryRun = url.searchParams.get('dry') === '1';

  // 経過の記録（Vercel の Logs と、実行の記録の log）
  const lines: string[] = [];
  const write = (level: 'log' | 'warn' | 'error') => (msg: string) => {
    lines.push(msg);
    console[level](JSON.stringify({ evt: 'blog.daily', slot, msg }));
  };
  const log = { log: write('log'), warn: write('warn'), error: write('error') };

  if (!isBlobConfigured()) {
    const reason = '保存先の Vercel Blob（BLOB_READ_WRITE_TOKEN）が設定されていないため、実行しませんでした';
    log.error(reason);
    return Response.json({ ok: false, slot, status: 'failed', reason }, { status: 500 });
  }

  const ops = vercelBlobOps();
  const store = new BlobStore({ ops, readLocal: () => readExistingPosts(), parseMeta: parsePostMeta });
  const date = todayJst();

  // content/blog（Git の記事。いまは35本以上）が関数に入っているか。入っていないと、書いた題材を「まだ」とみなして
  // 同じ題材でもう1本書いてしまう → 0本なら Claude を呼ぶ前に止める（next.config.ts の outputFileTracingIncludes を確かめる）
  const gitPosts = readExistingPosts().length;
  if (gitPosts === 0) {
    const result: RunResult = {
      status: 'failed',
      reason: 'content/blog の記事が関数の中に見つかりません（next.config.ts の outputFileTracingIncludes）。同じ題材で書かないよう、実行しませんでした',
      date,
      gitPosts,
    };
    log.error(result.reason ?? '');
    await recordRun(slot, 0, result, lines);
    return Response.json({ ok: false, slot, ...result }, { status: 500 });
  }

  // 題材を足す回（毎朝 6:20）。まだ書いていない題材が30本以上なら、Claude を呼ばずに skipped
  if (slot === 'topics') {
    const r = await replenishTopics({
      ops,
      client: createClient(),
      facts,
      existing: await store.listExisting(),
      trigger: 'cron',
      deadline: started + HARD_STOP_MS,
      log,
    });
    console.log(JSON.stringify({ evt: 'blog.daily', slot, status: r.status, reason: r.reason, added: r.added?.length ?? 0 }));
    const record = await recordTopicsRun(ops, r, { log: lines });
    const { added, rejected, ...summary } = r;
    return Response.json(
      {
        ok: r.status !== 'failed',
        slot,
        ...summary,
        addedTitles: (added ?? []).map((t: { title: string }) => t.title),
        rejectedCount: rejected?.length ?? 0,
        record,
      },
      { status: r.status === 'failed' ? 500 : 200 },
    );
  }
  // その日に公開できなかった回数だけ、題材を先へずらす（予備の回が、朝に落ちた題材をもう一度選ばないように。読めなければ 0）
  const topicOffset: number = await store.failedRunsToday(date).catch(() => 0);

  const result: RunResult = {
    ...((await runDailyPost({
      store,
      facts,
      client: createClient(),
      dryRun,
      topicOffset,
      budgetMs: BUDGET_MS,
      runBudgetMs: RUN_BUDGET_MS,
      deadline: started + HARD_STOP_MS,
      slot,
      // まだ書いていない題材が1つも無いとき：その場で1回だけ題材を足す（記録は blog/runs/<日付>/…-topics-…。dry では足さない）
      replenish: dryRun ? null : async ({ existing }: { existing: unknown[] }) => {
        const r = await replenishTopics({
          ops,
          client: createClient(),
          facts,
          existing,
          trigger: slot,
          force: true,
          maxCalls: 1,
          deadline: started + HARD_STOP_MS,
          log,
        });
        await recordTopicsRun(ops, r);
        return r;
      },
      log,
    })) as RunResult),
    // 関数から見えた content/blog の記事の数（記事が関数に入っていることの確かめ）
    gitPosts,
  };
  console.log(JSON.stringify({ evt: 'blog.daily', slot, status: result.status, reason: result.reason, slug: result.slug }));

  let check: PageCheck | undefined;
  if (result.status === 'published') {
    refreshSite();
  } else if (result.status === 'skipped' && !dryRun) {
    // その日の記事がある回：本番のページで公開を確かめる。出ていなければ、描き直しをもう一度指示する
    const today = await store.todaysPost(date).catch(() => null);
    if (today?.title) {
      check = await verifyPublishedPage(publicOrigin(url), today.slug, today.title);
      if (!check.ok) {
        refreshSite();
        console.error(JSON.stringify({ evt: 'blog.verify', ...check }));
      }
    }
  }
  await recordRun(slot, topicOffset, result, lines, check);

  // 原稿は、書いて検査するだけの回（dry）だけ応答に出す（ほかの回は Blob の記録に残す）
  const { article, content, ...rest } = result;
  return Response.json(
    { ok: result.status !== 'failed' && (check?.ok ?? true), slot, ...rest, check, ...(result.status === 'dry-run' ? { article, content } : {}) },
    { status: result.status === 'failed' ? 500 : 200 },
  );
}
