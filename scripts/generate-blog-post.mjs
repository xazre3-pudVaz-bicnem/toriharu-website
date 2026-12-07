#!/usr/bin/env node
/**
 * トリハル｜ブログ記事の自動生成（1日1本）
 *
 * 【2026-12-07 から、毎日の投稿は Vercel Cron が行う】（vercel.json の crons → app/api/cron/daily-post/route.ts）
 *   GitHub のアカウントの制限で Actions と Vercel への push の通知が止まったため（依頼者の方針：Vercel の中で完結させる）。
 *   Vercel の関数はこのファイルの runDailyPost() をそのまま使い（題材の選び方・書かせ方・検査・事実確認は同じ）、
 *   記事は Git ではなく Vercel Blob に置く（scripts/blog-blob.mjs。サイトは content/blog と合わせて読む：lib/blog.ts）。
 *   GitHub への push も再デプロイも要らない（ISR で表示）。
 *
 * 【2026-12-07 夕から：題材は尽きない・落ちた記事は別の題材で】（依頼者「補充しなくても完全自動で」「下書きせずにそのまま反映」）
 *   題材は scripts/topics.mjs（人が用意した題材）を先に、これまでどおりの選び方で使い、書き終えたら Claude が足した題材
 *   （Vercel Blob の blog/state/topics-auto.json。scripts/blog-topics.mjs が毎朝の slot=topics で足す）を古い順に使う。
 *   検査・事実確認に通った記事だけをそのまま公開する（下書きにしない）。通らなかった記事は公開せず、実行の記録にだけ残し、
 *   同じ回のうちに別の題材で書き直す（1回の実行で最大 MAX_TOPIC_ATTEMPTS 題材。時間が足りなければ予備の回で）。
 *
 * このファイルを直接動かしたとき（手元・GitHub Actions の legacy）は、もとのとおり content/blog に書く。
 * **Vercel Cron と同時に使わないこと**（Blob の記事は content/blog からは見えないので、同じ日に2本になりうる）。
 * リポジトリのルートで動かす（npm run blog:generate）。
 * APIキーは環境変数 ANTHROPIC_API_KEY から読み込みます（ソースには絶対に書かない）。
 *
 *   ANTHROPIC_API_KEY      … 必須
 *   ANTHROPIC_WRITER_MODEL … 書く・直す・事実確認のモデル。既定 claude-haiku-5-5（2026-12-07 夜まで claude-haiku-4-5）。
 *                            ANTHROPIC_MODEL は 2026-12-07 夜から読まない（本番に古い変数が残っていても、新しいモデルに替わるように）
 *   DRY_RUN=1              … ファイルを書かずに標準出力へ
 *
 * 生成された記事は content/blog/YYYY-MM-DD-slug.md に保存されます。
 */

import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';

import { topics, categoryLinks } from './topics.mjs';

/*
 * 置き場所はリポジトリのルート（process.cwd()）から決める。Vercel の関数（app/api/cron/daily-post）も
 * このファイルを読み込むため、import.meta.url（まとめて書き出したあとは、もとのファイルの場所を指さない）は使わない。
 */
const ROOT = process.cwd();
const BLOG_DIR = path.join(ROOT, 'content', 'blog');

/** 店の事実（data/verified-facts.json）。手元・Actions はファイルから読み、Vercel の関数は import した JSON を渡す */
export function readFacts() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'verified-facts.json'), 'utf8'));
}

/**
 * 書く・直す・事実確認のモデル（題材を足す scripts/blog-topics.mjs は別の TOPICS_MODEL）。
 * 2026-12-07 夜：claude-haiku-4-5 → claude-haiku-5-5（依頼者「費用が無駄にかさんでるサイトは安く抑えて、なるべくクオリティを落とさずに」。
 * 1M トークンあたり入力 $0.10・出力 $0.50 で Haiku 4.5（$1・$5）の10分の1。考える量 high・ストリーミング・max_tokens 64000。writerSettings・checkSettings）。
 * 本番には前からの ANTHROPIC_MODEL（Sensitive。中身は読めない。12/7 の実行では既定の claude-haiku-4-5 で動いていた）が残っているので、
 * それは読まずに ANTHROPIC_WRITER_MODEL で替えられるようにした（古い変数のせいで、新しいモデルに替わらないことがないように）
 */
export const MODEL = process.env.ANTHROPIC_WRITER_MODEL?.trim() || 'claude-haiku-5-5';
/**
 * 前のモデル（安全網）。新しいモデルへの要求が 400 invalid_request_error・404 not_found_error で受け付けられなかったときだけ、
 * その1歩（書く・直す・事実確認）を、このモデルと前の形（temperature あり・max_tokens 16000・ストリーミングなし）で1度だけ呼び直す（callClaude）
 */
export const FALLBACK_MODEL = 'claude-haiku-4-5';
const DRY_RUN = process.env.DRY_RUN === '1';

/*
 * temperature を送ってよいモデル。Opus 4.7 以降・Sonnet 5 以降・Haiku 5.5 などは
 * temperature を付けると 400 になるので、Variables の ANTHROPIC_MODEL で新しいモデルに
 * 替えたときは送らない（考える分の出力もあるので max_tokens も大きめにしてある）。
 */
const acceptsTemperature = (model) => /^claude-(haiku-4-5|sonnet-4-[56]|opus-4-[156])(-|$)/.test(model);

/*
 * 考える量（output_config.effort）を受け付けるモデル（Haiku 5.5・Sonnet 4.6 以降・Opus 4.5 以降など）。
 * claude-haiku-4-5 は effort を受け付けない（送ると 400）ので、何も送らない。
 * 書く・直す呼び出しは high（2026-12-07、依頼者「Haiku のまま、考える量と直す回数を増やす」。Haiku 5.5 の既定は medium）。
 * 事実確認も high（2026-12-07 夜、Haiku 5.5 に移したとき。確かめを今より弱くしない）。
 */
export const acceptsEffort = (model) => /^claude-(haiku-[5-9]|sonnet-(4-[6-9]|[5-9])|opus-(4-[5-9]|[5-9])|fable-|mythos-)/.test(model);
/** 考える量を adaptive で決めるモデル（thinking: { type: 'adaptive' } を送る。Opus 4.5 は受け付けないので外す） */
const acceptsAdaptive = (model) => /^claude-(haiku-[5-9]|sonnet-(4-[6-9]|[5-9])|opus-(4-[6-9]|[5-9])|fable-|mythos-)/.test(model);
const WRITE_EFFORT = 'high';
const CHECK_EFFORT = 'high';
/**
 * 考える量を受け付けるモデルの max_tokens（書く・直す・事実確認）。考える分も出力に数える（使った分だけの課金）。
 * 64000 はストリーミングでないと SDK に止められるので、これらの呼び出しはストリーミングで呼ぶ（callClaude）
 */
const EFFORT_MAX_TOKENS = 64000;

/**
 * 書く・直す呼び出しの設定（max_tokens・temperature・考える量）。
 * 考える量を受け付けるモデル（Haiku 5.5 など）：max_tokens 64000・thinking adaptive・effort high。temperature・top_p・top_k は送らない（400 になる）。
 * それ以外（claude-haiku-4-5：前の形のまま）：max_tokens 16000・temperature 0.85（直しは 0.7）。
 * 題材を足す呼び出し（scripts/blog-topics.mjs）は、題材のモデルが考える量を受け付けないときだけ、ここの前の形を使う
 */
export function writerSettings(model, attempt = 0) {
  if (acceptsEffort(model)) {
    return {
      max_tokens: EFFORT_MAX_TOKENS,
      ...(acceptsAdaptive(model) ? { thinking: { type: 'adaptive' } } : {}),
      output_config: { effort: WRITE_EFFORT },
    };
  }
  return {
    max_tokens: 16000,
    ...(acceptsTemperature(model) ? { temperature: attempt === 0 ? 0.85 : 0.7 } : {}),
  };
}

/**
 * 事実確認の呼び出しの設定（形は構造化出力。factCheck が output_config.format を足す）。
 * 考える量を受け付けるモデル：max_tokens 64000・thinking adaptive・effort high。それ以外（前の形のまま）：max_tokens 16000 だけ
 */
export function checkSettings(model) {
  if (acceptsEffort(model)) {
    return {
      max_tokens: EFFORT_MAX_TOKENS,
      ...(acceptsAdaptive(model) ? { thinking: { type: 'adaptive' } } : {}),
      output_config: { effort: CHECK_EFFORT },
    };
  }
  // 新しいモデルは考える分も数えるので、2000 では最後まで終わらないことがあった（前の形）
  return { max_tokens: 16000 };
}

/**
 * system（店の事実の一覧を含む、1回の実行の中で変わらない部分）。考える量のあるモデル（Haiku 5.5 など）は、
 * プロンプトキャッシュの印（cache_control）を付けた1つのブロックにする：直し（最大4回）・事実確認の2回目以降・2つ目の題材で、
 * 同じ system を読み直す分が 1/10 の値段になる（Haiku 5.5 のキャッシュは 512 トークンから）。文面は変えない。
 * 前のモデル（安全網の呼び直し）は前の形（文字列）のまま
 */
