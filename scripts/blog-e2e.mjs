/**
 * 毎日の自動投稿（Vercel Cron の中身）の試験。npm run blog:test
 *
 * 本物の Claude API・Vercel Blob・content/blog は使わない（お金も通信も使わない。今日の日付・公開中の記事にもよらない）：
 *   - Claude API … 偽のクライアント（プロンプトから、検査に通る記事を組み立てて返す）
 *   - Vercel Blob … メモリーの中（scripts/blog-blob.mjs の memoryBlobOps）
 *   - content/blog … 一時フォルダに作った架空の記事2本
 * 確かめること：公開・同じ日の2回目・Git の記事がある日・鍵（実行中／古い鍵の引き継ぎ）・検査に通らない日（試行は 1＋MAX_REVISIONS 回）・
 * API の失敗・時間の上限・題材のずらし・モデルごとの設定（effort・max_tokens・temperature）・Blob の記事も「既存」に数える・
 * 実行の記録の名前・content/blog に書く保存先（手元・legacy）
 * 2026-12-07 夕から：下書きにしない（落ちた記事は公開せず、同じ回のうちに別の題材で。最大3題材・時間の枠）・その日に落ちた題材は選ばない・
 * 題材を足す（scripts/blog-topics.mjs：30本未満で足す／30本以上は Claude を呼ばない・候補の確かめ・鍵・消さずに足す・失敗の記録・
 * 題材が尽きたらその場で足して公開・用意した題材が先）
 * 2026-12-07 夜から：季節の題材は期間の外の日に選ばない（retired にしない・季節が来ればまた選ぶ）・Claude が出した期間の確かめ・
 * 題材の呼び出しは考える量 medium・出力が上限（max_tokens）で止まったら途中の答えは使わず、候補を半分にして1度だけ頼み直す
 * 2026-12-07 夜（2）：書く・直す・事実確認を Haiku 5.5 に（要求の形そのもの：考える量 high・adaptive・max_tokens 64000・ストリーミング・
 * temperature なし・system のキャッシュの印）・考える分のブロックが先の答え・max_tokens と refusal はその回の失敗（公開しない）・
 * 安全網（400・404 のときだけ前のモデルと前の形で1度だけ呼び直し、記録に modelFallback）・実行の記録の usage（トークン・キャッシュ・費用）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AUTO_TOPICS_PATH,
  BlobStore,
  LOCK_STALE_MS,
  TOPIC_FAILURES_PATH,
  TOPICS_LOCK_PATH,
  lockPath,
  memoryBlobOps,
  parseRunPath,
  postPath,
  runPath,
} from './blog-blob.mjs';
import {
  CATEGORIES,
  CATEGORY_LABELS,
  TITLE_DICE_MAX,
  TOPICS_MIN_UNUSED,
  TOPICS_MODEL,
  candidateSeason,
  checkTopicCandidate,
  intentsOverlap,
  recordTopicsRun,
  replenishTopics,
  rescreenAutoTopics,
  screenCandidates,
  topicSettings,
} from './blog-topics.mjs';
import {
  AUTO_TOPIC_MAX_FAILURES,
  FALLBACK_MODEL,
  MAX_REVISIONS,
  MAX_TOPIC_ATTEMPTS,
  MODEL,
  acceptsEffort,
  buildPostFile,
  canStartAnotherRound,
  canStartAnotherTopic,
  checkSettings,
  countUnusedTopics,
  isRequestShapeError,
  writerSettings,
  fileStore,
  inSeason,
  parsePostMeta,
  pickTopic,
  readExistingPosts,
  runDailyPost,
  seasonWindowOf,
  similarity,
  slugify,
  todayJst,
  topicId,
  usableAutoTopics,
} from './generate-blog-post.mjs';
import { topics } from './topics.mjs';

const facts = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'verified-facts.json'), 'utf8'));

// 試験の「今日」（日本時間 2031-04-10 9:20）。本当の今日とは関係しない
const NOW = new Date('2031-04-10T00:20:00Z');
const DATE = '2031-04-10';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'toriharu-blog-e2e-'));
let dirCount = 0;

/** 架空の content/blog（前日・前々日の記事2本）。extra で今日の記事なども足せる */
function makeContentDir(extra = []) {
  const dir = path.join(tmpRoot, `content-${++dirCount}`);
  fs.mkdirSync(dir, { recursive: true });
  const posts = [
    { file: '2031-04-08-yakitori-test1.md', slug: 'yakitori-test1', title: '試験の記事その一：炭のはなし', intent: '試験 炭 その一' },
    { file: '2031-04-09-unagi-test2.md', slug: 'unagi-test2', title: '試験の記事その二：竹皮のはなし', intent: '試験 竹皮 その二' },
    ...extra,
  ];
  for (const p of posts) {
    const date = p.file.slice(0, 10);
    fs.writeFileSync(
      path.join(dir, p.file),
      `---\ntitle: "${p.title}"\nslug: "${p.slug}"\ndescription: "試験"\npublishedAt: "${date}"\nupdatedAt: "${date}"\ncategory: "unagi"\nintent: "${p.intent}"\ntags: ["試験"]\n---\n本文です。\n`,
    );
  }
  return dir;
}

const LINK_TEXT = {
  '/unagi': '鰻のページ',
  '/yakitori': '焼き鳥のページ',
  '/menu': '商品一覧と価格',
  '/takeout': '持ち帰りのご案内',
  '/about': 'トリハルの歩み',
  '/access': '店舗とアクセス',
  '/seasonal': '季節限定の商品',
};

/** プロンプト（テーマ・内部リンク）から、機械の検査に通る記事を組み立てる */
function articleFromPrompt(prompt, { title, extra = '' } = {}) {
  const theme = /- テーマ: (.+)/.exec(prompt)?.[1] ?? '試験';
  const links = [...prompt.matchAll(/^\s+- (\/[a-z]+) … /gm)].map((m) => m[1]);
  assert.ok(links.length >= 2, 'プロンプトに内部リンクの指定がある');
  const para = [
    '炭で焼く料理には、ほかの焼き方では出しにくい香りがあると言われています。',
    '焼き加減は、素材の厚みや脂の量によって変わります。',
    '家で食べるときは、買ってきたものを無理に作り変えないのがよいでしょう。',
    '分からないことは、店頭またはお電話でお尋ねください。',
  ].join('');
  const sections = ['焼き方の基本', '香りのこと', '家で楽しむときに', '選ぶときの目安'].map(
    (h, i) => `## ${h}\n\n${para}${para}\n\n${links[i % links.length] ? `詳しくは[${LINK_TEXT[links[i % links.length]]}](${links[i % links.length]})をご覧ください。` : ''}`,
  );
  return {
    title: title ?? theme,
    description: `${theme}について、一般的な知識と、家で楽しむときの考え方を順に説明します。分からないことは店頭でお尋ねください。`,
    tags: ['試験', '炭火'],
    body: `${para}${para}${extra}\n\n${sections.join('\n\n')}`,
  };
}

/** SDK の APIError と同じ形の失敗（status・type・error の本文） */
function apiError(status, type) {
  return Object.assign(new Error(`${status} {"type":"error","error":{"type":"${type}","message":"試験用"}}`), {
    status,
    type,
    error: { type: 'error', error: { type, message: '試験用' } },
  });
}

/**
 * 偽の Claude クライアント。呼び出しを記録する。
 * write(prompt, n)：書く呼び出しへの返事（記事のオブジェクト）。check(article)：事実確認の返事（unsupported の配列）。
 * fail：常に投げる（API の失敗）。
 * topics(params, n)：題材を足す呼び出しへの返事（候補の配列）。topicsFail：題材を足す呼び出しだけ投げる。
 * topicsStop(n)：題材を足す n 回目の呼び出しの stop_reason（max_tokens のときは、答えの JSON を途中で切って返す）
 * writeStop(n)・checkStop(n)：書く・事実確認の n 回目の stop_reason（max_tokens・refusal でも、最後まで書いた答えを返す＝それでも使わないことを確かめる）
 * reject(params, { kind, streamed })：投げる失敗（apiError など）を返すと、その呼び出しで投げる（kind：write・check・topics）
 * ストリーミングの答え（Haiku 5.5 など）は、考える分のブロック（中身は空）が先頭に来る。usage は system のキャッシュの印を見て、
 * 同じ system の2回目からを cache_read に数える
 */
function fakeClient({
  write,
  check = () => [],
  fail = false,
  topics: topicReply = () => [],
  topicsFail = false,
  topicsStop = () => 'end_turn',
  writeStop = () => 'end_turn',
  checkStop = () => 'end_turn',
  reject = () => null,
} = {}) {
  const calls = [];
  let writes = 0;
  let checks = 0;
  let topicCalls = 0;
  const cached = new Set();
  const usageFor = (params) => {
    const sys = Array.isArray(params.system) ? params.system : null;
    const marked = sys?.at(-1)?.cache_control?.type === 'ephemeral';
    const key = sys ? sys.map((b) => b.text).join('') : null;
    const hit = marked && cached.has(key);
    if (marked) cached.add(key);
    return {
      input_tokens: marked ? 800 : 4800,
      output_tokens: 2000,
      cache_creation_input_tokens: marked && !hit ? 4000 : 0,
      cache_read_input_tokens: hit ? 4000 : 0,
    };
  };
  const finished = (stop, streamed, text, usage) => ({
    stop_reason: stop,
    ...(stop === 'refusal' ? { stop_details: { type: 'refusal', category: 'general_harms' } } : {}),
    usage,
    content: [...(streamed ? [{ type: 'thinking', thinking: '', signature: 'test' }] : []), { type: 'text', text }],
  });
  async function create(params, opts, streamed) {
    calls.push({ params, opts, streamed });
    if (fail) throw new Error('API の試験用の失敗');
    const kind = params.output_config?.format?.schema?.properties?.topics ? 'topics' : params.output_config?.format ? 'check' : 'write';
    const rejected = reject(params, { kind, streamed });
    if (rejected) throw rejected;
    if (kind === 'topics') {
      topicCalls += 1;
      if (topicsFail) throw new Error('題材の API の試験用の失敗');
      const stop = topicsStop(topicCalls);
      const text = JSON.stringify({ topics: topicReply(params, topicCalls) });
      return {
        stop_reason: stop,
        usage: { input_tokens: 9000, output_tokens: stop === 'max_tokens' ? params.max_tokens : 3000 },
        // Haiku 5.5 などは、考える分のブロック（中身は空）が先頭に来る。上限で止まった答えは、JSON の途中で切れている
        content: [
          { type: 'thinking', thinking: '', signature: 'test' },
          { type: 'text', text: stop === 'max_tokens' ? text.slice(0, Math.floor(text.length * 0.6)) : text },
        ],
      };
    }
    if (kind === 'check') {
      checks += 1;
      return finished(checkStop(checks, params), streamed, JSON.stringify({ unsupported: check(params) }), usageFor(params));
    }
    writes += 1;
    const prompt = params.messages[0].content;
    const article = write ? write(prompt, writes, params) : articleFromPrompt(prompt);
    return finished(writeStop(writes, params), streamed, JSON.stringify(article), usageFor(params));
  }
  return {
    calls,
    get topicCalls() {
      return topicCalls;
    },
    messages: {
      create: (params, opts) => create(params, opts, false),
      // ストリーミング（Haiku 5.5 などの呼び出し）。SDK の MessageStream と同じく、finalMessage() で最後のメッセージを返す
      stream: (params, opts) => ({ finalMessage: () => create(params, opts, true) }),
    },
  };
}

const quiet = { log() {}, warn() {}, error() {} };

function setup({ extraLocal = [], ops = memoryBlobOps() } = {}) {
  const dir = makeContentDir(extraLocal);
  const store = new BlobStore({ ops, readLocal: () => readExistingPosts(dir), parseMeta: parsePostMeta });
  return { dir, ops, store };
}

// モデルは本番と同じ既定（MODEL＝claude-haiku-5-5）。前のモデルの形を確かめる試験だけ model を渡す
const run = (store, client, more = {}) => runDailyPost({ store, facts, client, now: NOW, log: quiet, ...more });

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`ok   ${name}`);
  } catch (e) {
    results.push(`FAIL ${name}\n     ${e instanceof Error ? e.stack : e}`);
    process.exitCode = 1;
  }
}

