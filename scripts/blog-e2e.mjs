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
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BlobStore, LOCK_STALE_MS, lockPath, memoryBlobOps, parseRunPath, postPath, runPath } from './blog-blob.mjs';
import {
  MAX_REVISIONS,
  acceptsEffort,
  buildPostFile,
  fileStore,
  parsePostMeta,
  pickTopic,
  readExistingPosts,
  runDailyPost,
  slugify,
  todayJst,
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

/**
 * 偽の Claude クライアント。呼び出しを記録する。
 * write(prompt, n)：書く呼び出しへの返事（記事のオブジェクト）。check(article)：事実確認の返事（unsupported の配列）。
 * fail：常に投げる（API の失敗）
 */
function fakeClient({ write, check = () => [], fail = false } = {}) {
  const calls = [];
  let writes = 0;
  return {
    calls,
    messages: {
      async create(params, opts) {
        calls.push({ params, opts });
        if (fail) throw new Error('API の試験用の失敗');
        if (params.output_config?.format) {
          return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ unsupported: check(params) }) }] };
        }
        writes += 1;
        const prompt = params.messages[0].content;
        const article = write ? write(prompt, writes, params) : articleFromPrompt(prompt);
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(article) }] };
      },
    },
  };
}

const quiet = { log() {}, warn() {}, error() {} };

function setup({ extraLocal = [], ops = memoryBlobOps() } = {}) {
  const dir = makeContentDir(extraLocal);
  const store = new BlobStore({ ops, readLocal: () => readExistingPosts(dir), parseMeta: parsePostMeta });
  return { dir, ops, store };
}

const run = (store, client, more = {}) =>
  runDailyPost({ store, facts, client, model: 'claude-haiku-4-5', now: NOW, log: quiet, ...more });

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

await test(`検査に通らない日：1＋${MAX_REVISIONS} 回試して draft（何も公開しない・原稿と指摘を返す）`, async () => {
  assert.equal(MAX_REVISIONS, 4);
  const { store, ops } = setup();
  // 毎回「絶品」（禁止の広告表現）を入れてくる
  const client = fakeClient({ write: (prompt) => articleFromPrompt(prompt, { extra: '絶品の香りです。' }) });
  const r = await run(store, client);
  assert.equal(r.status, 'draft');
  assert.equal(r.attempts, 1 + MAX_REVISIONS);
  assert.equal(client.calls.length, 1 + MAX_REVISIONS, '機械の検査で落ちるので事実確認は呼ばない');
  assert.equal(r.problems.length, 1 + MAX_REVISIONS);
  assert.ok(r.problems.every((p) => p.errors.some((e) => /広告表現/.test(e))));
  assert.ok(r.article?.body.includes('絶品'), '最後の原稿を返す');
  // 2回目からは前回の原稿と指摘を添えて直させる
  assert.equal(client.calls[0].params.messages.length, 1);
  assert.equal(client.calls[1].params.messages.length, 3);
  assert.match(client.calls[1].params.messages[2].content, /広告表現/);
  assert.equal([...ops.files.keys()].filter((k) => k.startsWith('blog/posts/')).length, 0);
  assert.ok(!ops.files.has(lockPath(DATE)));
});

await test('事実確認の指摘が削れない日も draft（事実確認は毎回呼ぶ）', async () => {
  const { store } = setup();
  const client = fakeClient({ check: () => [{ sentence: '本文に無い文で、削れない指摘です', reason: '裏づけがありません' }] });
  const r = await run(store, client);
  assert.equal(r.status, 'draft');
  assert.equal(r.attempts, 1 + MAX_REVISIONS);
  assert.equal(client.calls.length, 2 * (1 + MAX_REVISIONS));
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

await test('API の失敗だけの日は failed（draft にしない）・鍵は消える', async () => {
  const { store, ops } = setup();
  const r = await run(store, fakeClient({ fail: true }));
  assert.equal(r.status, 'failed');
  assert.equal(r.article, undefined);
  assert.ok(!ops.files.has(lockPath(DATE)));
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
  assert.equal(r.status, 'draft');
  assert.equal(r.attempts, 1);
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

await test('モデルごとの設定：Haiku 4.5 は effort なし・Haiku 5.5 などは書く呼び出しだけ effort high', async () => {
  const c1 = fakeClient();
  await run(setup().store, c1, { model: 'claude-haiku-4-5-20251001' });
  const [w1, f1] = c1.calls.map((c) => c.params);
  assert.equal(w1.output_config, undefined);
  assert.equal(w1.max_tokens, 16000);
  assert.equal(w1.temperature, 0.85);
  assert.equal(f1.output_config.effort, undefined);

  const c2 = fakeClient();
  const r2 = await run(setup().store, c2, { model: 'claude-haiku-5-5' });
  assert.equal(r2.effort, 'high');
  const [w2, f2] = c2.calls.map((c) => c.params);
  assert.equal(w2.output_config.effort, 'high');
  assert.equal(w2.max_tokens, 32000);
  assert.equal(w2.temperature, undefined);
  assert.equal(f2.output_config.effort, undefined, '事実確認の考える量は変えない');
  assert.ok(f2.output_config.format);
  assert.equal(f2.max_tokens, 16000);

  for (const m of ['claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-opus-4-5', 'claude-opus-5-5']) {
    assert.ok(acceptsEffort(m), m);
  }
  for (const m of ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-opus-4-1']) {
    assert.ok(!acceptsEffort(m), m);
  }
});

await test('題材：offset 0 はもとの選び方と同じ・offset 1 は別の題材', () => {
  const existing = readExistingPosts(makeContentDir());
  const used = new Set(existing.map((p) => p.intent));
  const unused = topics.filter((t) => !used.has(t.intent));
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

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(results.join('\n'));
console.log(process.exitCode ? '\n失敗があります' : `\nすべて通りました（${results.length} 件）`);