function systemFor(model, text) {
  return acceptsEffort(model) ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] : text;
}

/**
 * 直す回数の上限（1回目のあと、指摘を添えて直させる回数）。2026-12-07 に 2 から 4 にした（依頼者の方針）。
 * 機械の検査と事実確認の両方に通らなければ公開しないのは同じ。
 */
export const MAX_REVISIONS = 4;

/** Claude API の応答が返り始めるまでの時間の上限（ミリ秒。再試行は createClient で1回）。ストリーミングの本文は deadline の signal で区切る */
const CALL_TIMEOUT_MS = 180_000;

/** まだ書いていない題材がこの数以下になったら、Actions に警告を出す */
const TOPICS_WARN_AT = 7;

/* ───────────── ユーティリティ ───────────── */

/** 日本時間の今日（Actions・Vercel は UTC で動くため必ず JST に直す） */
export function todayJst(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

/** 記事ファイル（前付き Markdown）から、題材選び・重複の検査に使う項目を読む（content/blog と Vercel Blob で共通） */
export function parsePostMeta(text, file) {
  // Windows で取り出したファイルは改行が CRLF のことがある
  const raw = text.replace(/\r\n/g, '\n');
  const fm = /^---\n([\s\S]*?)\n---/.exec(raw);
  const get = (key) => {
    const m = fm ? new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(fm[1]) : null;
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  };
  // slug が無いときはファイル名（lib/blog.ts と同じ決め方）
  return { file, slug: get('slug') || file.replace(/\.md$/, ''), title: get('title'), intent: get('intent') };
}

/**
 * content/blog の記事（dir は試験用）。ファイル名（日付から始まる）の順。
 * turbopackIgnore：Next 16.4 の Turbopack は、dir のような変わるパスの読み書きを「プロジェクト全体を関数に入れる」と警告し、
 * 実際に全体を入れてしまう。content/blog は next.config.ts の outputFileTracingIncludes で関数に入れてあるので、ここは追わせない
 */
export function readExistingPosts(dir = BLOG_DIR) {
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return [];
  return fs
    .readdirSync(/*turbopackIgnore: true*/ dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => parsePostMeta(fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, f), 'utf8'), f));
}