await test('日本時間の日付', () => {
  assert.equal(todayJst(NOW), DATE);
  assert.equal(todayJst(new Date('2031-04-09T15:00:00Z')), '2031-04-10');
  assert.equal(todayJst(new Date('2031-04-09T14:59:59Z')), '2031-04-09');
});

await test('公開：Blob に1本保存・鍵は消える・記事は content/blog と同じ形', async () => {
  const { ops, store, dir } = setup();
  const client = fakeClient();
  const r = await run(store, client);
  assert.equal(r.status, 'published', r.reason);
  assert.equal(r.attempts, 1);
  assert.equal(client.calls.length, 2, '書く1回＋事実確認1回');
  const p = postPath(DATE, r.slug);
  assert.equal(r.location, p);
  assert.ok(ops.files.has(p));
  assert.ok(!ops.files.has(lockPath(DATE)), '鍵は消える');
  const meta = parsePostMeta(ops.files.get(p).body, `${DATE}-${r.slug}.md`);
  assert.equal(meta.slug, r.slug);
  assert.equal(meta.title, r.title);
  const topic = topics.find((t) => t.intent === meta.intent);
  assert.ok(topic, '題材の intent が前付けに入る');
  assert.equal(r.slug, slugify(topic.intent, topic.category));
  assert.equal(r.filename, `${DATE}-${r.slug}.md`);
  // 書いた中身は buildPostFile の形（Git に移すときは content/blog/<filename> に置くだけ）
  assert.match(ops.files.get(p).body, /^---\ntitle: ".+"\nslug: ".+"\ndescription: ".+"\npublishedAt: "2031-04-10"\nupdatedAt: "2031-04-10"\ncategory: "[a-z]+"\nintent: ".+"\ntags: \[.+\]\n---\n/);
  assert.equal(readExistingPosts(dir).length, 2, 'content/blog には書かない');
});

await test('同じ日の2回目は何もしない（API を呼ばない）', async () => {
  const { store } = setup();
  assert.equal((await run(store, fakeClient())).status, 'published');
  const client = fakeClient();
  const r = await run(store, client);
  assert.equal(r.status, 'skipped');
  assert.equal(client.calls.length, 0);
  const today = await store.todaysPost(DATE);
  assert.equal(today.source, 'blob');
  assert.ok(today.title, '予備の回の確認に使う題名が読める');
});

await test('content/blog にその日の記事がある日は何もしない（手書き・legacy の記事）', async () => {
  const { store, ops } = setup({
    extraLocal: [{ file: `${DATE}-wakayama-hand.md`, slug: 'wakayama-hand', title: '手書きの記事', intent: '手書き' }],
  });
  const client = fakeClient();
  const r = await run(store, client);
  assert.equal(r.status, 'skipped');
  assert.equal(r.slug, 'wakayama-hand');
  assert.equal(client.calls.length, 0);
  assert.equal(ops.files.size, 0);
});

await test('実行中の鍵（15分以内）があれば何もしない・人の鍵は消さない', async () => {
  const { store, ops } = setup();
  await ops.create(lockPath(DATE), JSON.stringify({ runId: 'other' }), 'application/json');
  const client = fakeClient();
  const r = await run(store, client);
  assert.equal(r.status, 'skipped');
  assert.match(r.reason, /実行中/);
  assert.equal(client.calls.length, 0);
  assert.ok(ops.files.has(lockPath(DATE)));
});

await test('古い鍵（15分より前）は引き継いで公開し、最後に消す', async () => {
  const { store, ops } = setup();
  await ops.create(lockPath(DATE), JSON.stringify({ runId: 'stale' }), 'application/json');
  ops.age(lockPath(DATE), LOCK_STALE_MS + 60_000);
  const r = await run(store, fakeClient());
  assert.equal(r.status, 'published', r.reason);
  assert.ok(!ops.files.has(lockPath(DATE)));
});

await test(`検査に通らない日：1題材 1＋${MAX_REVISIONS} 回 × ${MAX_TOPIC_ATTEMPTS} 題材試して failed（何も公開しない・下書きも作らない・原稿と指摘は記録に）`, async () => {
  assert.equal(MAX_REVISIONS, 4);
  assert.equal(MAX_TOPIC_ATTEMPTS, 3);
  const { store, ops } = setup();
  // 毎回「絶品」（禁止の広告表現）を入れてくる
  const client = fakeClient({ write: (prompt) => articleFromPrompt(prompt, { extra: '絶品の香りです。' }) });
  const r = await run(store, client);
  assert.equal(r.status, 'failed');
  assert.equal(r.failureKind, 'checks');
  assert.equal(r.topicsTried, MAX_TOPIC_ATTEMPTS);
  assert.equal(r.topicAttempts.length, MAX_TOPIC_ATTEMPTS);
  assert.equal(new Set(r.topicAttempts.map((t) => t.topicId)).size, MAX_TOPIC_ATTEMPTS, '毎回別の題材');
  assert.equal(r.attempts, MAX_TOPIC_ATTEMPTS * (1 + MAX_REVISIONS));
  assert.equal(client.calls.length, MAX_TOPIC_ATTEMPTS * (1 + MAX_REVISIONS), '機械の検査で落ちるので事実確認は呼ばない');
  for (const t of r.topicAttempts) {
    assert.equal(t.status, 'rejected');
    assert.equal(t.attempts, 1 + MAX_REVISIONS);
    assert.equal(t.problems.length, 1 + MAX_REVISIONS);
    assert.ok(t.problems.every((p) => p.errors.some((e) => /広告表現/.test(e))));
    assert.ok(t.article?.body.includes('絶品'), '題材ごとに最後の原稿を記録に残す');
  }
  assert.equal(r.article, undefined, '下書きとして返さない');
  // 2回目からは前回の原稿と指摘を添えて直させる（題材ごと）
  assert.equal(client.calls[0].params.messages.length, 1);
  assert.equal(client.calls[1].params.messages.length, 3);
  assert.match(client.calls[1].params.messages[2].content, /広告表現/);
  assert.equal(client.calls[1 + MAX_REVISIONS].params.messages.length, 1, '2つ目の題材は一から');
  assert.equal([...ops.files.keys()].filter((k) => k.startsWith('blog/posts/') || k.startsWith('blog/drafts/')).length, 0);
  assert.ok(!ops.files.has(lockPath(DATE)));
  // 落ちた題材を記録する（その日はもう選ばない）
  const failures = JSON.parse(ops.files.get(TOPIC_FAILURES_PATH).body).failures;
  assert.deepEqual(failures.map((f) => f.topicId).sort(), r.topicAttempts.map((t) => t.topicId).sort());
  assert.ok(failures.every((f) => f.kind === 'checks' && f.date === DATE && f.slot === 'main' && f.reasons.length > 0));
  assert.deepEqual([...(await store.failedTopicsToday(DATE))].sort(), r.topicAttempts.map((t) => t.topicId).sort());
});

await test('事実確認の指摘が削れない日も failed（事実確認は毎回呼ぶ・3題材）', async () => {
  const { store } = setup();
  const client = fakeClient({ check: () => [{ sentence: '本文に無い文で、削れない指摘です', reason: '裏づけがありません' }] });
  const r = await run(store, client);
  assert.equal(r.status, 'failed');
  assert.equal(r.failureKind, 'checks');
  assert.equal(r.attempts, MAX_TOPIC_ATTEMPTS * (1 + MAX_REVISIONS));
  assert.equal(client.calls.length, MAX_TOPIC_ATTEMPTS * 2 * (1 + MAX_REVISIONS));
});

await test('下書きにしない：1つ目の題材が落ちたら、同じ回のうちに別の題材で書いて公開する', async () => {
  const { store, ops } = setup();
  let firstTheme = null;
  const client = fakeClient({
    write: (prompt) => {
      const theme = /- テーマ: (.+)/.exec(prompt)[1];
      firstTheme ??= theme;
      // 1つ目の題材だけ毎回「絶品」を入れる
      return articleFromPrompt(prompt, { extra: theme === firstTheme ? '絶品の香りです。' : '' });
    },
  });
  const r = await run(store, client);
  assert.equal(r.status, 'published', r.reason);
  assert.equal(r.topicsTried, 2);
  assert.equal(r.topicAttempts.length, 1);
  assert.equal(r.topicAttempts[0].title, firstTheme);
  assert.notEqual(r.topicId, r.topicAttempts[0].topicId);
  assert.ok(ops.files.has(postPath(DATE, r.slug)));
  assert.equal([...ops.files.keys()].filter((k) => k.startsWith('blog/posts/')).length, 1);
  assert.equal([...ops.files.keys()].filter((k) => k.startsWith('blog/drafts/')).length, 0);
  const failures = JSON.parse(ops.files.get(TOPIC_FAILURES_PATH).body).failures;
  assert.deepEqual(failures.map((f) => f.topicId), [r.topicAttempts[0].topicId]);
});

await test('予備の回は、その日に落ちた題材を選ばない', async () => {
  const { store, ops } = setup();
  const bad = fakeClient({ write: (prompt) => articleFromPrompt(prompt, { extra: '絶品の香りです。' }) });
  const morning = await run(store, bad);
  assert.equal(morning.status, 'failed');
  const failedIds = morning.topicAttempts.map((t) => t.topicId);
  const backup = await run(store, fakeClient(), { slot: 'backup' });
  assert.equal(backup.status, 'published', backup.reason);
  assert.ok(!failedIds.includes(backup.topicId), '朝に落ちた題材は選ばない');
  // 次の日は、前の日に落ちた用意した題材も、また選べる
  const nextDay = pickTopic(await store.listExisting(), { date: '2031-04-11', exclude: await store.failedTopicsToday('2031-04-11') });
  assert.ok(nextDay);
  assert.equal(JSON.parse(ops.files.get(TOPIC_FAILURES_PATH).body).failures.length, MAX_TOPIC_ATTEMPTS);
});

await test('次の題材を始めてよいか：経過＋1.3×いちばん長い題材＋60秒 < 枠', () => {
  assert.equal(canStartAnotherTopic(0, 0, 600_000), true);
  assert.equal(canStartAnotherTopic(100_000, 100_000, 600_000), true); // 100＋130＋60＝290
  assert.equal(canStartAnotherTopic(200_000, 200_000, 600_000), true); // 200＋260＋60＝520
  assert.equal(canStartAnotherTopic(300_000, 200_000, 600_000), false); // 300＋260＋60＝620
  assert.equal(canStartAnotherTopic(10_000, 10_000, -1), false);
});

await test('事実確認の指摘の文は削って確かめ直し、通れば公開', async () => {
  const { store, ops } = setup();
  let checks = 0;
  const client = fakeClient({
    check: () => (++checks === 1 ? [{ sentence: '家で食べるときは、買ってきたものを無理に作り変えないのがよいでしょう', reason: '試験' }] : []),
  });
  const r = await run(store, client);
  assert.equal(r.status, 'published', r.reason);
  assert.equal(r.attempts, 1);
  assert.equal(checks, 2);
  assert.equal(r.removed.length, 1);
  assert.match(r.removed[0], /無理に作り変えない/);
  // 同じ文は本文に10回ある。削るのは指摘の1か所だけ
  assert.equal(ops.files.get(r.location).body.split('無理に作り変えない').length - 1, 9);
});

await test('API の失敗だけの日は failed（別の題材は試さない・題材のせいにしない）・鍵は消える', async () => {
  const { store, ops } = setup();
  const r = await run(store, fakeClient({ fail: true }));
  assert.equal(r.status, 'failed');
  assert.equal(r.failureKind, 'error');
  assert.equal(r.topicsTried, 1, 'API の失敗は別の題材でも同じなので、予備の回に任せる');
  assert.equal(r.article, undefined);
  assert.equal(r.topicAttempts[0].article, undefined);
  assert.ok(!ops.files.has(lockPath(DATE)));
  const failures = JSON.parse(ops.files.get(TOPIC_FAILURES_PATH).body).failures;
  assert.equal(failures[0].kind, 'error');
  // API の失敗（kind: error）は、足した題材を使わなくする回数に数えない
  const auto = [{ id: 'unagi-autoerr', category: 'unagi', title: '足した題材', intent: '足した 題材', angle: 'x', createdAt: '2031-01-01T00:00:00Z' }];
  const errs = Array.from({ length: AUTO_TOPIC_MAX_FAILURES + 1 }, () => ({ topicId: 'unagi-autoerr', date: '2031-04-01', kind: 'error' }));
  assert.equal(usableAutoTopics(auto, [], { failures: errs }).length, 1);
  const checks = Array.from({ length: AUTO_TOPIC_MAX_FAILURES }, () => ({ topicId: 'unagi-autoerr', date: '2031-04-01', kind: 'checks' }));
  assert.equal(usableAutoTopics(auto, [], { failures: checks }).length, 0);
});