/** バイグラムの Dice 係数。既存記事と似すぎたタイトルを弾く。 */
function similarity(a, b) {
  const grams = (s) => {
    const t = s.replace(/[\s　「」『』（）()・、。]/g, '');
    const out = new Set();
    for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit += 1;
  return (2 * hit) / (A.size + B.size);
}

/** 題材の id（記事の slug と同じ。カテゴリ＋検索意図のハッシュ） */
export const topicId = (t) => t.id || slugify(t.intent, t.category);

/** Claude が足した題材は、検査に通らなかった回数がこれに達したら使わない（同じ題材で毎日落ちないように） */
export const AUTO_TOPIC_MAX_FAILURES = 2;

/**
 * 季節の題材を選んでよい期間（日本時間の月日。from〜to の両端を含む。年をまたぐ期間は from > to）。
 * 題材の題名か検索語にこの語があれば、この期間の外の日には選ばない（retired にはしない。次の季節にまた選べる）。
 * 2026-12-07 夜：Claude が足した季節の題材（花見・七夕など）が、季節外れの日に記事になるのを防ぐ（期間は依頼の側で決めたもの）。
 * 用意した題材（scripts/topics.mjs）にも、保存ずみの足した題材にも、読み込むときにこの語で当てる（保存の中身は書き換えない）。
 * ここに無い季節の題材は、題材を出させるときに Claude が出した期間（題材の season）を使う
 */
export const SEASON_WINDOWS = [
  { name: '冬至', words: ['冬至'], from: '12-01', to: '12-22' },
  { name: '節分', words: ['節分', '恵方巻'], from: '01-15', to: '02-03' },
  { name: '花見', words: ['花見'], from: '03-10', to: '04-15' },
  { name: 'こどもの日', words: ['こどもの日', '子どもの日', '子供の日', '端午'], from: '04-20', to: '05-05' },
  { name: '七夕', words: ['七夕'], from: '06-20', to: '07-07' },
  { name: '土用の丑の日', words: ['土用の丑', '丑の日'], from: '07-10', to: '07-31' },
  { name: '月見', words: ['月見', '十五夜', '中秋'], from: '09-01', to: '09-30' },
];
/** 季節の期間の長さの上限（日）。これより長い期間は季節の題材として扱わない（形の誤りとして候補を捨てる） */
export const SEASON_WINDOW_MAX_DAYS = 92;

const MONTH_DAY = /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
/** 月日（MM-DD）を、うるう年の1月1日から数えた日（0〜365）に。ありえない日（02-30 など）は null */
function dayOfYear(md) {
  if (typeof md !== 'string' || !MONTH_DAY.test(md)) return null;
  const [m, d] = md.split('-').map(Number);
  const t = Date.UTC(2024, m - 1, d);
  if (new Date(t).getUTCMonth() !== m - 1) return null;
  return Math.round((t - Date.UTC(2024, 0, 1)) / 86400000);
}

/** 期間 { from, to }（MM-DD）が正しい形か：ありえる日で、長さが SEASON_WINDOW_MAX_DAYS 日まで */
export function isSeasonWindow(w) {
  if (!w || typeof w !== 'object') return false;
  const a = dayOfYear(w.from);
  const b = dayOfYear(w.to);
  if (a === null || b === null) return false;
  return ((b - a + 366) % 366) + 1 <= SEASON_WINDOW_MAX_DAYS;
}

/**
 * 題材を選んでよい期間。題名・検索語に SEASON_WINDOWS の語があればその期間（決まった期間が先）。
 * 無ければ題材の season（Claude が出した期間。保存のときに確かめてある）。どちらも無ければ null（いつでも選べる）
 */
export function seasonWindowOf(t) {
  const text = `${t?.title ?? ''} ${t?.intent ?? ''}`.normalize('NFKC');
  const hit = SEASON_WINDOWS.find((s) => s.words.some((w) => text.includes(w)));
  if (hit) return { from: hit.from, to: hit.to };
  if (isSeasonWindow(t?.season)) return { from: t.season.from, to: t.season.to };
  return null;
}

/** その日（YYYY-MM-DD、日本時間）に選んでよい題材か（季節の期間の中か、季節の題材でない） */
export function inSeason(t, date) {
  const w = seasonWindowOf(t);
  if (!w) return true;
  const md = String(date).slice(5, 10);
  return w.from <= w.to ? md >= w.from && md <= w.to : md >= w.from || md <= w.to;
}

/**
 * 使える「足した題材」（blog/state/topics-auto.json）を、使う順に並べる。
 * まだ書いていない・retired でない・その日に落ちていない・検査に落ちた回数が AUTO_TOPIC_MAX_FAILURES 未満のもの。
 * date（YYYY-MM-DD）を渡したときは、その日に季節の期間の外の題材も除く（inSeason。retired にはしない）。
 * 古い順（createdAt）。一度落ちたものは、落ちていないものの後ろへ（落ちた日の古い順）。
 */
export function usableAutoTopics(autoTopics, existing, { exclude = new Set(), failures = [], date } = {}) {
  const usedIntents = new Set(existing.map((p) => p.intent).filter(Boolean));
  const usedSlugs = new Set(existing.map((p) => p.slug));
  const staticIntents = new Set(topics.map((t) => t.intent));
  const failed = new Map();
  for (const f of failures) {
    // API の失敗など（kind: error）は題材のせいではないので数えない
    if (f?.kind === 'error') continue;
    const cur = failed.get(f.topicId) ?? { count: 0, last: '' };
    failed.set(f.topicId, { count: cur.count + 1, last: f.date > cur.last ? f.date : cur.last });
  }
  return autoTopics
    // retired：あとから強めた確かめに通らなかった題材（scripts/blog-topics.mjs の rescreenAutoTopics。消さずに印だけ付ける）
    .filter((t) => t && t.intent && t.category && t.title && !t.retired)
    .filter((t) => !usedIntents.has(t.intent) && !staticIntents.has(t.intent) && !usedSlugs.has(topicId(t)))
    .filter((t) => !exclude.has(topicId(t)) && (failed.get(topicId(t))?.count ?? 0) < AUTO_TOPIC_MAX_FAILURES)
    .filter((t) => !date || inSeason(t, date))
    .map((t) => ({ t, f: failed.get(topicId(t)) }))
    .sort((a, b) => {
      if (Boolean(a.f) !== Boolean(b.f)) return a.f ? 1 : -1;
      if (a.f && b.f && a.f.last !== b.f.last) return a.f.last < b.f.last ? -1 : 1;
      const ca = String(a.t.createdAt ?? '');
      const cb = String(b.t.createdAt ?? '');
      if (ca !== cb) return ca < cb ? -1 : 1;
      return topicId(a.t) < topicId(b.t) ? -1 : 1;
    })
    .map(({ t }) => ({ ...t, source: 'auto' }));
}

/**
 * まだ書いていない題材の数（用意した題材＋使える足した題材）。題材を足すかどうか（30本未満）に使う。
 * date を渡したときは、その日に季節の期間の外の題材を数えない（いま記事にできる題材の数。季節が来れば、また数える）
 */
export function countUnusedTopics(existing, autoTopics = [], failures = [], date) {
  const usedIntents = new Set(existing.map((p) => p.intent).filter(Boolean));
  return (
    topics.filter((t) => !usedIntents.has(t.intent) && (!date || inSeason(t, date))).length +
    usableAutoTopics(autoTopics, existing, { failures, date }).length
  );
}

/**
 * まだ書いていないトピックを選ぶ。
 * 1. scripts/topics.mjs（人が用意した題材）を先に、これまでどおりの選び方で（直近3本と別カテゴリを優先・日付で決定的に）。
 * 2. 書き終えたら、Claude が足した題材（autoTopics）を古い順に（直近3本と別カテゴリのものがあれば先に）。
 * 3. どちらも無ければ null。
 * どちらも、その日に季節の期間の外の題材（冬至・花見・七夕など。SEASON_WINDOWS と題材の season）は選ばない（retired にはしない。次の季節に選ぶ）。
 * exclude は、その日に検査に通らなかった題材の id（同じ日に同じ題材を試さない。予備の回・同じ回の2つ目以降）。
 * offset は、日付で選ぶ位置をずらす数（ふだんは 0。0 のときは、これまでと同じ題材になる）。
 */
export function pickTopic(existing, { date = todayJst(), offset = 0, exclude = new Set(), autoTopics = [], failures = [] } = {}) {
  const usedIntents = new Set(existing.map((p) => p.intent).filter(Boolean));
  const unused = topics.filter((t) => !usedIntents.has(t.intent) && !exclude.has(topicId(t)) && inSeason(t, date));
  // カテゴリが連続しないよう、直近の記事と別カテゴリを優先する
  const recentCategories = existing.slice(-3).map((p) => p.file);

  if (unused.length > 0) {
    const preferred = unused.filter(
      (t) => !recentCategories.some((f) => f.includes(`-${t.category}-`)),
    );
    const pool = preferred.length > 0 ? preferred : unused;
    // 日付で決定的に選ぶ（同じ日に二重実行しても同じ記事になる）
    const seed = Number(date.replace(/-/g, ''));
    return pool[(seed + offset) % pool.length];
  }

  const auto = usableAutoTopics(autoTopics, existing, { exclude, failures, date });
  if (auto.length === 0) return null;
  return auto.find((t) => !recentCategories.some((f) => f.includes(`-${t.category}-`))) ?? auto[0];
}

export function slugify(intent, category) {
  const romaji = intent
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .join('-');
  // 日本語はそのままだと長いので、カテゴリ＋ハッシュで安定した slug にする
  let h = 0;
  for (let i = 0; i < romaji.length; i += 1) h = (h * 31 + romaji.charCodeAt(i)) >>> 0;
  return `${category}-${h.toString(36)}`;
}

function escapeYaml(s) {
  return String(s).replace(/"/g, '\\"');
}

/* ───────────── プロンプト ───────────── */

/** 内部リンク先の中身。リンクの文言を合わせられるよう、生成時に伝える */
const linkPages = {
  '/unagi': '鰻（上焼き鰻・白焼き）のページ',
  '/yakitori': '焼き鳥のページ',
  '/menu': '商品一覧と価格',
  '/takeout': '持ち帰り・全国発送・あたため直しのご案内',
  '/about': '店の歩み（トリハルについて）',
  '/access': '店舗・アクセス（地図・営業時間）',
  '/seasonal': '季節限定の商品（クリスマスチキンなど）。季節の行事や食べ方の一般論のリンク先には使わない',
};

function buildSystemPrompt(FACTS) {
  return `あなたは、和歌山市南大工町にある焼き鳥・鰻の持ち帰り専門店「トリハル」の公式サイトで、読みものを書く書き手です。

## 店について（この一覧にあることだけを事実として書いてよい）
${FACTS.facts.map((f) => `- ${f}`).join('\n')}

店舗情報:
- 店名: ${FACTS.shop.name}（${FACTS.shop.legalName}）
- 住所: ${FACTS.shop.address}（${FACTS.shop.landmark}）
- 電話: ${FACTS.shop.tel}
- 営業時間: ${FACTS.shop.hours}／定休日: ${FACTS.shop.closedDays}

## 絶対に書いてはいけないこと
${FACTS.forbidden.map((f) => `- ${f}`).join('\n')}

上のどれかに当てはまりそうな内容は、書かずに省いてください。「わからないことは書かない」が最優先のルールです。
一般的な料理の知識（鰻の焼き方、部位の特徴、行事の由来など）は書いてかまいませんが、断定を避けるべきところは「〜と言われています」「地域によって異なります」といった書き方にしてください。健康効果・効能は書かないでください。

## 店について書くときの決まり
- トリハルについて書いてよいのは、上の一覧にあることだけです。一覧にない理由・工夫・こだわり・手順・味・日持ちを、推測で付け足さないでください。
- 一般的な料理の知識を書くのはかまいませんが、それを「トリハルではこうしている」とは書かないでください。
- 店にたずねないとわからないこと（保存できる期間、その日の品揃えなど）は、「店頭またはお電話でお尋ねください」と案内してください。

## 文章のトーン
- 老舗だからこそ出せる、静かな自信。淡々と、しかし具体的に。
- 大げさな広告コピーは使わない。「究極」「絶品」「感動の」のような表現は禁止。
- 一文は短く。60文字を目安に。
- 敬体（です・ます）で統一する。
- 職人が書いているというより、店のことをよく知っている書き手が落ち着いて説明している調子。

## 書き方の決まり
- 見出しは ## と ### のみを使う（# は使わない）。
- 冒頭に見出しは置かず、200〜300字ほどの導入から始める。
- ## 見出しは4〜6本。それぞれの下に2〜4段落。
- 箇条書きは使いすぎない（多くても2か所まで）。
- 本文中に、指定された内部リンクを自然な文脈で必ず入れる。Markdownのリンク記法 [表示テキスト](/パス) を使う。指定されたパス以外にはリンクしない。
- 見出しの中にはリンクを入れない。
- 記事末尾に「## トリハルのご案内」といった見出しは作らない（サイト側で自動的に付きます）。
- 全体で1,600〜2,600字程度。文字数を稼ぐための繰り返しはしない。`;
}

function buildUserPrompt(topic, existingTitles) {
  const links = categoryLinks[topic.category] ?? ['/menu', '/access'];
  return `次の記事を書いてください。

- テーマ: ${topic.title}
- 想定している検索: 「${topic.intent}」
- 切り口: ${topic.angle}
- 本文に必ず入れる内部リンク（2〜3本。リンクの文言は、リンク先の中身に合わせる）:
${links.map((l) => `  - ${l} … ${linkPages[l] ?? ''}`).join('\n')}

すでに公開している記事のタイトル（内容が重ならないようにしてください）:
${existingTitles.length ? existingTitles.map((t) => `- ${t}`).join('\n') : '（まだありません）'}

次の形式のJSONだけを返してください。前後に説明文やコードフェンスを付けないでください。

{
  "title": "32文字以内。検索意図に沿い、具体的であること。「トリハル」を無理に入れない",
  "description": "80〜120文字。この記事で何がわかるかを説明する",
  "tags": ["3〜5個", "日本語の短い語"],
  "body": "Markdown本文。## と ### の見出しを使う"
}`;
}

/* ───────────── 生成 ───────────── */

function extractJson(text) {
  const trimmed = text.trim().replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('JSONが見つかりませんでした');
  return JSON.parse(trimmed.slice(start, end + 1));
}

/**
 * 記事の題名・本文で弾く表現（validate() が使う。題材を足すとき＝scripts/blog-topics.mjs も同じ一覧で弾く）。
 * 2026-12-07 に validate() の中から外へ出しただけで、中身は変えていない。
 */
export const BANNED = [
  { re: /店内でお召し上が|イートイン|客席をご用意|店内飲食|お席/, msg: '店内飲食に触れています' },
  { re: /オンラインショップ|通販サイト|カートに入れ|ネット注文|オンラインで注文/, msg: '通販サイトに触れています' },
  {
    re: /疲労回復|夏バテに効|滋養強壮|健康に良|健康にいい|栄養|スタミナ|精がつ|体にいい|体に良い/,
    msg: '健康・栄養の効能に踏み込んでいます',
  },
  { re: /究極|絶品|最高品質|感動の|至高|極上/, msg: '大げさな広告表現があります' },
  { re: /\d{4}年\d{1,2}月\d{1,2}日|今年の土用の丑の日は\d/, msg: '年によって変わる日付を書いています' },
  { re: /創業\s*\d{4}\s*年|明治\d+年に創業/, msg: '未確認の創業年を書いています' },
  { re: /[0-9０-９]\s*代目/, msg: '「〇代目」という未確認の表現があります' },

  /* ── 鰻・焼き鳥の工程の取り違え ── */
  {
    re: /骨ごと|骨まで軟らか|骨まで柔らか|骨も食べ/,
    msg: '骨の扱いが事実と違います（中骨は外して骨せんべいにしています）',
  },
  {
    re: /タレに漬け込|タレにつけ込|一晩漬け|マリネ/,
    msg: 'タレの工程が事実と違います（漬け込むのではなく、くぐらせて焼くのを繰り返します）',
  },
  { re: /冷凍で(お|ご)?届け|冷凍便|真空パック/, msg: '確認できていない配送・包装の形態です' },
  {
    re: /(焼き鳥|やきとり|串)[^。]{0,15}竹皮|竹皮[^。]{0,15}(焼き鳥|やきとり|串)/,
    msg: '竹皮に載せて包むと確認できているのは蒲焼だけです',
  },
  {
    re: /日持ち|保存がき|保存が効|冷凍(保存|も可能|できます|が可能)|常温で(保存|置|も大丈夫|構いません)|翌日(まで|中|の朝まで)/,
    msg: '保存できる期間や方法を書いています（店では目安を示していません）',
  },

  /* ── 事実より強い言い方 ── */
  {
    re: /予約(は)?不要|確実に(ご)?用意(でき|いた|し)|常時(置|並|販売)|毎日確実|必ず(あり|並|ご用意)|開店直後/,
    msg: '品揃えや予約について、事実より強い言い方をしています',
  },
  {
    re: /(120|百二十|百)年[^。]{0,24}(同じ場所|鰻を(焼|扱|捌)|うなぎを(焼|扱|捌)|持ち帰り専門|火が絶え)/,
    msg: '120年以上続いているのは商いです（創業の地は西ノ店で、いまは南大工町）',
  },

  /* ── 店の実績・人気の創作 ── */
  {
    re: /問い合わせが増え|注文が増え|ご予約が殺到|人気(です|があります|の商品)|よく売れ|リピーター|常連(の方|さん)/,
    msg: '店の実績や人気を創作しています',
  },
  { re: /評判|口コミ|お客様の声|喜ばれています|好評/, msg: '口コミ・評価に触れています' },

  /* ── 分量の断定 ── */
  {
    re: /[0-9０-９一二三四五六七八九十]\s*人前|[0-9０-９]\s*人分|夫婦(ふたり|二人)で分け|に適した量|ちょうどよい量|人で一尾|一人\s*[0-9０-９一二三四五六七八九十]+\s*[〜～~-]?\s*[0-9０-９]*\s*本|[0-9０-９]+\s*[〜～~]\s*[0-9０-９]+\s*(本|尾)/,
    msg: '確認できていない分量を断定しています',
  },

  /* ── data/menu.ts にない価格 ── */
  {
    /* data/menu.ts にある額のみ許可（焼き鳥194/216/238、う肝324、鰻3,800〜） */
    re: /(?<![0-9,])(?!194|216|238|324|3,800|3800)[0-9][0-9,]{2,}\s*円/,
    msg: 'data/menu.ts にない価格を書いています',
  },
];

function validate(article, existing) {
  const errors = [];
  if (!article.title || typeof article.title !== 'string') errors.push('title がありません');
  if (!article.description || String(article.description).length < 40)
    errors.push('description が短すぎます');
  if (!article.body || String(article.body).length < 900) errors.push('body が短すぎます');
  if (!Array.isArray(article.tags) || article.tags.length === 0) errors.push('tags がありません');

  if (article.title) {
    for (const p of existing) {
      if (p.title && similarity(article.title, p.title) > 0.62) {
        errors.push(`既存記事「${p.title}」とタイトルが似すぎています`);
        break;
      }
    }
  }

  const body = String(article.body ?? '');
  if (/^#\s/m.test(body)) errors.push('本文に h1（#）が含まれています');
  if (!/\]\(\/(unagi|yakitori|menu|takeout|about|access|seasonal)/.test(body))
    errors.push('内部リンクが本文にありません');

  // 事実の取り違えを機械的に拾える範囲でチェック
  const banned = BANNED;
  for (const b of banned) {
    if (b.re.test(body) || b.re.test(String(article.title))) errors.push(b.msg);
  }

  /*
   * 「刷毛」は否定形なら正しい（鰻も焼き鳥も刷毛では塗らない）。肯定形で書かれている文だけを弾く。
   * 「串打ち」は鰻の話のときだけ弾く（鰻は串を打って焼かない）。焼き鳥は「串は手で刺している」
   * （data/verified-facts.json）ので、焼き鳥の串打ちは正しい。以前はどちらも弾いていたため、
   * 題材「串を手で刺すということ（焼き鳥 串打ち 手作業）」が 11/25・11/29 に必ず落ちていた。
   * 文の中に鰻・焼き鳥のどちらがあるかで決め、どちらも無い文は、本文でそれより前にいちばん近く
   * 出てきたほうとみなす（どちらも無ければ鰻とみなして弾く）。
   */
  {
    const UNAGI = /鰻|うなぎ|ウナギ|蒲焼|白焼/g;
    const YAKITORI = /焼き鳥|やきとり|焼鳥|ヤキトリ|鶏|ねぎ串|ねぎま|ささみ|砂ずり|砂肝|手羽|せせり|ハツ|なんこつ|もも串/g;
    const lastIndex = (re, s) => {
      let at = -1;
      for (const m of s.matchAll(re)) at = m.index;
      return at;
    };
    let offset = 0;
    for (const sentence of body.split(/[。\n]/)) {
      const start = offset;
      offset += sentence.length + 1;
      const negated = /ではなく|ではありません|ません|しない|使わ(ず|ない)|なく、/.test(sentence);
      if (negated) continue;
      if (/刷毛/.test(sentence)) {
        errors.push(`「${sentence.trim().slice(0, 34)}」— タレは刷毛で塗りません（鍋のタレにくぐらせます）`);
        break;
      }
      if (!/串を打|串打ち/.test(sentence)) continue;
      const hasUnagi = lastIndex(UNAGI, sentence) !== -1;
      const hasYakitori = lastIndex(YAKITORI, sentence) !== -1;
      let unagi;
      if (hasUnagi !== hasYakitori) unagi = hasUnagi;
      else if (hasUnagi && hasYakitori) unagi = true; // 両方ある文は、鰻の串打ちと読めるので弾く
      else {
        const before = body.slice(0, start);
        unagi = lastIndex(UNAGI, before) >= lastIndex(YAKITORI, before);
      }
      if (unagi) {
        errors.push(`「${sentence.trim().slice(0, 34)}」— 鰻は串を打って焼きません（串を手で刺すのは焼き鳥）`);
        break;
      }
    }
  }

  /*
   * 開き方の取り違え。関東が背開き、関西が腹開き。
   * 当店は和歌山なので腹開きで、「背から開く」とは書かない。
   */
  // 「関東は背開き、関西は腹開き」という正しい並びを誤検出しないよう、
  // 関東〜腹開きの間に「背」が入らない場合だけを取り違えとみなす
  if (/関東[^。背]{0,10}腹開き/.test(body) || /関西[^。腹]{0,10}背開き/.test(body)) {
    errors.push('開き方が逆です（関東が背開き、関西が腹開き）');
  }
  for (const sentence of body.split(/[。\n]/)) {
    if (!/背[かはにを]?ら?開|背開き/.test(sentence)) continue;
    // 「関東は背開き」という一般論の説明は正しいので通す
    if (/関東/.test(sentence)) continue;
    errors.push(`「${sentence.trim().slice(0, 34)}」— 当店は腹開きです（背開きは関東）`);
    break;
  }

  /*
   * あたため直しに酒や水を加えない（味が変わるため、店頭でもそう伝えている）。
   * 「お酒は加えない」のような否定形は通す。
   */
  for (const sentence of body.split(/[。\n]/)) {
    if (!/(酒|みりん|水)[^。]{0,8}(ふり|振り|かけ|加え|そそ|注)/.test(sentence)) continue;
    const negated = /ません|ではなく|しない|加えない|かけない|不要|避け/.test(sentence);
    if (!negated) {
      errors.push(`「${sentence.trim().slice(0, 34)}」— あたため直しに酒や水は加えません（そのまま温めます）`);
      break;
    }
  }

  /* 単独の「ダレ」は誤り。複合語（秘伝ダレ・自家製ダレ）だけ許す */
  {
    const wrong = [...body.matchAll(/.{0,4}ダレ/g)]
      .map((m) => m[0])
      .filter((s) => !/(秘伝|自家製|継ぎ足し)ダレ/.test(s));
    if (wrong.length) {
      errors.push(`「${wrong[0]}」— 単独では「タレ」と書いてください`);
    }
  }

  /* タレを熟成させているとは確認していない */
  if (/タレ[^。]{0,10}熟成|熟成[^。]{0,6}タレ|熟成ダレ|熟成具合/.test(body)) {
    errors.push('タレを熟成させているとは確認できていません');
  }

  /*
   * 蒸す工程。「関東では蒸してから焼く」という一般論は正しいが、
   * トリハルが蒸すとは確認できていない（「捌き、蒸し、焼く」と書いたことがある）。
   */
  for (const sentence of body.split(/[。\n]/)) {
    if (!/蒸(し|す|さ)/.test(sentence) || /蒸し暑/.test(sentence)) continue;
    if (/関東|関西|一般|言われ|とされ|傾向|地域|有無|かどうか|蒸すか/.test(sentence)) continue;
    errors.push(`「${sentence.trim().slice(0, 34)}」— トリハルが蒸すとは確認できていません`);
    break;
  }

  /* 部位と価格の取り違え（とり肝を、う肝串の324円と書いたことがある） */
  const partPrices = [
    [/ももなんこつ/g, 194], [/ヤゲン/g, 216], [/ハツ/g, 216], [/せせり/g, 238], [/う肝/g, 324],
    [/もも/g, 194], [/むね/g, 194], [/ねぎ/g, 194], [/(?<!竹)皮/g, 194], [/とり肝|鶏肝|レバー/g, 194],
    [/ささみ/g, 194], [/砂ずり|砂肝/g, 194], [/手羽先/g, 194],
  ];
  for (const clause of body.split(/[。、\n]/)) {
    const yen = /([0-9][0-9,]*)\s*円/.exec(clause);
    if (!yen) continue;
    // 価格の直前にいちばん近く書かれた部位を、その価格の部位とみなす
    let nearest = null;
    for (const [re, price] of partPrices) {
      for (const m of clause.slice(0, yen.index).matchAll(re)) {
        if (!nearest || m.index > nearest.index) nearest = { index: m.index, name: m[0], price };
      }
    }
    if (nearest && nearest.price !== Number(yen[1].replace(/,/g, ''))) {
      errors.push(`「${clause.trim().slice(0, 34)}」— ${nearest.name}は${nearest.price}円です`);
      break;
    }
  }

  /* リンク先がサイトにあるか（存在しないページや、崩れたリンクを書いたことがある） */
  const pages = new Set([
    '/', '/unagi', '/yakitori', '/menu', '/takeout', '/about', '/access', '/seasonal', '/faq', '/blog',
    ...existing.map((p) => `/blog/${p.slug}`),
  ]);
  for (const m of body.matchAll(/\]\(([^)\s]*)\)/g)) {
    if (/^https?:\/\//.test(m[1]) || pages.has(m[1].replace(/[#?].*$/, ''))) continue;
    errors.push(`リンク先「${m[1]}」はサイトにありません`);
    break;
  }
  if (/^#{2,3}\s[^\n]*\]\(/m.test(body)) errors.push('見出しの中にリンクがあります');

  /* 文末を「です・ます」にそろえる（だ・である調の記事が混ざったことがある） */
  {
    const sentences = body
      .split('\n')
      .filter((line) => line.trim() && !/^\s*(#|-|\*|>|\d+\.)/.test(line))
      .join('')
      .split('。')
      .map((s) => s.trim())
      .filter(Boolean);
    const polite = sentences.filter((s) =>
      /(です|ます|ません|でした|ました|でしょう|ましょう|ください)[」』）)]*$/.test(s),
    );
    if (sentences.length >= 10 && polite.length / sentences.length < 0.5) {
      errors.push('文末を「です・ます」にそろえてください');
    }
  }

  /*
   * 内部リンクの文言が遷移先の内容と合っているか。
   * 「季節ごとの食べ方」で /seasonal に飛ばすような食い違いを防ぐ。
   */
  const linkRules = {
    '/unagi': /鰻|うなぎ|蒲焼|白焼き|備長炭|炭火|捌/,
    '/yakitori': /焼き鳥|やきとり|串|備長炭|炭火|鶏/,
    '/menu': /商品|品書き|メニュー|価格|値段|一覧|骨せんべい|う肝|品/,
    '/takeout': /持ち帰|テイクアウト|発送|温め|お渡し|包/,
    '/about': /トリハル|店|老舗|仕事|歴史|創業/,
    '/access': /店舗|アクセス|場所|地図|南大工町|営業時間|行き方/,
    // /seasonal は季節「限定商品」のページ。「季節ごとの食べ方」のような一般論に使わせない
    '/seasonal': /季節の(一品|商品|限定)|季節限定|土用|お盆|年末年始|旬の|クリスマス/,
  };
  for (const m of body.matchAll(/\[([^\]]+)\]\((\/[a-z-]+)\)/g)) {
    const [, text, href] = m;
    const rule = linkRules[href];
    if (rule && !rule.test(text)) {
      errors.push(`リンクの文言「${text}」が遷移先 ${href} の内容と合っていません`);
      break;
    }
  }

  return errors;
}

/* ───────────── Claude の呼び出し（書く・直す・事実確認で共通） ───────────── */

/**
 * 1M トークンあたりの値段（ドル。2026-12 時点。Haiku 5.5 はプロンプトが 100K トークン以下のときの値段。キャッシュの書き込みは5分の分）。
 * 実行の記録の usage.costUsd（目安）にだけ使う
 */
const PRICES = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
};
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

/**
 * 1回の実行で Claude を呼んだ記録。実行の記録に usage（呼び出しごとのトークン・キャッシュ・目安の費用）と、
 * 安全網が働いたときは modelFallback（{ step, from, to, status, message, times }）を入れる（summary）
 */
export function createMeter() {
  const calls = [];
  const fallbacks = [];
  return {
    calls,
    fallbacks,
    record(step, model, res, ms) {
      const u = res?.usage ?? {};
      calls.push({
        step,
        model,
        stop: res?.stop_reason ?? null,
        ...(res?.stop_details?.category ? { category: res.stop_details.category } : {}),
        seconds: Math.round(ms / 100) / 10,
        ...Object.fromEntries(USAGE_KEYS.map((k) => [k, u[k] ?? 0])),
      });
    },
    fallback(event) {
      fallbacks.push(event);
    },
    summary() {
      if (calls.length === 0 && fallbacks.length === 0) return {};
      const byModel = {};
      let cost = 0;
      let priced = true;
      for (const c of calls) {
        const m = (byModel[c.model] ??= { calls: 0, ...Object.fromEntries(USAGE_KEYS.map((k) => [k, 0])) });
        m.calls += 1;
        for (const k of USAGE_KEYS) m[k] += c[k];
        const p = PRICES[c.model.replace(/-\d{8}$/, '')];
        if (!p) {
          priced = false;
          continue;
        }
        cost +=
          (c.input_tokens * p.input + c.output_tokens * p.output + c.cache_creation_input_tokens * p.cacheWrite + c.cache_read_input_tokens * p.cacheRead) / 1e6;
      }
      return {
        usage: { calls: calls.length, byModel, ...(priced ? { costUsd: Math.round(cost * 1e5) / 1e5 } : {}), steps: calls },
        ...(fallbacks.length ? { modelFallback: { ...fallbacks[0], times: fallbacks.length } } : {}),
      };
    },
  };
}

/** 要求の形が受け付けられなかったか（HTTP 400 invalid_request_error・404 not_found_error）。429・5xx・時間切れ・打ち切りは違う */
export function isRequestShapeError(err) {
  const type = err?.type ?? err?.error?.error?.type ?? null;
  if (err?.status === 400) return type === null || type === 'invalid_request_error';
  if (err?.status === 404) return type === null || type === 'not_found_error';
  return false;
}

/**
 * Claude を1回呼ぶ（書く・直す・事実確認）。build(model) が要求の中身（model のほか）を作る。
 * 考える量のあるモデル（Haiku 5.5 など）はストリーミングで呼び、最後のメッセージ（finalMessage）を使う。前のモデルは前と同じ messages.create。
 * 安全網：model が FALLBACK_MODEL でなく、要求が 400 invalid_request_error・404 not_found_error で受け付けられなかったときだけ、
 * 同じ1歩を FALLBACK_MODEL と前の形（build(FALLBACK_MODEL)）で1度だけ呼び直し、meter に残す（実行の記録の modelFallback）。
 * 429・5xx・時間切れ（SDK の再試行に任せる）・refusal・max_tokens・検査の不合格では呼び直さない（その回の失敗になる）
 */
async function callClaude(client, { step, model, build, signal, meter }) {
  const once = async (m) => {
    const body = { model: m, ...build(m) };
    const t0 = Date.now();
    const res = acceptsEffort(m)
      ? await client.messages.stream(body, { signal }).finalMessage()
      : await client.messages.create(body, { signal });
    meter?.record(step, m, res, Date.now() - t0);
    return res;
  };
  try {
    return await once(model);
  } catch (err) {
    if (model === FALLBACK_MODEL || !isRequestShapeError(err)) throw err;
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    meter?.fallback({ step, from: model, to: FALLBACK_MODEL, status: err.status, message, at: new Date().toISOString() });
    return once(FALLBACK_MODEL);
  }
}

/**
 * 最後まで出た答え（stop_reason が end_turn）の本文。考える分のブロック（thinking）が先に来ることがあるので、text のブロックだけを読む。
 * max_tokens（途中で切れた）・refusal（断られた。stop_details.category を添える）などは、その回の失敗にする（途中の文は使わない・保存しない）
 */
function finishedText(res, what) {
  if (res?.stop_reason !== 'end_turn') {
    const category = res?.stop_details?.category;
    throw new Error(`${what}が最後まで出ませんでした（${res?.stop_reason ?? '不明'}${category ? `：${category}` : ''}）`);
  }
  return res.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

/**
 * 記事を1本生成し、モデルの出力をそのまま返す。
 * 直しのときは、前回の出力と問題点を続けて渡し、その記事を直させる
 * （前回の記事を見せずに「直して」と頼むと、一から別の記事を書き、別の問題が出る）。
 */
async function generate(client, topic, existing, attempt, previous, { model, facts, signal, meter }) {
  const messages = [{ role: 'user', content: buildUserPrompt(topic, existing.map((p) => p.title)) }];
  if (previous) {
    messages.push(
      { role: 'assistant', content: previous.text },
      {
        role: 'user',
        content: [
          'この記事には次の問題がありました。指摘された箇所を直し、同じJSON形式で全文を返してください。',
          '- 「確認できている事実には記載されていません」などと、裏づけが無いと指摘された文は、言い換えずに削ってください。',
          '- トリハルについての文を新しく書き足さないでください。理由・工夫・こだわり・様子の推測は、言い換えても同じ指摘になります。',
          '- 分量が足りなくなったら、トリハルのこととしてではなく、一般的な料理の知識や行事の説明で補ってください。',
          '',
          '指摘：',
          ...previous.errors.map((f) => `- ${f}`),
        ].join('\n'),
      },
    );
  }

  const system = buildSystemPrompt(facts);
  const res = await callClaude(client, {
    step: previous ? 'fix' : 'write',
    model,
    // max_tokens・考える量（Haiku 5.5）／temperature（前の形）は writerSettings。messages は最後が user（prefill なし）
    build: (m) => ({ ...writerSettings(m, attempt), system: systemFor(m, system), messages }),
    signal,
    meter,
  });
  return finishedText(res, '記事');
}

/* ───────────── 事実確認 ───────────── */

function buildFactCheckPrompt(FACTS) {
  return `あなたは、和歌山市南大工町にある焼き鳥・鰻の持ち帰り専門店「トリハル」の公式サイトで、公開前の記事の事実確認を担当しています。

## 店について確認できている事実（これがすべてです）
${FACTS.facts.map((f) => `- ${f}`).join('\n')}

## 確認のしかた
記事の中で、トリハル（この店・当店）について述べている文を一つずつ読み、上の事実で裏づけられないことを言い切っている文を、すべて探してください。

裏づけがないとみなすもの:
- 店の焼き方・タレの使い方・仕込み・包み方について、上にない工夫や理由を書いている（例：持ち帰りを見越してタレを濃くしている）
- 商品の味・食感・日持ち・保存期間を、上にないのに言い切っている
- 価格・品揃え・予約・営業について、上と違うこと、または上より強いことを書いている
- 店の歴史や様子について、上にないことを書いている

対象外:
- 一般的な料理の知識や行事の説明で、トリハルのこととして書いていないもの
- 上の事実を言い換えただけのもの

該当する文がなければ、unsupported は空の配列にしてください。`;
}

/** 事実確認の結果の形（構造化出力で、この形のJSONだけを返させる） */
const factCheckSchema = {
  type: 'object',
  properties: {
    unsupported: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sentence: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['sentence', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['unsupported'],
  additionalProperties: false,
};

/**
 * 店について書いた文が、事実の一覧で裏づけられるかを別の呼び出しで確かめる。
 * 正規表現では拾えない創作（「持ち帰りを見越してタレを調整している」など）を止めるため。
 */
async function factCheck(client, article, { model, facts, signal, meter }) {
  const system = buildFactCheckPrompt(facts);
  const messages = [{ role: 'user', content: `次の記事を確認してください。\n\n# ${article.title}\n\n${article.body}` }];
  const res = await callClaude(client, {
    step: 'factCheck',
    model,
    // max_tokens・考える量は checkSettings。答えの形は構造化出力（output_config.format）
    build: (m) => {
      const s = checkSettings(m);
      return {
        ...s,
        system: systemFor(m, system),
        messages,
        output_config: { ...(s.output_config ?? {}), format: { type: 'json_schema', schema: factCheckSchema } },
      };
    },
    signal,
    meter,
  });
  return JSON.parse(finishedText(res, '事実確認')).unsupported;
}

/** 本文の中で、中身の無い見出し（次の見出しか本文の終わりがすぐ来る）の数 */
function emptySections(body) {
  const lines = body.split('\n').filter((l) => l.trim());
  let n = 0;
  lines.forEach((l, i) => {
    if (/^#{2,3}\s/.test(l) && (i === lines.length - 1 || /^#{2,3}\s/.test(lines[i + 1]))) n += 1;
  });
  return n;
}

/**
 * 事実確認で裏づけが無いとされた文を、本文から取り除く。
 *
 * 11/12〜12/01 の失敗の大半は、書き直させるたびに別の推測の文が増えて3回とも落ちる形だった。
 * 削るだけなら新しい主張は増えない。ただし、次のときは削らずに null を返し、書き直しに回す。
 * - 指摘の文が本文に見つからない（言い換えられている）・短すぎる
 * - 見出し・箇条書き・引用の行、またはリンクを含む文
 * - 削った文のすぐ後ろの文が「つまり」「そのため」などで始まる（前の文を受けているので、意味が崩れる）
 * - 中身の無い見出しができる
 */
function pruneSentences(body, sentences) {
  const CONNECTIVE = /^(つまり|だからこそ|そのため|そのうえで|それゆえ|その結果|そうした|こうした|このように|そのように|これが|これは|それが|それは|この|その)/;
  let out = body;
  const removed = [];
  for (const raw of sentences) {
    const s = String(raw).trim().replace(/^[「『"]+|[」』"]+$/g, '').replace(/[。．]+$/, '').trim();
    if (s.length < 8) return null;
    const at = out.indexOf(s);
    if (at === -1) return null;
    const lineStart = out.lastIndexOf('\n', at - 1) + 1;
    const nextNewline = out.indexOf('\n', at);
    const lineEnd = nextNewline === -1 ? out.length : nextNewline;
    if (/^\s*(#|-|\*|>|\d+\.)/.test(out.slice(lineStart, lineEnd))) return null;
    const start = Math.max(lineStart, out.lastIndexOf('。', at - 1) + 1);
    const period = out.indexOf('。', at + s.length);
    const end = period !== -1 && period < lineEnd ? period + 1 : lineEnd;
    const target = out.slice(start, end);
    if (/\]\(/.test(target)) return null;
    const following = out.slice(end, lineEnd).trimStart();
    if (CONNECTIVE.test(following)) return null;
    removed.push(target.trim());
    out = out.slice(0, start) + out.slice(end);
  }
  out = out
    .split('\n')
    .map((l) => (/^\s*$/.test(l) ? '' : l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (emptySections(out) > emptySections(body)) return null;
  return { body: out, removed };
}

/* ───────────── 1日1本の流れ（Vercel Cron と手元で共通） ───────────── */

/**
 * Claude API のクライアント（キーが無ければ null）。応答が返り始めるまで最長 CALL_TIMEOUT_MS、再試行は1回（429・5xx など）。
 * ストリーミングの呼び出し（考える量のあるモデル）は、返り始めたあとは CALL_TIMEOUT_MS では切れない（SDK は fetch の間だけを計る）。
 * 呼び出しの長さは、実行の残り時間（deadline）の signal で区切る（writeTopic の call）。
 */
export function createClient(apiKey = process.env.ANTHROPIC_API_KEY) {
  return apiKey ? new Anthropic({ apiKey, timeout: CALL_TIMEOUT_MS, maxRetries: 1 }) : null;
}

/** content/blog に書く保存先（手元・GitHub Actions の legacy）。Vercel の関数では scripts/blog-blob.mjs の BlobStore */
export function fileStore(dir = BLOG_DIR) {
  return {
    kind: 'file',
    async todaysPost(date) {
      const p = readExistingPosts(dir).find((x) => x.file.startsWith(date));
      return p ? { slug: p.slug, title: p.title } : null;
    },
    async acquireLock() {
      return { ok: true, ref: null };
    },
    async listExisting() {
      return readExistingPosts(dir);
    },
    async save({ filename, content }) {
      // 手元・legacy だけで使う（Vercel の関数では使わない）。turbopackIgnore は readExistingPosts と同じ理由
      fs.mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true });
      fs.writeFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, filename), content, 'utf8');
      return { location: `content/blog/${filename}` };
    },
    async release() {},
    // 手元・legacy には、足した題材も、落ちた題材の記録も無い（scripts/topics.mjs の題材だけを使う。もとのとおり）
    async listAutoTopics() {
      return [];
    },
    async topicFailures() {
      return [];
    },
    async failedTopicsToday() {
      return new Set();
    },
    async recordTopicFailures() {},
  };
}

/** 公開する記事のファイル（前付き Markdown）。content/blog と Vercel Blob で同じ形（Blob の記事は、そのまま content/blog に移せる） */
export function buildPostFile({ article, slug, date, topic }) {
  const tags = article.tags.slice(0, 5).map((t) => `"${escapeYaml(t)}"`).join(', ');

  const frontmatter = [
    '---',
    `title: "${escapeYaml(article.title)}"`,
    `slug: "${slug}"`,
    `description: "${escapeYaml(article.description)}"`,
    `publishedAt: "${date}"`,
    `updatedAt: "${date}"`,
    `category: "${topic.category}"`,
    `intent: "${escapeYaml(topic.intent)}"`,
    `tags: [${tags}]`,
    '---',
    '',
  ].join('\n');

  return `${frontmatter}${String(article.body).trim()}\n`;
}

/**
 * 1回の実行で試す題材の数の上限（2026-12-07 夕から。依頼者「下書きせずにそのまま反映」：
 * 検査に通らなかった記事は公開も下書きもせず、同じ回のうちに別の題材で書き直す）
 */
export const MAX_TOPIC_ATTEMPTS = 3;

/** 次の題材を始めてよいか：経過＋1.3×（いちばん長くかかった題材）＋60秒 が、実行の時間の枠（runBudgetMs）より短いときだけ */
export function canStartAnotherTopic(elapsedMs, longestMs, runBudgetMs) {
  return elapsedMs + 1.3 * longestMs + 60_000 < runBudgetMs;
}

/**
 * 次の直し（書く＋事実確認の1回）を始めてよいか：経過＋1.2×（いちばん長くかかった1回）が、実行の時間の枠（runBudgetMs）より短いときだけ。
 * 2026-12-07 夜、考える量 high の Haiku 5.5 にしたとき（1回に1〜2分かかる）。終わらない直しを始めて、打ち切り（deadline）で払うだけにしない
 */
export function canStartAnotherRound(elapsedMs, longestRoundMs, runBudgetMs) {
  return elapsedMs + 1.2 * longestRoundMs < runBudgetMs;
}

/**
 * 1日1本の流れ。Vercel Cron（app/api/cron/daily-post/route.ts。保存先は BlobStore）と、
 * このファイルを直接動かしたとき（保存先は fileStore＝content/blog）で同じ。
 *
 *   1. その日（日本時間）の記事があれば、何もしない（Blob のときは Blob と content/blog の両方を見る）
 *   2. その日の鍵を取る（Blob のとき。同時に2つ動かさない）
 *   3. まだ書いていない題材を選ぶ（pickTopic：用意した題材が先、次に足した題材。その日に落ちた題材は選ばない。
 *      1つも無ければ replenish で題材を足してから選ぶ）→ 書かせる → 機械の検査 → 事実確認（裏づけの無い文は、まず削って確かめ直す）。
 *      通らなければ、指摘を添えて同じ記事を直させる（1回目＋最大 MAX_REVISIONS 回）
 *   4. 通った記事だけを、そのまま公開する（下書きにしない）。通らなければ公開せず、原稿と指摘は実行の記録にだけ残し、
 *      時間が足りれば別の題材で 3 をやり直す（1回の実行で最大 MAX_TOPIC_ATTEMPTS 題材）。通らなかった題材は記録する
 *      （store.recordTopicFailures。その日はもう選ばない）
 *
 * budgetMs：これを過ぎたら、新しい直しを始めない。runBudgetMs：次の題材・次の直しを始めてよいかの枠（canStartAnotherTopic・canStartAnotherRound）。
 * deadline（時刻）：これを過ぎたら、呼び出し中の Claude API も打ち切る。replenish：題材が1つも無いときに1回だけ呼ぶ（題材を足す）。
 * 返す形：{ status: published | skipped | failed | dry-run, reason, failureKind（checks＝検査に通らなかった・error・no-topic）,
 *          date, model, effort, checkEffort, topic, topicId, slug, title, filename, attempts, problems（試行ごとの指摘）, removed（削った文）,
 *          remainingTopics, topicAttempts（通らなかった題材ごとの原稿と指摘）, topicsTried, replenish, content（dry-run）,
 *          usage（Claude を呼んだ回数・トークン・キャッシュ・目安の費用 costUsd・呼び出しごとの steps）, modelFallback（安全網が働いたとき）, durationMs }
 */
export async function runDailyPost({
  store,
  facts,
  client = createClient(),
  model = MODEL,
  now = new Date(),
  dryRun = false,
  topicOffset = 0,
  budgetMs = Infinity,
  runBudgetMs = budgetMs,
  deadline = Infinity,
  replenish = /** @type {null | ((a: { existing: any[] }) => Promise<{ status: string; reason?: string; added?: any[] }>)} */ (null),
  slot = 'main',
  log = /** @type {{ log: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }} */ (console),
}) {
  const started = Date.now();
  const date = todayJst(now);
  const effort = acceptsEffort(model) ? WRITE_EFFORT : null;
  const checkEffort = acceptsEffort(model) ? CHECK_EFFORT : null;
  // Claude を呼んだ記録（トークン・キャッシュ・目安の費用・安全網）。実行の記録の usage・modelFallback になる
  const meter = createMeter();
  const run = {
    store, facts, client, model, effort, date, dryRun, topicOffset, budgetMs, runBudgetMs, deadline, replenish, slot, log, started, meter, about: {},
  };
  const done = (r) => ({ date, model, effort, checkEffort, ...run.about, ...r, ...meter.summary(), durationMs: Date.now() - started });

  if (!client) return done({ status: 'failed', reason: 'ANTHROPIC_API_KEY が設定されていません。' });

  const today = await store.todaysPost(date);
  if (today) {
    return done({ status: 'skipped', reason: `${date} の記事はすでにあります。何もしません。`, slug: today.slug, title: today.title });
  }

  const lock = dryRun ? { ok: true, ref: null } : await store.acquireLock(date);
  if (!lock.ok) return done({ status: 'skipped', reason: lock.reason });

  try {
    return done(await writePost(run));
  } catch (err) {
    return done({ status: 'failed', reason: err instanceof Error ? err.message : String(err) });
  } finally {
    if (lock.ref) await store.release(lock.ref);
  }
}

/** 題材を選んで書かせる（runDailyPost の中身）。通らなければ、時間の許すかぎり別の題材で（最大 MAX_TOPIC_ATTEMPTS） */
async function writePost(run) {
  const { store, date, dryRun, topicOffset, runBudgetMs, replenish, slot, log, started } = run;
  // ファイル名（日付から始まる）の順。直近の記事のカテゴリを避けるのに使う
  const existing = [...(await store.listExisting())].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  // その日に検査に通らなかった題材（予備の回が、朝に落ちた題材をもう一度選ばないように）
  const exclude = new Set(await store.failedTopicsToday(date));
  const failures = await store.topicFailures();
  let autoTopics = await store.listAutoTopics();

  /** 通らなかった題材（原稿と指摘。公開も下書きもせず、実行の記録にだけ残す） */
  const tried = [];
  let longest = 0;
  let replenished = false;
  try {
    for (let n = 0; n < MAX_TOPIC_ATTEMPTS; n += 1) {
      if (n > 0 && !canStartAnotherTopic(Date.now() - started, longest, runBudgetMs)) {
        log.warn(`時間が足りないため、${n + 1}つ目の題材は試しません（予備の回で別の題材を試します）`);
        break;
      }
      let topic = pickTopic(existing, { date, offset: topicOffset, exclude, autoTopics, failures });
      if (!topic && replenish && !replenished) {
        // 今日選べる題材が1つも無い（使い切った・残りが季節の期間の外）→ この場で1回だけ題材を足してから選び直す（ふだんは毎朝の slot=topics が先に足している）
        replenished = true;
        log.log('まだ書いていない題材のうち、今日選べるものがありません。題材を足します（scripts/blog-topics.mjs）');
        const r = await replenish({ existing }).catch((e) => ({ status: 'failed', reason: e instanceof Error ? e.message : String(e) }));
        run.about.replenish = { status: r.status, reason: r.reason, added: Array.isArray(r.added) ? r.added.length : 0 };
        autoTopics = await store.listAutoTopics();
        topic = pickTopic(existing, { date, offset: topicOffset, exclude, autoTopics, failures });
      }
      if (!topic) {
        if (n === 0) {
          // 何もせずに緑で終わると、題材が尽きたことに誰も気づかない。失敗にして知らせる
          return {
            status: 'failed',
            failureKind: 'no-topic',
            reason: 'まだ書いていない題材のうち、今日選べるものがありません（scripts/topics.mjs の題材も、足した題材も使い切ったか、残りが季節の期間の外です。題材を足す回の記録 blog/runs/<日付>/…-topics-… を見てください）。',
          };
        }
        log.warn('ほかに試せる題材がありません');
        break;
      }

      const remaining = countUnusedTopics(existing, autoTopics, failures, date);
      if (remaining <= TOPICS_WARN_AT) {
        log.log(`::warning::まだ書いていない題材が残り${remaining}本です（今日の分を含む）。30本を切ると、毎朝の slot=topics が Claude に題材を足させます。`);
      }
      const id = topicId(topic);
      run.about = {
        ...run.about,
        topic: { title: topic.title, category: topic.category, intent: topic.intent, source: topic.source ?? 'static' },
        topicId: id,
        remainingTopics: remaining,
      };

      const t0 = Date.now();
      const r = await writeTopic(run, topic, existing);
      longest = Math.max(longest, Date.now() - t0);
      if (r.status === 'published' || r.status === 'dry-run') {
        return { ...r, topicsTried: n + 1, ...(tried.length ? { topicAttempts: tried } : {}) };
      }
      tried.push({
        topicId: id,
        title: topic.title,
        category: topic.category,
        intent: topic.intent,
        source: topic.source ?? 'static',
        status: r.status,
        reason: r.reason,
        attempts: r.attempts,
        problems: r.problems,
        removed: r.removed,
        seconds: Math.round((Date.now() - t0) / 1000),
        ...(r.article ? { article: r.article } : {}),
      });
      exclude.add(id);
      // 一度も書けなかった（API の失敗など）ときは、別の題材でも同じなので、ここでやめる（予備の回でやり直す）
      if (r.status === 'error') break;
    }
  } finally {
    // 通らなかった題材を記録する（その日はもう選ばない。足した題材は AUTO_TOPIC_MAX_FAILURES 回で使わない）
    if (tried.length > 0 && !dryRun) {
      const at = new Date().toISOString();
      await store
        .recordTopicFailures(
          tried.map((t) => ({
            topicId: t.topicId,
            intent: t.intent,
            title: t.title,
            source: t.source,
            date,
            slot,
            at,
            kind: t.status === 'rejected' ? 'checks' : 'error',
            reasons: (t.problems.at(-1)?.errors ?? []).slice(0, 3),
          })),
        )
        .catch((e) => log.warn(`通らなかった題材を記録できませんでした: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  const checks = tried.some((t) => t.status === 'rejected');
  return {
    status: 'failed',
    failureKind: checks ? 'checks' : 'error',
    reason: checks
      ? `${tried.length}つの題材で試しましたが、検査・事実確認に通る記事になりませんでした。何も公開していません（下書きも作りません。原稿と指摘はこの記録の topicAttempts）。`
      : `記事を書けませんでした（Claude API の失敗など）。何も公開していません。`,
    attempts: tried.reduce((s, t) => s + (t.attempts ?? 0), 0),
    problems: tried.at(-1)?.problems ?? [],
    topicsTried: tried.length,
    topicAttempts: tried,
  };
}

/**
 * 1つの題材で書かせて検査し、通れば保存する（もとの main() の流れ）。
 * 返す形：published・dry-run（通った）／rejected（書けたが検査・事実確認に通らなかった。最後の原稿つき）／error（一度も書けなかった）
 */
async function writeTopic(run, topic, existing) {
  const { store, facts, client, model, effort, date, dryRun, budgetMs, runBudgetMs, deadline, log, started, meter } = run;
  const slug = topicId(topic);

  log.log(`テーマ: ${topic.title}（${topic.category}／${topic.intent}${topic.source === 'auto' ? '／足した題材' : ''}）`);
  log.log(`モデル: ${model}${effort ? `（書く・直す・事実確認の考える量: ${effort}）` : ''}`);

  // 呼び出しごとに渡すもの。deadline があれば、その時刻で Claude API の呼び出しを打ち切る（1回の呼び出しの上限＝実行の残り時間）
  const call = () => ({
    model,
    facts,
    meter,
    signal: Number.isFinite(deadline) ? AbortSignal.timeout(Math.max(1000, deadline - Date.now())) : undefined,
  });

  let article = null;
  let previous = null;
  let lastCandidate = null;
  let attempts = 0;
  const problems = [];
  const removed = [];
  // いちばん長くかかった1回（書く＋事実確認）。次の直しを始めてよいかに使う（canStartAnotherRound）
  let longestRound = 0;
  let roundStarted = null;
  for (let attempt = 0; attempt <= MAX_REVISIONS; attempt += 1) {
    if (roundStarted !== null) longestRound = Math.max(longestRound, Date.now() - roundStarted);
    if (attempt > 0 && Date.now() - started > budgetMs) {
      log.warn(`時間の上限（${Math.round(budgetMs / 1000)}秒）を過ぎたため、${attempt + 1}回目は試しません`);
      break;
    }
    if (attempt > 0 && !canStartAnotherRound(Date.now() - started, longestRound, runBudgetMs)) {
      log.warn(`残りの時間では${attempt + 1}回目が終わらない見込みのため、試しません（いちばん長かった1回：${Math.round(longestRound / 1000)}秒）`);
      break;
    }
    roundStarted = Date.now();
    attempts = attempt + 1;

    let text;
    try {
      text = await generate(client, topic, existing, attempt, previous, call());
    } catch (err) {
      log.warn(`生成に失敗しました（${attempt + 1}回目）: ${err.message}`);
      problems.push({ attempt: attempt + 1, errors: [`生成に失敗しました: ${err.message}`] });
      continue;
    }

    let candidate = null;
    let errors;
    try {
      candidate = extractJson(text);
      errors = validate(candidate, existing);
    } catch {
      errors = ['出力がJSONとして読み取れませんでした。JSONだけを返してください。'];
    }

    // 機械的な検証を通ったものだけ、事実確認にかける
    if (errors.length === 0) {
      const describe = (list) => list.map((u) => `「${u.sentence.trim().slice(0, 40)}」— ${u.reason}`);
      try {
        let unsupported = await factCheck(client, candidate, call());
        // 裏づけが無いとされた文は、まず削ってみる（書き直させると別の推測が増える）。
        // 削った記事も機械の検証と事実確認を通ったときだけ使う
        if (unsupported.length > 0) {
          const pruned = pruneSentences(candidate.body, unsupported.map((u) => u.sentence));
          if (pruned) {
            const prunedCandidate = { ...candidate, body: pruned.body };
            const prunedErrors = validate(prunedCandidate, existing);
            if (prunedErrors.length === 0) {
              const again = await factCheck(client, prunedCandidate, call());
              log.log(
                `裏づけの無い${pruned.removed.length}文を削りました（${attempt + 1}回目）: ${pruned.removed.map((s) => `「${s.slice(0, 40)}」`).join(' ')}` +
                  `→ もう一度の事実確認で指摘 ${again.length}件`,
              );
              removed.push(...pruned.removed);
              candidate = prunedCandidate;
              text = JSON.stringify(prunedCandidate, null, 2);
              unsupported = again;
            } else {
              log.log(`裏づけの無い文を削ると検証に通らないため、書き直しに回します: ${prunedErrors.join(' / ')}`);
            }
          }
        }
        errors = describe(unsupported);
      } catch (err) {
        log.warn(`事実確認に失敗しました（${attempt + 1}回目）: ${err.message}`);
        problems.push({ attempt: attempt + 1, errors: [`事実確認に失敗しました: ${err.message}`] });
        continue;
      }
    }

    if (errors.length === 0) {
      article = candidate;
      break;
    }
    log.warn(`検証に通りませんでした（${attempt + 1}回目）: ${errors.join(' / ')}`);
    problems.push({ attempt: attempt + 1, errors });
    lastCandidate = candidate ?? { unparsed: text.slice(0, 20000) };
    if (text.trim()) previous = { text, errors };
  }

  if (!article) {
    // 書けたが検査に通らなかった → rejected（公開しない・下書きにもしない。原稿は実行の記録に残す）。一度も書けなかった（API の失敗など）→ error
    return {
      status: lastCandidate ? 'rejected' : 'error',
      reason: `${attempts}回試しましたが、公開できる記事になりませんでした。`,
      attempts,
      problems,
      removed,
      ...(lastCandidate ? { article: lastCandidate } : {}),
    };
  }

  const filename = `${date}-${slug}.md`;
  const content = buildPostFile({ article, slug, date, topic });
  const result = { slug, filename, title: article.title, attempts, problems, removed };

  if (dryRun) return { status: 'dry-run', ...result, content };

  const saved = await store.save({ date, slug, filename, content, title: article.title });
  return { status: 'published', ...result, ...saved };
}

/* ───────────── 手元・GitHub Actions（legacy）から直接動かしたとき：content/blog に書く ───────────── */

async function main() {
  const result = await runDailyPost({
    store: fileStore(),
    facts: readFacts(),
    dryRun: DRY_RUN,
    // GitHub Actions のジョブは 10 分で切れる（npm ci・ビルドの分を残す）
    budgetMs: 6 * 60 * 1000,
  });

  switch (result.status) {
    case 'skipped':
      console.log(result.reason);
      return;
    case 'dry-run':
      console.log('--- DRY RUN ---');
      console.log(result.filename);
      console.log(result.content);
      return;
    case 'published':
      console.log(`書き出しました: content/blog/${result.filename}`);
      console.log(`タイトル: ${result.title}`);
      return;
    default:
      console.error(result.reason);
      process.exitCode = 1;
  }
}

export { validate, pruneSentences, similarity };

// 検証だけをテストから読み込めるよう、また Vercel の関数から読み込めるよう、直接実行されたときだけ記事を生成する
// （process.argv[1] は node が絶対パスにしている。path.resolve を使うと、Vercel のビルドがプロジェクト全体を関数に入れてしまう）
const isMain = /[\\/]scripts[\\/]generate-blog-post\.mjs$/i.test(process.argv[1] ?? '');
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