await test('キーが無ければ failed（何も呼ばない）', async () => {
  const { store } = setup();
  const r = await runDailyPost({ store, facts, client: null, model: 'claude-haiku-4-5', now: NOW, log: quiet });
  assert.equal(r.status, 'failed');
  assert.match(r.reason, /ANTHROPIC_API_KEY/);
});

await test('時間の上限を過ぎたら新しい試行を始めない', async () => {
  const { store } = setup();
  const client = fakeClient({ write: (prompt) => articleFromPrompt(prompt, { extra: '絶品の香りです。' }) });
  const r = await run(store, client, { budgetMs: -1 });
  assert.equal(r.status, 'failed');
  assert.equal(r.attempts, 1);
  assert.equal(r.topicsTried, 1, '時間が足りなければ次の題材も始めない');
});

await test('deadline は呼び出しに打ち切りの signal を渡す', async () => {
  const { store } = setup();
  const client = fakeClient();
  await run(store, client, { deadline: Date.now() + 600_000 });
  assert.ok(client.calls.every((c) => c.opts?.signal instanceof AbortSignal));
  const client2 = fakeClient();
  await run(setup().store, client2);
  assert.ok(client2.calls.every((c) => c.opts?.signal === undefined));
});

await test('書く・事実確認は Haiku 5.5：考える量 high・adaptive・max_tokens 64000・ストリーミング・temperature なし・system にキャッシュの印・考える分が先の答えも読める・usage', async () => {
  assert.equal(MODEL, 'claude-haiku-5-5');
  assert.equal(FALLBACK_MODEL, 'claude-haiku-4-5');
  const { store } = setup();
  // 事実確認の1回目で1文の指摘 → 削って確かめ直す：書く1回・事実確認2回（同じ system の2回目はキャッシュから）
  let n = 0;
  const client = fakeClient({
    check: () => (++n === 1 ? [{ sentence: '家で食べるときは、買ってきたものを無理に作り変えないのがよいでしょう', reason: '試験' }] : []),
  });
  const r = await run(store, client);
  assert.equal(r.status, 'published', r.reason);
  assert.equal(r.model, 'claude-haiku-5-5');
  assert.equal(r.effort, 'high');
  assert.equal(r.checkEffort, 'high');
  assert.equal(client.calls.length, 3);
  assert.ok(client.calls.every((c) => c.streamed), 'ストリーミングで呼ぶ（max_tokens 64000）');
  const [w, ...checks] = client.calls.map((c) => c.params);
  // 書く：要求の形そのもの
  assert.deepEqual(Object.keys(w).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system', 'thinking']);
  assert.equal(w.model, 'claude-haiku-5-5');
  assert.equal(w.max_tokens, 64000);
  assert.deepEqual(w.thinking, { type: 'adaptive' });
  assert.deepEqual(w.output_config, { effort: 'high' });
  assert.equal(w.system.length, 1);
  assert.equal(w.system[0].type, 'text');
  assert.deepEqual(w.system[0].cache_control, { type: 'ephemeral' });
  assert.match(w.system[0].text, /店について/);
  assert.equal(w.messages.at(-1).role, 'user', '最後は user（prefill なし）');
  // 事実確認：同じモデル・考える量 high・構造化出力
  for (const f of checks) {
    assert.deepEqual(Object.keys(f).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system', 'thinking']);
    assert.equal(f.model, 'claude-haiku-5-5');
    assert.equal(f.max_tokens, 64000);
    assert.deepEqual(f.thinking, { type: 'adaptive' });
    assert.equal(f.output_config.effort, 'high');
    assert.equal(f.output_config.format.type, 'json_schema');
    assert.deepEqual(f.system[0].cache_control, { type: 'ephemeral' });
    assert.equal(f.messages.at(-1).role, 'user');
  }
  // Haiku 5.5 で 400 になるものは送らない
  for (const c of client.calls) {
    const body = JSON.stringify(c.params);
    for (const k of ['temperature', 'top_p', 'top_k', 'budget_tokens', 'fallbacks']) assert.ok(!body.includes(`"${k}"`), k);
  }
  // 実行の記録の usage（呼び出しごと・モデルごと・目安の費用）
  assert.equal(r.usage.calls, 3);
  assert.deepEqual(r.usage.steps.map((s) => [s.step, s.model, s.stop]), [
    ['write', 'claude-haiku-5-5', 'end_turn'],
    ['factCheck', 'claude-haiku-5-5', 'end_turn'],
    ['factCheck', 'claude-haiku-5-5', 'end_turn'],
  ]);
  assert.equal(r.usage.steps[0].cache_creation_input_tokens, 4000);
  assert.equal(r.usage.steps[1].cache_creation_input_tokens, 4000);
  assert.equal(r.usage.steps[2].cache_read_input_tokens, 4000, '事実確認の2回目は system をキャッシュから読む');
  const u = r.usage.byModel['claude-haiku-5-5'];
  assert.deepEqual(u, { calls: 3, input_tokens: 2400, output_tokens: 6000, cache_creation_input_tokens: 8000, cache_read_input_tokens: 4000 });
  // $0.10・$0.50・書き込み $0.125・読み $0.01（1M トークンあたり）
  assert.equal(r.usage.costUsd, Math.round(((2400 * 0.1 + 6000 * 0.5 + 8000 * 0.125 + 4000 * 0.01) / 1e6) * 1e5) / 1e5);
  assert.equal(r.modelFallback, undefined);

  for (const m of ['claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-opus-4-5', 'claude-opus-5-5']) {
    assert.ok(acceptsEffort(m), m);
  }
  for (const m of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-opus-4-1']) {
    assert.ok(!acceptsEffort(m), m);
  }
});

await test('前のモデル（claude-haiku-4-5）の要求は前の形のまま：temperature 0.85／直し 0.7・max_tokens 16000・ストリーミングなし・system は文字列', async () => {
  const client = fakeClient({ write: (prompt, k) => articleFromPrompt(prompt, { extra: k === 1 ? '絶品の香りです。' : '' }) });
  const r = await run(setup().store, client, { model: 'claude-haiku-4-5' });
  assert.equal(r.status, 'published', r.reason);
  assert.equal(r.effort, null);
  assert.equal(r.checkEffort, null);
  assert.equal(client.calls.length, 3);
  assert.ok(client.calls.every((c) => !c.streamed));
  const [w1, w2, f] = client.calls.map((c) => c.params);
  assert.deepEqual(Object.keys(w1).sort(), ['max_tokens', 'messages', 'model', 'system', 'temperature']);
  assert.equal(w1.max_tokens, 16000);
  assert.equal(w1.temperature, 0.85);
  assert.equal(typeof w1.system, 'string');
  assert.equal(w2.temperature, 0.7, '直しは 0.7');
  assert.equal(w2.messages.length, 3);
  assert.deepEqual(Object.keys(f).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system']);
  assert.equal(f.max_tokens, 16000);
  assert.deepEqual(Object.keys(f.output_config), ['format']);
  assert.equal(typeof f.system, 'string');
  assert.deepEqual(r.usage.steps.map((s) => s.step), ['write', 'fix', 'factCheck']);
  assert.equal(r.usage.byModel['claude-haiku-4-5'].calls, 3);
  // 設定の関数（題材を足す呼び出しも、題材のモデルが考える量を受け付けないときは writerSettings の前の形を使う）
  assert.deepEqual(writerSettings('claude-haiku-4-5', 0), { max_tokens: 16000, temperature: 0.85 });
  assert.deepEqual(writerSettings('claude-haiku-4-5', 1), { max_tokens: 16000, temperature: 0.7 });
  assert.deepEqual(writerSettings('claude-haiku-5-5', 2), { max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
  assert.deepEqual(checkSettings('claude-haiku-4-5'), { max_tokens: 16000 });
  assert.deepEqual(checkSettings('claude-haiku-5-5'), { max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
  assert.deepEqual(writerSettings('claude-opus-4-5'), { max_tokens: 64000, output_config: { effort: 'high' } }, 'Opus 4.5 には adaptive を送らない');
});

await test('max_tokens・refusal は、その回の失敗（最後まで書いた形の答えでも使わない・公開しない・前のモデルに替えない）', async () => {
  const posts = (ops) => [...ops.files.keys()].filter((k) => k.startsWith('blog/posts/'));
  // 書く呼び出しがいつも max_tokens：何も公開しない（API の失敗と同じく、別の題材は試さない）
  {
    const { store, ops } = setup();
    const client = fakeClient({ writeStop: () => 'max_tokens' });
    const r = await run(store, client);
    assert.equal(r.status, 'failed');
    assert.equal(r.failureKind, 'error');
    assert.equal(r.attempts, 1 + MAX_REVISIONS);
    assert.ok(r.problems.every((p) => p.errors.some((e) => /max_tokens/.test(e))));
    assert.equal(posts(ops).length, 0);
    assert.ok(client.calls.every((c) => c.params.model === 'claude-haiku-5-5'));
    assert.equal(r.modelFallback, undefined);
  }
  // 1回目だけ max_tokens：その答えは使わず（前の原稿としても渡さない）、2回目で書けて公開
  {
    const { store } = setup();
    const client = fakeClient({ writeStop: (k) => (k === 1 ? 'max_tokens' : 'end_turn') });
    const r = await run(store, client);
    assert.equal(r.status, 'published', r.reason);
    assert.equal(r.attempts, 2);
    assert.match(r.problems[0].errors[0], /max_tokens/);
    assert.equal(client.calls[1].params.messages.length, 1);
    assert.deepEqual(r.usage.steps.map((s) => [s.step, s.stop]), [['write', 'max_tokens'], ['write', 'end_turn'], ['factCheck', 'end_turn']]);
  }
  // 事実確認が refusal：その回は通らない（category を記録）→ 何も公開しない
  {
    const { store, ops } = setup();
    const client = fakeClient({ checkStop: () => 'refusal' });
    const r = await run(store, client);
    assert.equal(r.status, 'failed');
    assert.ok(r.problems.every((p) => p.errors.some((e) => /refusal：general_harms/.test(e))));
    assert.equal(posts(ops).length, 0);
    assert.ok(r.usage.steps.some((s) => s.stop === 'refusal' && s.category === 'general_harms'));
    assert.ok(client.calls.every((c) => c.params.model === 'claude-haiku-5-5'));
  }
  // 書く呼び出しが refusal
  {
    const { store, ops } = setup();
    const r = await run(store, fakeClient({ writeStop: () => 'refusal' }));
    assert.equal(r.status, 'failed');
    assert.match(r.problems[0].errors[0], /refusal：general_harms/);
    assert.equal(posts(ops).length, 0);
  }
});

await test('安全網：新しいモデルが 400 invalid_request_error・404 not_found_error のときだけ、その1歩を前のモデルと前の形で1度だけ呼び直す（modelFallback）', async () => {
  // 書く・事実確認とも 400 → どちらも claude-haiku-4-5 の前の形で呼び直して公開
  {
    const { store, ops } = setup();
    const client = fakeClient({ reject: (p) => (p.model === 'claude-haiku-5-5' ? apiError(400, 'invalid_request_error') : null) });
    const r = await run(store, client);
    assert.equal(r.status, 'published', r.reason);
    assert.ok(ops.files.has(postPath(DATE, r.slug)));
    assert.deepEqual(
      client.calls.map((c) => [c.params.model, c.streamed]),
      [
        ['claude-haiku-5-5', true],
        ['claude-haiku-4-5', false],
        ['claude-haiku-5-5', true],
        ['claude-haiku-4-5', false],
      ],
    );
    const w = client.calls[1].params;
    assert.deepEqual(Object.keys(w).sort(), ['max_tokens', 'messages', 'model', 'system', 'temperature']);
    assert.equal(w.max_tokens, 16000);
    assert.equal(w.temperature, 0.85);
    assert.equal(typeof w.system, 'string');
    assert.equal(w.system, client.calls[0].params.system[0].text, 'system の文面は同じ');
    assert.deepEqual(w.messages, client.calls[0].params.messages);
    const f = client.calls[3].params;
    assert.deepEqual(Object.keys(f).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system']);
    assert.deepEqual(Object.keys(f.output_config), ['format']);
    assert.equal(f.max_tokens, 16000);
    const { at, ...fb } = r.modelFallback;
    assert.ok(at);
    assert.deepEqual(
      { ...fb, message: undefined },
      { step: 'write', from: 'claude-haiku-5-5', to: 'claude-haiku-4-5', status: 400, message: undefined, times: 2 },
    );
    assert.match(fb.message, /invalid_request_error/);
    assert.equal(r.usage.byModel['claude-haiku-4-5'].calls, 2);
    assert.equal(r.usage.byModel['claude-haiku-5-5'], undefined, '受け付けられなかった呼び出しは usage に数えない（課金なし）');
  }
  // 事実確認だけ 404 → 事実確認だけ前のモデル
  {
    const { store } = setup();
    const client = fakeClient({
      reject: (p, { kind }) => (kind === 'check' && p.model === 'claude-haiku-5-5' ? apiError(404, 'not_found_error') : null),
    });
    const r = await run(store, client);
    assert.equal(r.status, 'published', r.reason);
    assert.deepEqual(client.calls.map((c) => c.params.model), ['claude-haiku-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5']);
    assert.deepEqual([r.modelFallback.step, r.modelFallback.status, r.modelFallback.times], ['factCheck', 404, 1]);
  }
  // 429・5xx・打ち切り・認証の失敗では呼び直さない（SDK の再試行・予備の回に任せる）
  for (const err of [apiError(429, 'rate_limit_error'), apiError(500, 'api_error'), apiError(529, 'overloaded_error'), apiError(401, 'authentication_error'), new Error('Request was aborted.')]) {
    const { store } = setup();
    const client = fakeClient({ reject: (p) => (p.model === 'claude-haiku-5-5' ? err : null) });
    const r = await run(store, client);
    assert.equal(r.status, 'failed');
    assert.ok(client.calls.every((c) => c.params.model === 'claude-haiku-5-5'), String(err.status ?? err.message));
    assert.equal(r.modelFallback, undefined);
  }
  // 検査に通らない（中身の失敗）でも呼び直さない
  {
    const client = fakeClient({ write: (prompt) => articleFromPrompt(prompt, { extra: '絶品の香りです。' }) });
    const r = await run(setup().store, client);
    assert.equal(r.status, 'failed');
    assert.ok(client.calls.every((c) => c.params.model === 'claude-haiku-5-5'));
    assert.equal(r.modelFallback, undefined);
  }
  // 前のモデルでも受け付けられなければ、その回の失敗（記録は残る・何も公開しない）
  {
    const { store, ops } = setup();
    const r = await run(store, fakeClient({ reject: () => apiError(400, 'invalid_request_error') }));
    assert.equal(r.status, 'failed');
    assert.equal(r.failureKind, 'error');
    assert.equal(r.modelFallback.times, 1 + MAX_REVISIONS);
    assert.equal([...ops.files.keys()].filter((k) => k.startsWith('blog/posts/')).length, 0);
  }
  // 前のモデルを直接使うとき（ANTHROPIC_WRITER_MODEL＝claude-haiku-4-5）は呼び直さない
  {
    const client = fakeClient({ reject: () => apiError(400, 'invalid_request_error') });
    const r = await run(setup().store, client, { model: 'claude-haiku-4-5' });
    assert.equal(r.status, 'failed');
    assert.equal(client.calls.length, 1 + MAX_REVISIONS);
    assert.equal(r.modelFallback, undefined);
  }
  assert.ok(isRequestShapeError(apiError(400, 'invalid_request_error')));
  assert.ok(isRequestShapeError(apiError(404, 'not_found_error')));
  assert.ok(!isRequestShapeError(apiError(429, 'rate_limit_error')));
  assert.ok(!isRequestShapeError(apiError(500, 'api_error')));
  assert.ok(!isRequestShapeError(new Error('Request was aborted.')));
});

await test('次の直しを始めてよいか：経過＋1.2×いちばん長い1回 < 枠（枠を越える直しは始めない）', async () => {
  assert.equal(canStartAnotherRound(0, 0, 600_000), true);
  assert.equal(canStartAnotherRound(300_000, 200_000, 600_000), true); // 300＋240＝540
  assert.equal(canStartAnotherRound(400_000, 200_000, 600_000), false); // 400＋240＝640
  // 枠が 0 のときは1回目だけ（2回目の直しも、2つ目の題材も始めない）
  const client = fakeClient({ write: (prompt) => articleFromPrompt(prompt, { extra: '絶品の香りです。' }) });
  const r = await run(setup().store, client, { runBudgetMs: 0 });
  assert.equal(r.status, 'failed');
  assert.equal(r.attempts, 1);
  assert.equal(r.topicsTried, 1);
});

await test('題材：offset 0 はもとの選び方（その日に季節の期間の外の題材を除く）と同じ・offset 1 は別の題材', () => {
  const existing = readExistingPosts(makeContentDir());
  const used = new Set(existing.map((p) => p.intent));
  const unused = topics.filter((t) => !used.has(t.intent) && inSeason(t, DATE));
  assert.equal(topics.filter((t) => !used.has(t.intent)).length - unused.length, 1, '4月10日は「土用の丑の日とうなぎ」（7/10〜7/31）だけが季節の外');
  const recent = existing.slice(-3).map((p) => p.file);
  const preferred = unused.filter((t) => !recent.some((f) => f.includes(`-${t.category}-`)));
  const pool = preferred.length > 0 ? preferred : unused;
  const seed = Number(DATE.replace(/-/g, ''));
  assert.equal(pickTopic(existing, { date: DATE }), pool[seed % pool.length]);
  assert.notEqual(pickTopic(existing, { date: DATE, offset: 1 }).intent, pickTopic(existing, { date: DATE }).intent);
});

await test('落ちた回の数（実行の記録）で予備の回の題材がずれる', async () => {
  const { store, ops } = setup();
  for (const status of ['draft', 'failed', 'skipped']) {
    await ops.create(runPath(DATE, '092000', 'main', status, 'unagi-x1'), '{}', 'application/json');
  }
  await ops.create(runPath('2031-04-09', '092000', 'main', 'failed'), '{}', 'application/json');
  assert.equal(await store.failedRunsToday(DATE), 2);
  const c0 = fakeClient();
  const c2 = fakeClient();
  const r0 = await run(setup().store, c0);
  const r2 = await run(setup().store, c2, { topicOffset: 2 });
  assert.notEqual(r0.topicId, r2.topicId);
});

await test('Blob の記事も「既存」に数える（題材を重ねない・題名をプロンプトに渡す・内部リンクに使える）', async () => {
  const { store, ops } = setup();
  const first = await run(store, fakeClient());
  assert.equal(first.status, 'published');
  // 次の日：前日の Blob の記事の題材は選ばない
  const client = fakeClient();
  const r = await run(store, client, { now: new Date('2031-04-11T00:20:00Z') });
  assert.equal(r.status, 'published', r.reason);
  assert.notEqual(r.topicId, first.topicId);
  assert.ok(client.calls[0].params.messages[0].content.includes(first.title), '既存の題名に Blob の記事も入る');
  const existing = await store.listExisting();
  assert.ok(existing.some((p) => p.slug === first.slug && p.file === `${DATE}-${first.slug}.md`));
  assert.equal(existing.length, 4, 'content/blog の2本＋Blob の2本');
  // 同じ slug が content/blog にもあれば、content/blog を優先して1本に数える
  const dir2 = makeContentDir([{ file: `${DATE}-${first.slug}.md`, slug: first.slug, title: first.title, intent: 'git の写し' }]);
  const store2 = new BlobStore({ ops, readLocal: () => readExistingPosts(dir2), parseMeta: parsePostMeta });
  const merged = await store2.listExisting();
  assert.equal(merged.filter((p) => p.slug === first.slug).length, 1);
  assert.equal(merged.find((p) => p.slug === first.slug).intent, 'git の写し');
});

await test('保存の直前にほかの実行が公開していたら保存しない（上書きもしない）', async () => {
  const { store, ops } = setup();
  const client = fakeClient({
    write: (prompt, n) => {
      // 書いている間に、ほかの実行がその日の記事を置いた
      if (n === 1) ops.files.set(postPath(DATE, 'other-run'), { body: '---\ntitle: "先"\nslug: "other-run"\n---\n', etag: '"x"', uploadedAt: new Date().toISOString() });
      return articleFromPrompt(prompt);
    },
  });
  const r = await run(store, client);
  assert.equal(r.status, 'failed');
  assert.match(r.reason, /保存の直前/);
  assert.equal([...ops.files.keys()].filter((k) => k.startsWith(`blog/posts/${DATE}/`)).length, 1);
  assert.ok(!ops.files.has(lockPath(DATE)));
});

await test('dry-run は保存しない（鍵も取らない）', async () => {
  const { store, ops } = setup();
  const r = await run(store, fakeClient(), { dryRun: true });
  assert.equal(r.status, 'dry-run');
  assert.ok(r.content.startsWith('---\ntitle: '));
  assert.equal(ops.files.size, 0);
});

await test('実行の記録の名前', () => {
  const p = runPath(DATE, '092012', 'backup', 'draft', 'unagi-1atctef');
  assert.equal(p, `blog/runs/${DATE}/092012-backup-draft-unagi-1atctef.json`);
  assert.deepEqual(parseRunPath(p), { date: DATE, time: '092012', slot: 'backup', status: 'draft', topicId: 'unagi-1atctef' });
  assert.equal(runPath(DATE, '092012', 'main', 'failed'), `blog/runs/${DATE}/092012-main-failed.json`);
  assert.equal(runPath(DATE, '092012', 'main', 'failed', '日本語'), `blog/runs/${DATE}/092012-main-failed.json`);
  // 題材を足した回
  const t = runPath(DATE, '062000', 'topics', 'added');
  assert.equal(t, `blog/runs/${DATE}/062000-topics-added.json`);
  assert.deepEqual(parseRunPath(t), { date: DATE, time: '062000', slot: 'topics', status: 'added', topicId: undefined });
});

await test('題材を足した回の失敗は、記事の「落ちた回」に数えない', async () => {
  const { store, ops } = setup();
  await ops.create(runPath(DATE, '062000', 'topics', 'failed'), '{}', 'application/json');
  await ops.create(runPath(DATE, '092000', 'main', 'failed', 'unagi-x1'), '{}', 'application/json');
  assert.equal(await store.failedRunsToday(DATE), 1);
  assert.deepEqual([...(await store.failedTopicsToday(DATE))], ['unagi-x1']);
});

await test('手元・legacy の保存先（content/blog に書く）', async () => {
  const dir = makeContentDir();
  const r = await runDailyPost({ store: fileStore(dir), facts, client: fakeClient(), model: 'claude-haiku-4-5', now: NOW, log: quiet });
  assert.equal(r.status, 'published', r.reason);
  assert.ok(fs.existsSync(path.join(dir, r.filename)));
  const again = await runDailyPost({ store: fileStore(dir), facts, client: fakeClient(), model: 'claude-haiku-4-5', now: NOW, log: quiet });
  assert.equal(again.status, 'skipped');
  const text = fs.readFileSync(path.join(dir, r.filename), 'utf8');
  const topic = topics.find((t) => t.intent === parsePostMeta(text, r.filename).intent);
  assert.ok(topic);
});

await test('buildPostFile の形（もとのスクリプトと同じ前付け）', () => {
  const s = buildPostFile({
    article: { title: 'a"b', description: 'd', tags: ['t1', 't2', 't3', 't4', 't5', 't6'], body: '\n本文\n' },
    slug: 'unagi-abc',
    date: DATE,
    topic: { category: 'unagi', intent: 'i' },
  });
  assert.equal(
    s,
    `---\ntitle: "a\\"b"\nslug: "unagi-abc"\ndescription: "d"\npublishedAt: "${DATE}"\nupdatedAt: "${DATE}"\ncategory: "unagi"\nintent: "i"\ntags: ["t1", "t2", "t3", "t4", "t5"]\n---\n本文\n`,
  );
});

/* ───────────── 題材を足す（scripts/blog-topics.mjs） ───────────── */

/** scripts/topics.mjs の題材をすべて書き終えた content/blog の記事（題材が尽きた状態）。makeContentDir の extra に渡す */
function allStaticUsed() {
  return topics.map((t, i) => {
    const slug = slugify(t.intent, t.category);
    const date = new Date(Date.UTC(2030, 0, 1 + i)).toISOString().slice(0, 10);
    return { file: `${date}-${slug}.md`, slug, title: t.title, intent: t.intent };
  });
}

/** 確かめに通る候補（偽の Claude の返事） */
const GOOD_TOPICS = [
  // 既存の「国産うなぎ とは 違い」は中心の語が1語（国産うなぎ）。中心が1語の検索語では、うなぎを含む検索語を止めない
  { category: 'unagi', title: 'うなぎの肝吸いという汁物', intent: 'うなぎ 肝吸い 作り方', searchIntent: '肝吸いがどんな汁物かを知りたい人', angle: '肝吸いという吸い物の一般的な説明。店で肝吸いを扱っているとは書かない。う肝串は事実の範囲だけで触れる。', factsUsed: ['F16'] },
  { category: 'yakitori', title: '手羽先を炭で香ばしく', intent: '手羽先 炭火 香ばしさ', searchIntent: '手羽先を炭火で焼くと何が違うのか知りたい人', angle: '手羽先を炭火で焼くときの一般論。皮や手羽先は少し焼き直すと香ばしさが戻ること（事実の範囲）。', factsUsed: ['F38'] },
  { category: 'wakayama', title: '市堀川沿いを歩く', intent: '市堀川 散策 和歌山城', searchIntent: '市堀川のあたりがどんな場所か知りたい人', angle: '和歌山城の西、市堀川沿いの一帯の一般的な紹介。所要時間や周辺の店は書かない。', factsUsed: ['F42'] },
  { category: 'shokunin', title: 'ショーケースに並ぶもの', intent: 'ショーケース 焼き上がり 店頭', searchIntent: '店頭のショーケースがどう使われているか知りたい人', angle: 'その日焼き上がったものが店頭のショーケースに並ぶこと。品揃えや売り切れは書かない。', factsUsed: ['F13', '串は1本から、鰻は一尾から買える'] },
  { category: 'season', title: '冬至のころの食卓', intent: '冬至 食卓 献立', searchIntent: '冬至の時期の食卓について知りたい人', angle: '冬至の行事食の一般的な説明。年によって日付が変わるので具体的な日付は書かない。', factsUsed: ['F43'] },
  { category: 'unagi', title: '粉山椒の振り方', intent: '粉山椒 振り方 蒲焼', searchIntent: '蒲焼に粉山椒をどう振るか知りたい人', angle: '粉山椒の振り方の一般論。紀州の山椒（香山椒）の小袋を扱っていることは事実の範囲で。', factsUsed: ['F17'] },
  { category: 'yakitori', title: 'ねぎまという串', intent: 'ねぎま 名前 由来', searchIntent: 'ねぎまという名前の由来を知りたい人', angle: '鶏肉とねぎを交互に刺す串の一般的な説明と、名前の由来の諸説。断定は避ける。扱う部位は事実の一覧の範囲で。', factsUsed: ['F32'] },
  { category: 'wakayama', title: '紀州という呼び名', intent: '紀州 呼び名 由来', searchIntent: '紀州という呼び名の由来を知りたい人', angle: '紀伊の国の呼び名の一般的な説明。断定を避ける。', factsUsed: ['F9'] },
];
/** 確かめで落ちる候補（理由つき） */
const BAD_TOPICS = [
  // 既存の題材「白焼きの食べ方（うなぎ 白焼き 食べ方）」と同じ検索意図・似た題名
  { want: /既存の「うなぎ 白焼き 食べ方」|似すぎ/, c: { category: 'unagi', title: '白焼きのおいしい食べ方', intent: 'うなぎ 白焼き 食べ方 おすすめ', searchIntent: '白焼きの食べ方を知りたい人', angle: '白焼きの食べ方の一般論。わさび醤油との合わせ方。', factsUsed: ['F11'] } },
  // 事実の一覧に無い事実
  { want: /factsUsed/, c: { category: 'yakitori', title: 'つくねの話', intent: 'つくね 焼き鳥 由来', searchIntent: 'つくねの由来を知りたい人', angle: 'つくねの一般的な説明と、名前の由来について。', factsUsed: ['F99'] } },
  { want: /factsUsed/, c: { category: 'yakitori', title: '鶏の首のあたり', intent: '鶏 首 肉 名前', searchIntent: '首の肉の呼び名を知りたい人', angle: '首まわりの身の呼び名の一般的な説明。', factsUsed: ['せせりは毎日たくさん焼いている'] } },
  // 形が違う
  { want: /angle|intent|searchIntent|factsUsed/, c: { category: 'unagi', title: 'うなぎ' } },
  { want: /カテゴリ/, c: { ...{ title: '別のカテゴリ', intent: 'べつ カテゴリ', searchIntent: '試験の候補の検索意図です', angle: 'カテゴリがサイトに無い候補の切り口です。', factsUsed: ['F1'] }, category: 'ramen' } },
  // 弾く表現（健康効果）
  { want: /健康|効能/, c: { category: 'season', title: '夏の疲労回復とうなぎ', intent: '夏 疲労回復 うなぎ', searchIntent: '夏にうなぎを食べる理由を知りたい人', angle: '夏の疲労回復にうなぎが効く理由を説明する。', factsUsed: ['F6'] } },
  // ページが受け持つ検索語（/unagi）
  { want: /受け持ち/, c: { category: 'wakayama', title: '鰻を和歌山で持ち帰る日', intent: '和歌山 鰻 テイクアウト', searchIntent: '和歌山で鰻を持ち帰りたい人', angle: '和歌山で鰻を持ち帰るときのこと。', factsUsed: ['F1'] } },
  // 事実の一覧に無い数字
  { want: /数字|似すぎ/, c: { category: 'season', title: '丑の日の数え方', intent: '丑の日 数え方 暦', searchIntent: '丑の日がいつか知りたい人', angle: '2032年の夏の丑の日を案内する。', factsUsed: ['F14'] } },
  // 同じ回の候補（GOOD_TOPICS[0]）と似た題名
  { want: /似すぎ/, c: { category: 'unagi', title: 'うなぎの肝吸いという汁物の話', intent: '肝吸い 由来 汁物', searchIntent: '肝吸いの由来を知りたい人', angle: '肝吸いという名前の由来の一般的な説明。', factsUsed: ['F16'] } },
  // ここから 2026-12-07 の最初の本番の実行で通ってしまった種類
  // 問いの形の語（違い・選び方）を除いた中心の語が、既存の「焼き鳥 タレ 塩 違い」と同じ
  { want: /既存の「焼き鳥 タレ 塩 違い」/, c: { category: 'yakitori', title: '塩とタレ、どちらにするか', intent: '焼き鳥 塩 タレ 選び方', searchIntent: '焼き鳥を塩とタレのどちらで頼むか迷う人', angle: '部位ごとの向き不向きの一般論。塩はご要望を承る形であることは事実の範囲で。', factsUsed: ['F33'] } },
  // 同じものを指す語（お正月＝年末年始、中骨＝骨せんべい）
  { want: /既存の「年末年始 うなぎ 焼き鳥」/, c: { category: 'season', title: 'お正月に囲む食卓', intent: 'お正月 うなぎ 焼き鳥', searchIntent: 'お正月の食卓に鰻や焼き鳥を用意したい人', angle: '年の初めの食卓の一般的な話。早めの相談をお願いしていることは事実の範囲で。', factsUsed: ['F14'] } },
  { want: /既存の「うなぎ 骨せんべい とは」/, c: { category: 'unagi', title: '鰻の中骨を揚げると', intent: 'うなぎ 中骨 揚げ', searchIntent: '鰻の中骨を揚げた食べ物を知りたい人', angle: '中骨を揚げた一品の一般的な説明。毎朝捌いた鰻の中骨であることは事実の範囲で。', factsUsed: ['F15'] } },
  // 題名が事実の一覧より強い言い方（毎日）
  { want: /強い言い方/, c: { category: 'yakitori', title: '毎日焼くもも串', intent: 'もも串 炭火 脂', searchIntent: 'もも串を炭火で焼くとどうなるか知りたい人', angle: 'もも肉の脂と炭火の一般論。店の焼き方の手順は書かない。', factsUsed: ['F31'] } },
  // 事実の一覧に無い工夫・品質を推測させる切り口
  { want: /推測させる/, c: { category: 'shokunin', title: '竹皮で包むわけ', intent: '竹皮 包む 意味', searchIntent: '蒲焼を竹皮で包む意味を知りたい人', angle: '蒲焼を竹皮に載せることが、持ち帰りのためのどんな工夫かを描く。', factsUsed: ['F12'] } },
  // /access の受け持ち（場所）・/seasonal の受け持ち（土用の丑の日の予約）
  { want: /\/access の受け持ち/, c: { category: 'wakayama', title: '南大工町への行き方の目印', intent: '南大工町 場所 目印', searchIntent: '南大工町がどこにあるか知りたい人', angle: '和歌山城の西、市堀川沿いの一帯の一般的な紹介。所要時間は書かない。', factsUsed: ['F42'] } },
  // ここから 2026-12-07 の3回目の本番の実行で通ってしまった種類（贈る＝贈り物、焼き鶏＝チキン、温かいまま）
  { want: /既存の「父の日 うなぎ 贈り物」/, c: { category: 'season', title: '父の日のギフトに鰻', intent: '父の日 うなぎ 贈る', searchIntent: '父の日に鰻を贈りたい人', angle: '贈答としての鰻の一般的な話。全国発送に対応していることは事実の範囲で。', factsUsed: ['F18'] } },
  { want: /既存の「クリスマスチキン 炭火 和歌山」|既存の「クリスマス チキン 予約」/, c: { category: 'season', title: 'クリスマスの食卓と鶏', intent: 'クリスマス 焼き鶏 由来', searchIntent: 'クリスマスに鶏を食べる習慣を知りたい人', angle: 'クリスマスに鶏を食べる習慣の一般的な説明。日付は書かない。', factsUsed: ['F43'] } },
  { want: /持ち帰りの間の温かさ/, c: { category: 'season', title: '冬の夕方の買い物', intent: '冬 夕方 買い物', searchIntent: '冬に温かい食べ物を買って帰りたい人', angle: '冬の買い物の一般的な話。鰻と焼き鳥が温かいままで持ち帰れることを示す。', factsUsed: ['F2'] } },
  { want: /\/seasonal の受け持ち/, c: { category: 'season', title: '丑の日の鰻を頼む', intent: '土用の丑の日 予約 早め', searchIntent: '土用の丑の日の鰻をいつ頼めばよいか知りたい人', angle: '注文が重なる時期は早めの連絡をお願いしていることを、事実の範囲で。具体的な日付は書かない。', factsUsed: ['F14'] } },
];

const topicsSetup = ({ low = true } = {}) => setup({ extraLocal: low ? allStaticUsed() : [] });

await test('カテゴリは lib/blog.ts の blogCategories と同じ', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'lib', 'blog.ts'), 'utf8').replace(/\r\n/g, '\n');
  const block = /export const blogCategories = \{([\s\S]*?)\n\} as const/.exec(src)[1];
  const keys = [...block.matchAll(/^\s+([a-z]+): \{/gm)].map((m) => m[1]);
  assert.deepEqual([...CATEGORIES].sort(), [...keys].sort());
  assert.deepEqual(Object.keys(CATEGORY_LABELS).sort(), [...keys].sort());
});

await test(`題名の近さの上限（${TITLE_DICE_MAX}）は、既存の記事の題名で測った最大＋0.05 と 0.5 の小さいほう以下`, () => {
  const titles = readExistingPosts().map((p) => p.title);
  let max = 0;
  for (let i = 0; i < titles.length; i += 1) for (let j = i + 1; j < titles.length; j += 1) max = Math.max(max, similarity(titles[i], titles[j]));
  assert.ok(titles.length >= 30, 'content/blog の記事で測る');
  assert.ok(TITLE_DICE_MAX <= Math.min(max + 0.05, 0.5) + 1e-9, `最大 ${max.toFixed(3)}`);
});

await test('候補の確かめ：重複・知らない事実・形の違い・弾く表現・受け持ちの検索語・数字・同じ回の似た題名を捨てる', async () => {
  const existingPosts = readExistingPosts(makeContentDir(allStaticUsed()));
  const { accepted, rejected } = screenCandidates([...GOOD_TOPICS, ...BAD_TOPICS.map((b) => b.c)], { facts, existingPosts, autoTopics: [], now: NOW });
  assert.deepEqual(accepted.map((t) => t.title), GOOD_TOPICS.map((t) => t.title), JSON.stringify(rejected.slice(0, 3)));
  assert.equal(rejected.length, BAD_TOPICS.length);
  BAD_TOPICS.forEach((b, i) => assert.match(rejected[i].reasons.join(' / '), b.want, `${b.c.title}: ${rejected[i].reasons.join(' / ')}`));
  for (const t of accepted) {
    assert.equal(t.source, 'auto');
    assert.equal(t.createdAt, NOW.toISOString());
    assert.equal(t.id, slugify(t.intent, t.category));
    assert.match(t.id, /^[a-z0-9-]+$/);
  }
  // 「〜は書かない」の打ち消しの文は、弾く表現に数えない（用意した題材と同じ書き方）
  const ok = checkTopicCandidate(
    { category: 'season', title: '寒い日の持ち帰りの段取り', intent: '寒い日 段取り 受け取り', searchIntent: '寒い日に買い物の段取りを知りたい人', angle: '寒い日の受け取りの段取り。健康効果や在庫は書かない。', factsUsed: ['F14'] },
    { facts, usedIds: new Set(), intents: [], titles: [] },
  );
  assert.deepEqual(ok, []);
});

await test(`題材が ${TOPICS_MIN_UNUSED} 本以上なら Claude を呼ばない（skipped の記録・鍵は消える）`, async () => {
  const { store, ops } = topicsSetup({ low: false });
  const client = fakeClient({ topics: () => GOOD_TOPICS });
  const r = await replenishTopics({ ops, client, facts, existing: await store.listExisting(), now: NOW, log: quiet });
  assert.equal(r.status, 'skipped', r.reason);
  assert.equal(client.calls.length, 0);
  assert.equal(r.unusedBefore, topics.length - 1, '今日選べる題材だけ数える（4月は「土用の丑の日とうなぎ」を数えない）');
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH));
  assert.ok(!ops.files.has(AUTO_TOPICS_PATH));
  const p = await recordTopicsRun(ops, r, { now: NOW });
  assert.match(p, new RegExp(`^blog/runs/${DATE}/\\d{6}-topics-skipped\\.json$`));
  assert.equal(JSON.parse(ops.files.get(p).body).addedCount, 0);
});

await test('題材を足す：30本未満なら候補を出させ、確かめて保存（消さずに足す・2回まで・鍵は消える・題材は Haiku 5.5・effort medium・ストリーミング）', async () => {
  const { store, ops } = topicsSetup();
  const old = { id: 'shokunin-oldauto', category: 'shokunin', title: '前に足した題材の試験', intent: '前に 足した 題材', searchIntent: '前に足した題材を確かめたい人', angle: '試験の題材です。前に足した題材が消えないことを確かめる。', factsUsed: ['F1'], source: 'auto', createdAt: '2031-01-01T00:00:00.000Z' };
  await ops.create(AUTO_TOPICS_PATH, JSON.stringify({ version: 1, topics: [old] }), 'application/json');
  const client = fakeClient({ topics: () => [...GOOD_TOPICS, ...BAD_TOPICS.map((b) => b.c)] });
  const existing = await store.listExisting();
  assert.equal(countUnusedTopics(existing, [old]), 1);
  const r = await replenishTopics({ ops, client, facts, existing, now: NOW, log: quiet });
  assert.equal(r.status, 'added', r.reason);
  assert.equal(r.calls, 2, '1回目で30本に届かないので2回目も呼ぶ（2回まで）');
  assert.equal(client.topicCalls, 2);
  assert.equal(r.added.length, GOOD_TOPICS.length);
  assert.equal(r.rejected.length, BAD_TOPICS.length + GOOD_TOPICS.length + BAD_TOPICS.length, '2回目の同じ候補は、1回目に足した題材と重なる');
  assert.equal(r.unusedBefore, 1);
  assert.equal(r.unusedAfter, 1 + GOOD_TOPICS.length - 1, '「冬至のころの食卓」（12/1〜12/22）は4月には数えない');
  assert.deepEqual(r.usage, { input_tokens: 18000, output_tokens: 6000 });
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH), '鍵は消える');
  const saved = JSON.parse(ops.files.get(AUTO_TOPICS_PATH).body);
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.topics[0], old, '前の題材は消さない（今の確かめに通るので retired も付かない）');
  assert.deepEqual(r.retired, []);
  assert.deepEqual(saved.topics.slice(1).map((t) => t.title), GOOD_TOPICS.map((t) => t.title));
  // 季節の題材には期間を付けて保存する（決まった季節の語＝冬至）。季節に結びつかない題材には付けない
  assert.deepEqual(saved.topics.find((t) => t.title === '冬至のころの食卓').season, { from: '12-01', to: '12-22' });
  assert.ok(saved.topics.filter((t) => t.title !== '冬至のころの食卓').every((t) => t.season === undefined));
  // 題材だけのモデル（Haiku 5.5：max_tokens 64000・effort medium・temperature は送らない・ストリーミング）＋構造化出力
  const params = client.calls[0].params;
  assert.equal(TOPICS_MODEL, 'claude-haiku-5-5');
  assert.equal(params.model, 'claude-haiku-5-5');
  assert.equal(params.max_tokens, 64000);
  assert.equal(params.output_config.effort, 'medium');
  assert.equal(params.temperature, undefined);
  assert.ok(client.calls.every((c) => c.streamed), 'ストリーミングで呼ぶ');
  assert.ok(params.output_config.format.schema.properties.topics);
  // 題材のモデルを Haiku 4.5 にしたときは、書き手と同じ設定（effort は送らない）
  assert.deepEqual(topicSettings('claude-haiku-4-5'), { max_tokens: 16000, temperature: 0.85 });
  assert.deepEqual(params.output_config.format.schema.properties.topics.items.properties.category.enum, CATEGORIES);
  // 季節の期間も出させる（構造化出力の必須の項目・プロンプトに決まった期間）
  assert.ok(['seasonFrom', 'seasonTo'].every((k) => params.output_config.format.schema.properties.topics.items.required.includes(k)));
  assert.ok(params.messages[0].content.includes('花見 03-10〜04-15'));
  // 渡すもの：番号つきの事実・書いてはいけないこと・既存の記事と題材・ページの受け持ち・日付と季節
  assert.match(params.system, /\[F1\] /);
  assert.ok(params.system.includes(facts.forbidden[0]));
  const prompt = params.messages[0].content;
  for (const s of ['試験の記事その一：炭のはなし', topics[0].intent, '前に足した題材の試験', '/unagi「', '2031-04-10', '季節は春']) assert.ok(prompt.includes(s), s);
  // 2回目には1回目に通った題材も「すでにある題材」として渡す
  assert.ok(client.calls[1].params.messages[0].content.includes(GOOD_TOPICS[0].title));
  // 記録
  const p = await recordTopicsRun(ops, r, { now: NOW });
  const rec = JSON.parse(ops.files.get(p).body);
  assert.match(p, /-topics-added\.json$/);
  assert.equal(rec.addedCount, GOOD_TOPICS.length);
  assert.deepEqual(rec.acceptedTitles, GOOD_TOPICS.map((t) => t.title));
  assert.ok(rec.rejected.every((x) => x.reasons.length > 0));
  assert.equal(rec.model, 'claude-haiku-5-5');
  assert.equal(typeof rec.seconds, 'number');
});

await test('前に足した題材も、いまの確かめで見直す：通らない題材は retired の印（消さない・選ばない・数えない）・Claude を呼ばない回でも', async () => {
  const { store, ops } = topicsSetup({ low: false });
  const asAuto = (c, i) => ({ ...c, id: slugify(c.intent, c.category), source: 'auto', createdAt: `2031-01-0${i + 1}T00:00:00.000Z` });
  const bad = (title) => BAD_TOPICS.find((b) => b.c.title === title).c;
  const good = asAuto(GOOD_TOPICS.find((t) => t.title === 'ねぎまという串'), 0);
  const badAngle = asAuto(bad('竹皮で包むわけ'), 1);
  const dupStatic = asAuto(bad('塩とタレ、どちらにするか'), 2);
  const already = { ...asAuto(GOOD_TOPICS.find((t) => t.title === '紀州という呼び名'), 3), retired: { at: '2031-01-05T00:00:00.000Z', reasons: ['前の理由'] } };
  // あとから足した題材が、先に足した題材と重なる（古いほうを残す）
  const dupOlder = asAuto({ ...good, title: '串の名前のいろいろ', intent: 'ねぎま 名前 由来 意味' }, 4);
  await ops.create(AUTO_TOPICS_PATH, JSON.stringify({ version: 1, topics: [good, badAngle, dupStatic, already, dupOlder] }), 'application/json');
  const client = fakeClient({ topics: () => assert.fail('30本以上なので呼ばない') });
  const existing = await store.listExisting();
  const r = await replenishTopics({ ops, client, facts, existing, now: NOW, log: quiet });
  assert.equal(r.status, 'skipped', r.reason);
  assert.equal(client.calls.length, 0);
  assert.equal(r.unusedBefore, topics.length - 1 + 1, 'retired は数えない（4月なので「土用の丑の日とうなぎ」も数えない）');
  assert.deepEqual(r.retired.map((x) => x.id).sort(), [badAngle.id, dupStatic.id, dupOlder.id].sort());
  const why = (id) => r.retired.find((x) => x.id === id).reasons.join(' / ');
  assert.match(why(badAngle.id), /推測させる/);
  assert.match(why(dupStatic.id), /既存の「焼き鳥 タレ 塩 違い」/);
  assert.match(why(dupOlder.id), /既存の「ねぎま 名前 由来」/);
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH), '鍵は消える');
  const saved = JSON.parse(ops.files.get(AUTO_TOPICS_PATH).body);
  assert.equal(saved.topics.length, 5, '消さない');
  assert.deepEqual(saved.topics[0], good);
  assert.deepEqual(saved.topics[3], already, '前に retired にした題材はそのまま');
  for (const t of [badAngle, dupStatic, dupOlder]) {
    const x = saved.topics.find((y) => y.id === t.id);
    assert.deepEqual({ ...x, retired: undefined }, { ...t, retired: undefined }, '中身は変えない');
    assert.ok(x.retired.at && x.retired.reasons.length > 0);
  }
  assert.deepEqual(usableAutoTopics(saved.topics, existing).map((t) => t.id), [good.id], '選ばない');
  assert.equal(countUnusedTopics(existing, saved.topics), topics.length + 1);
  const rec = JSON.parse(ops.files.get(await recordTopicsRun(ops, r, { now: NOW })).body);
  assert.equal(rec.retiredCount, 3);
  // 2回目は何も変えない
  const before = ops.files.get(AUTO_TOPICS_PATH).body;
  const r2 = await replenishTopics({ ops, client, facts, existing, now: NOW, log: quiet });
  assert.deepEqual(r2.retired, []);
  assert.equal(ops.files.get(AUTO_TOPICS_PATH).body, before);
  // 足す回では retired の題材とも比べる（同じ検索語・id を足さない）。プロンプトには retired の切り口を見せない
  const low = topicsSetup();
  await low.ops.create(AUTO_TOPICS_PATH, before, 'application/json');
  const fixed = { ...bad('竹皮で包むわけ'), angle: '蒲焼を竹皮に載せて渡すことを、事実の範囲で説明する。理由は書かない。' };
  const client3 = fakeClient({ topics: () => [fixed, ...GOOD_TOPICS] });
  const r3 = await replenishTopics({ ops: low.ops, client: client3, facts, existing: await low.store.listExisting(), now: NOW, maxCalls: 1, log: quiet });
  assert.equal(r3.status, 'added', r3.reason);
  assert.match(r3.rejected.find((x) => x.title === fixed.title).reasons.join(' / '), /既存の「竹皮 包む 意味」/);
  assert.ok(!r3.added.some((t) => t.id === badAngle.id));
  const prompt3 = client3.calls[0].params.messages[0].content;
  assert.ok(prompt3.includes('竹皮で包むわけ／検索語「竹皮 包む 意味」／（使わないことにした題材）'));
  assert.ok(!prompt3.includes(badAngle.angle.slice(0, 20)));
  assert.equal(JSON.parse(low.ops.files.get(AUTO_TOPICS_PATH).body).topics.length, 5 + r3.added.length);
});

// 主題の語＝問いの形の語（とは・違い・選び方など）と一般的な語（うなぎ・焼き鳥・焼き方など）を除いた語
await test('検索語の重なり：同じ意味の語をそろえ、主題の語で比べる（品物がうなぎ／焼き鳥で分かれていれば別）', () => {
  const ctx = (intents) => ({ facts, usedIds: new Set(), intents, titles: [] });
  const c = (intent) => ({ category: 'unagi', title: '試験の題名です', intent, searchIntent: '試験の検索意図の説明です', angle: '試験の切り口。一般的な説明をする。', factsUsed: ['F1'] });
  assert.deepEqual(checkTopicCandidate(c('うなぎ 肝吸い 作り方'), ctx(['国産うなぎ とは 違い'])), []);
  assert.match(checkTopicCandidate(c('国産うなぎ 見分け方'), ctx(['国産うなぎ とは 違い'])).join(), /重なります/, '主題（国産うなぎ）が同じ');
  assert.match(checkTopicCandidate(c('うなぎ 蒲焼 白焼き 違い'), ctx(['うなぎ 蒲焼 とは'])).join(), /重なります/);
  assert.match(checkTopicCandidate(c('焼き鳥 温め直し'), ctx(['焼き鳥 持ち帰り 温め方'])).join(), /重なります/, '温め直し＝温め方');
  assert.deepEqual(checkTopicCandidate(c('うなぎ 白焼き 注文'), ctx(['うなぎ 白焼き 食べ方'])), []);
  // 2026-12-07 の2回目の本番の実行で通ってしまった言い換え
  const dup = (a, b) => assert.ok(intentsOverlap(a, b) && intentsOverlap(b, a), `${a} ／ ${b}`);
  const distinct = (a, b) => assert.ok(!intentsOverlap(a, b) && !intentsOverlap(b, a), `${a} ／ ${b}`);
  dup('焼き鳥 手羽先 温め直し', '焼き鳥 持ち帰り 温め方');
  dup('焼き鳥 鶏皮 焼き方', '焼き鳥 皮 焼き方');
  dup('焼き場 火 加減 判断', '焼き場 仕事');
  dup('焼き鳥 ショーケース 選ぶ', '焼き鳥 うなぎ ショーケース');
  dup('焼き場 火 判断 経験', '焼き場 火 加減 判断');
  // 主題が違う・品物が違う・行事が違う
  distinct('焼き鳥 ハツ 焼き加減', '焼き鳥 レバー 焼き加減');
  distinct('焼き鳥 ささみ 焼き方', '焼き鳥 皮 焼き方');
  distinct('うなぎ 温め方 家', '焼き鳥 持ち帰り 温め方');
  distinct('お花見 うなぎ 焼き鳥', '年末年始 うなぎ 焼き鳥');
  distinct('敬老の日 うなぎ 贈り物', '父の日 うなぎ 贈り物');
  dup('父の日 うなぎ 贈る', '父の日 うなぎ 贈り物');
  dup('クリスマス 焼き鶏 由来', 'クリスマス チキン 予約');
  // 用意した題材（人が別々の題材として選んだもの）の1,128組で、重なりになるのは4組だけ（2026-12-07 に測った）
  const curated = [...new Set(topics.map((t) => t.intent))];
  let hits = 0;
  for (let i = 0; i < curated.length; i += 1) for (let j = i + 1; j < curated.length; j += 1) if (intentsOverlap(curated[i], curated[j])) hits += 1;
  assert.ok(hits <= 4, `用意した題材の組の重なり ${hits}`);
});

await test('題材の生成の失敗：failed の記録・何も保存しない・鍵は消える／記事の回は no-topic で失敗（記事なし）', async () => {
  const { store, ops } = topicsSetup();
  const client = fakeClient({ topicsFail: true });
  const r = await replenishTopics({ ops, client, facts, existing: await store.listExisting(), now: NOW, log: quiet });
  assert.equal(r.status, 'failed');
  assert.equal(r.calls, 2);
  assert.equal(r.errors.length, 2);
  assert.ok(!ops.files.has(AUTO_TOPICS_PATH));
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH));
  const p = await recordTopicsRun(ops, r, { now: NOW });
  assert.equal(parseRunPath(p).status, 'failed');
  assert.equal(parseRunPath(p).slot, 'topics');
  // 記事の回：題材が無い → その場で1回足そうとして失敗 → 記事は書かない
  const client2 = fakeClient({ topicsFail: true });
  const post = await run(store, client2, {
    replenish: ({ existing }) => replenishTopics({ ops, client: client2, facts, existing, now: NOW, force: true, maxCalls: 1, log: quiet }),
  });
  assert.equal(post.status, 'failed');
  assert.equal(post.failureKind, 'no-topic');
  assert.equal(post.replenish.status, 'failed');
  assert.equal(client2.topicCalls, 1, 'その場で足すのは1回だけ');
  assert.equal([...ops.files.keys()].filter((k) => k.startsWith('blog/posts/')).length, 0);
  assert.ok(!ops.files.has(lockPath(DATE)));
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH));
});

await test('題材が尽きたら、記事の回の中で1回だけ足し、足した題材で書いて公開する', async () => {
  const { store, ops } = topicsSetup();
  const client = fakeClient({ topics: () => GOOD_TOPICS });
  const r = await run(store, client, {
    replenish: async ({ existing }) => {
      const x = await replenishTopics({ ops, client, facts, existing, now: NOW, force: true, maxCalls: 1, log: quiet });
      await recordTopicsRun(ops, x, { now: NOW });
      return x;
    },
  });
  assert.equal(r.status, 'published', r.reason);
  assert.equal(r.topic.source, 'auto');
  assert.equal(r.replenish.status, 'added');
  assert.equal(r.replenish.added, GOOD_TOPICS.length);
  assert.equal(client.topicCalls, 1);
  // 題材を出させるのは Haiku 5.5（effort medium）、記事を書く・事実確認も Haiku 5.5（effort high。2026-12-07 夜から）。どれもストリーミング
  const isTopicCall = (c) => Boolean(c.params.output_config?.format?.schema?.properties?.topics);
  assert.ok(client.calls.filter(isTopicCall).every((c) => c.params.model === 'claude-haiku-5-5' && c.params.output_config.effort === 'medium' && c.streamed));
  assert.ok(client.calls.filter((c) => !isTopicCall(c)).every((c) => c.params.model === 'claude-haiku-5-5' && c.params.output_config.effort === 'high' && c.streamed));
  const post = ops.files.get(postPath(DATE, r.slug)).body;
  const intent = parsePostMeta(post, `${DATE}-${r.slug}.md`).intent;
  assert.ok(GOOD_TOPICS.some((t) => t.intent === intent), '足した題材の検索語が前付けに入る');
  assert.equal(r.slug, topicId(GOOD_TOPICS.find((t) => t.intent === intent)));
  assert.ok([...ops.files.keys()].some((k) => /^blog\/runs\/2031-04-10\/\d{6}-topics-added\.json$/.test(k)));
  // 次の日は、足した題材の残りから選ぶ（もう足さない）
  const client2 = fakeClient({ topics: () => GOOD_TOPICS });
  const next = await run(store, client2, { now: new Date('2031-04-11T00:20:00Z'), replenish: () => assert.fail('足さない') });
  assert.equal(next.status, 'published', next.reason);
  assert.equal(next.topic.source, 'auto');
  assert.notEqual(next.topicId, r.topicId);
  assert.equal(client2.topicCalls, 0);
});

await test('用意した題材が先・足した題材は古い順（直近3本のカテゴリを避ける）・2回落ちた足した題材は使わない', () => {
  const auto = [
    { id: 'season-a1', category: 'season', title: '足した題材A', intent: 'あ い', angle: 'x', createdAt: '2031-01-02T00:00:00Z' },
    { id: 'unagi-b1', category: 'unagi', title: '足した題材B', intent: 'う え', angle: 'x', createdAt: '2031-01-01T00:00:00Z' },
    { id: 'yakitori-c1', category: 'yakitori', title: '足した題材C', intent: 'お か', angle: 'x', createdAt: '2031-01-03T00:00:00Z' },
  ];
  // 用意した題材が残っていれば、足した題材があっても用意した題材（これまでと同じ選び方）
  const fresh = readExistingPosts(makeContentDir());
  assert.equal(pickTopic(fresh, { date: DATE, autoTopics: auto }), pickTopic(fresh, { date: DATE }));
  assert.ok(topics.includes(pickTopic(fresh, { date: DATE, autoTopics: auto })));
  // 用意した題材を書き終えた：足した題材を古い順に。直近3本と同じカテゴリ（unagi）は後回し
  const used = [
    ...allStaticUsed().map((p) => ({ ...p })),
    ...[7, 8, 9].map((d) => ({ file: `2031-04-0${d}-unagi-r${d}.md`, slug: `unagi-r${d}`, title: `直近${d}`, intent: `直近 ${d}` })),
  ];
  assert.equal(countUnusedTopics(used, auto), 3);
  assert.equal(pickTopic(used, { date: DATE, autoTopics: auto }).id, 'season-a1');
  assert.equal(pickTopic(used, { date: DATE, autoTopics: auto, exclude: new Set(['season-a1']) }).id, 'yakitori-c1');
  assert.equal(pickTopic(used, { date: DATE, autoTopics: auto, exclude: new Set(['season-a1', 'yakitori-c1']) }).id, 'unagi-b1');
  assert.equal(pickTopic(used, { date: DATE, autoTopics: auto, exclude: new Set(['season-a1', 'yakitori-c1', 'unagi-b1']) }), null);
  // 1回落ちた題材は後ろへ、2回（検査）落ちた題材は使わない
  const once = [{ topicId: 'season-a1', date: '2031-04-01', kind: 'checks' }];
  assert.deepEqual(usableAutoTopics(auto, used, { failures: once }).map((t) => t.id), ['unagi-b1', 'yakitori-c1', 'season-a1']);
  const twice = [...once, { topicId: 'season-a1', date: '2031-04-02', kind: 'checks' }];
  assert.deepEqual(usableAutoTopics(auto, used, { failures: twice }).map((t) => t.id), ['unagi-b1', 'yakitori-c1']);
  // 書いた足した題材は使わない
  const written = [...used, { file: '2031-04-09-season-a1.md', slug: 'season-a1', title: '足した題材A', intent: 'あ い' }];
  assert.ok(!usableAutoTopics(auto, written).some((t) => t.id === 'season-a1'));
});

await test('季節の題材：期間の外の日は選ばない（retired にしない）・季節が来ればまた選ぶ（12/20：花見は選ばない・冬至は選ぶ）', () => {
  const used = allStaticUsed();
  // 2026-12-07 の本番で足した題材と同じ形（季節の期間は保存していない。読み込むときに題名・検索語の語で当てる）
  const hanami = { id: 'season-dimi3z', category: 'season', title: '花見に持っていく食べ物', intent: '花見 持ち帰り 食べ物', angle: 'x', source: 'auto', createdAt: '2026-12-07T10:13:59.000Z' };
  const toji = { id: 'season-qp0tq0', category: 'season', title: '冬至の日の食べもの', intent: '冬至 食べ物 由来', angle: 'x', source: 'auto', createdAt: '2026-12-07T10:14:00.000Z' };
  // 花見のほうが古い（ふだんは先に選ぶ）が、12/20 は花見の期間（3/10〜4/15）の外
  assert.equal(pickTopic(used, { date: '2026-12-20', autoTopics: [hanami, toji] }).id, toji.id);
  assert.equal(pickTopic(used, { date: '2026-12-20', autoTopics: [hanami] }), null, '花見しか無ければ選ばない');
  assert.equal(pickTopic(used, { date: '2027-03-20', autoTopics: [hanami, toji] }).id, hanami.id, '季節が来れば選ぶ');
  assert.equal(pickTopic(used, { date: '2026-12-23', autoTopics: [toji] }), null, '冬至の期間（12/1〜12/22）の次の日は選ばない');
  assert.equal(pickTopic(used, { date: '2027-12-01', autoTopics: [toji] }).id, toji.id, '次の年の期間にまた選ぶ');
  // 印は付けない・題材は変えない。日付を渡さなければ両方「使える」。数えるのは今日選べるものだけ
  assert.equal(hanami.retired, undefined);
  assert.deepEqual(usableAutoTopics([hanami, toji], used).map((t) => t.id), [hanami.id, toji.id]);
  assert.deepEqual(usableAutoTopics([hanami, toji], used, { date: '2026-12-20' }).map((t) => t.id), [toji.id]);
  assert.equal(countUnusedTopics(used, [hanami, toji], [], '2026-12-20'), 1);
  assert.equal(countUnusedTopics(used, [hanami, toji], [], '2027-04-01'), 1);
  assert.equal(countUnusedTopics(used, [hanami, toji]), 2);
  // 用意した題材にも語で当てる：「土用の丑の日とうなぎ」は 7/10〜7/31 だけ
  const doyo = topics.find((t) => t.intent === '土用の丑の日 うなぎ 由来');
  const exceptDoyo = used.filter((p) => p.intent !== doyo.intent);
  assert.deepEqual(seasonWindowOf(doyo), { from: '07-10', to: '07-31' });
  assert.equal(pickTopic(exceptDoyo, { date: '2026-12-20' }), null);
  assert.equal(pickTopic(exceptDoyo, { date: '2026-12-20', autoTopics: [hanami, toji] }).id, toji.id, '用意した題材が季節の外なら、足した題材から');
  assert.equal(pickTopic(exceptDoyo, { date: '2027-07-20' }), doyo);
  // 決まった期間（依頼の側の期間）。題名か検索語のどちらかに語があれば当てる
  const w = (title, intent = '試験 検索語') => seasonWindowOf({ title, intent });
  assert.deepEqual(w('冬至の日の食べもの'), { from: '12-01', to: '12-22' });
  assert.deepEqual(w('節分の夜に囲む食べ物'), { from: '01-15', to: '02-03' });
  assert.deepEqual(w('花見に持っていく食べ物'), { from: '03-10', to: '04-15' });
  assert.deepEqual(w('こどもの日に食べるもの'), { from: '04-20', to: '05-05' });
  assert.deepEqual(w('七夕の食べものと行事'), { from: '06-20', to: '07-07' });
  assert.deepEqual(w('試験の題名', '土用の丑の日 うなぎ 由来'), { from: '07-10', to: '07-31' });
  assert.deepEqual(w('中秋の名月と月見の食べ物'), { from: '09-01', to: '09-30' });
  assert.equal(w('焼き鳥の部位を並べて知る', '焼き鳥 部位 一覧'), null);
  // 年をまたぐ期間（Claude が出した期間）
  const yearEnd = { title: '試験の題名', intent: '試験 検索語', season: { from: '12-20', to: '01-05' } };
  assert.ok(inSeason(yearEnd, '2026-12-25') && inSeason(yearEnd, '2027-01-05'));
  assert.ok(!inSeason(yearEnd, '2027-01-06') && !inSeason(yearEnd, '2026-12-19'));
});

await test('季節の題材：Claude が出した期間を確かめて保存（決まった季節の語はその期間が先・形が違う期間は捨てる）', () => {
  const existingPosts = readExistingPosts(makeContentDir(allStaticUsed()));
  const base = { searchIntent: '試験の候補の検索意図の説明です', factsUsed: ['F1'] };
  const hina = { ...base, category: 'season', title: 'ひな祭りの行事食', intent: 'ひな祭り 行事食 由来', angle: 'ひな祭りの行事食の一般的な説明。由来は諸説あるので断定しない。', seasonFrom: '02-15', seasonTo: '03-03' };
  const hanamiNoWin = { ...base, category: 'season', title: '花見の席の持ち寄り', intent: '花見 持ち寄り 選び方', angle: '花見に持ち寄る食べ物の一般論。場所は書かない。', seasonFrom: '', seasonTo: '' };
  const hanamiOther = { ...base, category: 'season', title: '夜桜の楽しみ方', intent: '夜桜 花見 楽しみ', angle: '夜の花見の一般論。場所は書かない。', seasonFrom: '02-01', seasonTo: '02-20' };
  const plain = { ...base, category: 'yakitori', title: 'ねぎまという串の名前', intent: 'ねぎま 名前 由来', angle: '一般的な説明。名前の由来は諸説あるので断定しない。', seasonFrom: '', seasonTo: '' };
  const oneSide = { ...base, category: 'season', title: '秋の夜長の食卓', intent: '秋 夜長 食卓', angle: '秋の夜の食卓の一般論。', seasonFrom: '10-01', seasonTo: '' };
  const noDate = { ...base, category: 'season', title: '桃の節句の食卓', intent: '桃の節句 食卓 由来', angle: '桃の節句の行事食の一般論。', seasonFrom: '02-30', seasonTo: '03-03' };
  const tooLong = { ...base, category: 'season', title: '春から夏の献立', intent: '春 夏 献立', angle: '季節の献立の一般論。', seasonFrom: '03-01', seasonTo: '08-31' };
  const { accepted, rejected } = screenCandidates([hina, hanamiNoWin, hanamiOther, plain, oneSide, noDate, tooLong], { facts, existingPosts, autoTopics: [], now: NOW });
  assert.deepEqual(accepted.map((t) => t.title), [hina.title, hanamiNoWin.title, hanamiOther.title, plain.title], JSON.stringify(rejected));
  const season = (title) => accepted.find((t) => t.title === title).season;
  assert.deepEqual(season(hina.title), { from: '02-15', to: '03-03' }, 'Claude が出した期間');
  assert.deepEqual(season(hanamiNoWin.title), { from: '03-10', to: '04-15' }, '花見の語 → 決まった期間（Claude が空でも）');
  assert.deepEqual(season(hanamiOther.title), { from: '03-10', to: '04-15' }, '花見の語 → 決まった期間（Claude の期間より先）');
  assert.equal(season(plain.title), undefined, '季節に結びつかない題材には付けない');
  assert.ok(accepted.every((t) => !('seasonFrom' in t) && !('seasonTo' in t)));
  assert.deepEqual(rejected.map((x) => x.title), [oneSide.title, noDate.title, tooLong.title]);
  assert.ok(rejected.every((x) => x.reasons.some((r) => /季節の期間/.test(r))), JSON.stringify(rejected));
  // 保存した題材：期間の外の日は選ばない
  const hinaTopic = accepted.find((t) => t.title === hina.title);
  assert.ok(!inSeason(hinaTopic, DATE) && inSeason(hinaTopic, '2031-03-01'));
  // 前に足した題材（期間の項目が無い）は、見直しでも形の誤りにしない
  assert.deepEqual(candidateSeason({ title: '前の題材', intent: '前の 題材' }), { window: null });
  assert.ok(candidateSeason({ season: { from: '13-01', to: '01-05' } }).error);
});

await test('出力が上限（max_tokens）で止まったら、途中の答えは使わず、候補を半分にして同じ回で1度だけ頼み直す（max_tokens は 64000・考える量 medium）', async () => {
  // 1回目は上限で止まる → 候補を半分にして頼み直す → 頼み直しの答えだけ保存
  const { store, ops } = topicsSetup();
  const cut = { category: 'unagi', title: '途中で切れた答えの題材', intent: '途中 切れた 答え', searchIntent: '途中で切れた答えの試験です', angle: '途中で切れた答えの中の候補。保存しない。', factsUsed: ['F1'] };
  const client = fakeClient({ topics: (params, n) => (n === 1 ? [cut, ...GOOD_TOPICS] : GOOD_TOPICS), topicsStop: (n) => (n === 1 ? 'max_tokens' : 'end_turn') });
  const r = await replenishTopics({ ops, client, facts, existing: await store.listExisting(), now: NOW, log: quiet });
  assert.equal(r.status, 'added', r.reason);
  assert.equal(r.calls, 2);
  assert.equal(client.topicCalls, 2);
  const asked = client.calls.map((c) => /新しい題材を (\d+) 個/.exec(c.params.messages[0].content)?.[1]);
  assert.deepEqual(asked, ['20', '10'], '頼み直しは半分の数');
  assert.ok(client.calls.every((c) => c.params.max_tokens === 64000 && c.params.output_config.effort === 'medium' && c.streamed));
  const saved = JSON.parse(ops.files.get(AUTO_TOPICS_PATH).body);
  assert.ok(!saved.topics.some((t) => t.title === cut.title), '途中で切れた答えは保存しない');
  assert.deepEqual(saved.topics.map((t) => t.title), GOOD_TOPICS.map((t) => t.title));
  assert.match(r.errors.join(' / '), /max_tokens/);
  assert.match(r.errors.join(' / '), /半分/);
  assert.deepEqual(r.usage, { input_tokens: 18000, output_tokens: 64000 + 3000 }, '止まった呼び出しの分も数える');
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH));
  // 頼み直しても上限で止まる → それ以上は頼まない（1度だけ）・何も保存しない・failed
  const two = topicsSetup();
  const client2 = fakeClient({ topics: () => GOOD_TOPICS, topicsStop: () => 'max_tokens' });
  const r2 = await replenishTopics({ ops: two.ops, client: client2, facts, existing: await two.store.listExisting(), now: NOW, log: quiet });
  assert.equal(r2.status, 'failed');
  assert.equal(client2.topicCalls, 2);
  assert.ok(!two.ops.files.has(AUTO_TOPICS_PATH));
  assert.ok(!two.ops.files.has(TOPICS_LOCK_PATH));
  assert.equal(parseRunPath(await recordTopicsRun(two.ops, r2, { now: NOW })).status, 'failed');
  // 記事の回の「1回だけ足す」（maxCalls 1）でも、上限で止まったら1度だけ頼み直す
  const three = topicsSetup();
  const client3 = fakeClient({ topics: () => GOOD_TOPICS, topicsStop: (n) => (n === 1 ? 'max_tokens' : 'end_turn') });
  const r3 = await replenishTopics({ ops: three.ops, client: client3, facts, existing: await three.store.listExisting(), now: NOW, force: true, maxCalls: 1, log: quiet });
  assert.equal(r3.status, 'added', r3.reason);
  assert.equal(r3.calls, 2);
  // ほかの止まり方（refusal など）は頼み直さない
  const four = topicsSetup();
  const client4 = fakeClient({ topics: () => GOOD_TOPICS, topicsStop: () => 'refusal' });
  const r4 = await replenishTopics({ ops: four.ops, client: client4, facts, existing: await four.store.listExisting(), now: NOW, force: true, maxCalls: 1, log: quiet });
  assert.equal(r4.status, 'failed');
  assert.equal(client4.topicCalls, 1);
});

await test('題材の鍵：実行中（15分以内）なら skipped・人の鍵は消さない／古い鍵は引き継いで足す', async () => {
  const { store, ops } = topicsSetup();
  await ops.create(TOPICS_LOCK_PATH, JSON.stringify({ runId: 'other' }), 'application/json');
  const client = fakeClient({ topics: () => GOOD_TOPICS });
  const existing = await store.listExisting();
  const busy = await replenishTopics({ ops, client, facts, existing, now: NOW, log: quiet });
  assert.equal(busy.status, 'skipped');
  assert.match(busy.reason, /進行中/);
  assert.equal(client.calls.length, 0);
  assert.ok(ops.files.has(TOPICS_LOCK_PATH));
  ops.age(TOPICS_LOCK_PATH, LOCK_STALE_MS + 60_000);
  const r = await replenishTopics({ ops, client, facts, existing, now: NOW, log: quiet });
  assert.equal(r.status, 'added', r.reason);
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH));
});

await test('読めない topics-auto.json は上書きしない（failed・Claude も呼ばない）', async () => {
  const { store, ops } = topicsSetup();
  await ops.create(AUTO_TOPICS_PATH, '{壊れた', 'application/json');
  const client = fakeClient({ topics: () => GOOD_TOPICS });
  const r = await replenishTopics({ ops, client, facts, existing: await store.listExisting(), now: NOW, log: quiet });
  assert.equal(r.status, 'failed');
  assert.equal(client.calls.length, 0);
  assert.equal(ops.files.get(AUTO_TOPICS_PATH).body, '{壊れた');
  assert.ok(!ops.files.has(TOPICS_LOCK_PATH));
});

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(results.join('\n'));
console.log(process.exitCode ? '\n失敗があります' : `\nすべて通りました（${results.length} 件）`);
