// biome-ignore-all lint/security/noSecrets: Japanese fixtures and field names are false positives.

// 一覧 API の検索語が、スキーマの検証から並べ替えまで正しくつながっているかを確かめる。
//
// 検索語は、クリップの一覧では title、プレイリストの一覧では name で受け取る。
// 受け取った語は次の 3 段を通る。このファイルでは各段を別々に確かめる。
//
//   1. 検証（zod スキーマ）
//      検索語を 200 文字までに制限する。超えると parseSearchParams が
//      BadRequestError を投げ、ルートは 400 を返す。
//   2. 絞り込み（リポジトリ層の build*KeywordConditions）
//      検索語を空白で区切ってキーワードにし、Prisma の where 条件に変える。
//      キーワード同士は AND で、1 つのキーワードの中ではフィールド同士が OR。
//   3. 並べ替え（サービス層の rankByKeywords）
//      DB から取ってきた 1 ページの中だけを、一致の度合いの高い順に並べ替える。
//      ページをまたいだ並べ替えはしない。2 ページ目に点の高い行があっても、
//      1 ページ目の行より前には来ない。次のページのカーソルは並べ替える前の順で
//      作るので、並べ替えてもページの境目はずれない。
//
// どのテストも DB には問い合わせない。見ているのは「Prisma に渡す where の形」と
// 「純粋な関数の戻り値」だけ。その where で PostgreSQL が本当に期待どおりの行を
// 返すか（大文字小文字を区別しない一致や、VOD をたどる結合の結果）は、ここでは
// 確かめていない。

import assert from "node:assert/strict";
import test from "node:test";

// MAX_QUERY_LENGTH は検索語の最大長（200）。スキーマも同じ定数を使っているので、
// テストに 200 を直書きせず、この定数から境界の値を作る。
// rankByKeywords は 3 段目の並べ替えをする関数。
const { MAX_QUERY_LENGTH, rankByKeywords } = await import(
  "../../src/lib/search/utils.ts"
);
// 2 段目。どちらも検索語から条件のオブジェクトを作って返すだけの関数。
// リポジトリを import すると Prisma Client も読み込まれるが、どちらの関数も
// 問い合わせをしないので DB には接続しない。
const { buildClipKeywordConditions } = await import(
  "../../src/server/repositories/clips.ts"
);
const { buildPlaylistKeywordConditions } = await import(
  "../../src/server/repositories/playlists.ts"
);
// 1 段目。clipCursorListQuerySchema は GET /api/v1/clips、
// playlistCursorListQuerySchema は GET /api/v1/playlists が実際に使う。
// clipListQuerySchema（オフセット方式）は今どのルートからも使われていないが、
// 同じ上限が付いていることだけを確かめる。
const { clipCursorListQuerySchema, clipListQuerySchema } = await import(
  "../../src/server/schemas/clips.schema.ts"
);
const { playlistCursorListQuerySchema } = await import(
  "../../src/server/schemas/playlists.schema.ts"
);

// ---------------------------------------------------------------------------
// 2 段目：検索語 → Prisma の where 条件
// ---------------------------------------------------------------------------

test("clip search matches each keyword against title / name / epnum / VOD name", () => {
  // 空白で区切られた 2 語。SQL にすると、おおよそ次の条件になる。
  //   (title ILIKE '%進撃%' OR name ILIKE '%進撃%' OR epnum ILIKE '%進撃%'
  //      OR vod.name ILIKE '%進撃%')
  //   AND (title ILIKE '%第1話%' OR ... )
  // つまり「どちらの語も、4 つのフィールドのどこかに含まれている」クリップだけが残る。
  const conditions = buildClipKeywordConditions("進撃 第1話");

  // キーワード同士は AND（配列の各要素）、フィールド間は OR
  // 戻り値は 1 語につき 1 要素の配列で、リポジトリはこれをそのまま where.AND に入れる。
  // 2 語なので要素は 2 つ。
  assert.equal(conditions.length, 2);
  // 1 語目の条件を丸ごと比べる。
  // - 見るフィールドは title・name・epnum・VOD 名の 4 つで、どれか 1 つに
  //   含まれていればよい（OR）。フィールドが増えたり減ったりすると、ここで落ちる。
  // - contains は部分一致、mode: "insensitive" は大文字小文字を区別しない指定。
  //   PostgreSQL では ILIKE '%語%' になる。
  // - vod: { name: ... } は、クリップから VOD をたどる条件。VOD 名
  //   （例: Netflix）でもクリップを探せるようにするためのもの。
  assert.deepEqual(conditions[0], {
    OR: [
      { title: { contains: "進撃", mode: "insensitive" } },
      { name: { contains: "進撃", mode: "insensitive" } },
      { epnum: { contains: "進撃", mode: "insensitive" } },
      { vod: { name: { contains: "進撃", mode: "insensitive" } } },
    ],
  });
  // 2 語目も同じ形なので、語の順番と中身だけを見る。
  // 入力の順に条件が並び、2 つ目の条件が「第1話」になっていること。
  assert.equal(conditions[1].OR[0].title.contains, "第1話");
});

test("clip search splits on full-width spaces and caps the keyword count", () => {
  // 前後の空白、全角空白（　）、連続した半角空白が混ざっていても、空の語は作らず、
  // a・b・c の 3 語になる。日本語の入力では全角空白で区切ることが多いので、
  // 半角空白と同じに扱う必要がある。
  assert.equal(buildClipKeywordConditions("  a　b   c  ").length, 3);
  // 11 語入れても、条件は 10 個で止まる（上限は utils.ts の MAX_KEYWORDS）。
  // 残るのは先頭の 10 語で、11 語目の eleven は捨てられる。
  // クリップでは語が 1 つ増えるたびに、4 つの条件を OR でつないだ塊が 1 つ増えるので、
  // 語の数に上限を付けて、問い合わせが際限なく重くならないようにしている。
  assert.equal(
    buildClipKeywordConditions(
      "one two three four five six seven eight nine ten eleven",
    ).length,
    10,
  );
});

test("an absent or blank search query adds no condition at all", () => {
  // 条件が 1 つでも残ると、検索していないときに全件が絞り込まれてしまう
  // 例えば全角空白を語として残すと contains: "　" という条件になり、
  // 全角空白を含む行しか出てこなくなる。
  //
  // 次の 4 つは、どれも「検索していない」として扱うべき入力。
  //   undefined … クエリに title / name が無い（いちばん普通の一覧表示）
  //   ""        … ?title= のように、値が空のまま送られてきた
  //   "   "     … 半角空白だけ
  //   "　"      … 全角空白だけ
  // どれも空の配列になること。リポジトリは配列が空なら where.AND を作らない。
  // クリップとプレイリストの両方を同じ入力で確かめる。
  // assert.deepEqual の第 3 引数の String(query) は、落ちたときに
  // どの入力だったかを表示するためのもの。
  for (const query of [undefined, "", "   ", "　"]) {
    assert.deepEqual(buildClipKeywordConditions(query), [], String(query));
    assert.deepEqual(buildPlaylistKeywordConditions(query), [], String(query));
  }
});

test("playlist search matches each keyword against the playlist name", () => {
  // プレイリストは名前だけを見る。クリップと違ってフィールドが 1 つなので
  // OR の塊は作らず、1 語につき name の条件が 1 つになる。
  // 配列の要素同士は AND なので、2 語とも名前に含まれるプレイリストだけが残る。
  // 数字だけの語（2026）も、ほかの語と同じく文字列の部分一致として扱う。
  assert.deepEqual(buildPlaylistKeywordConditions("お気に入り 2026"), [
    { name: { contains: "お気に入り", mode: "insensitive" } },
    { name: { contains: "2026", mode: "insensitive" } },
  ]);
});

// ---------------------------------------------------------------------------
// 1 段目：検索語の長さの上限
// ---------------------------------------------------------------------------

test("route query length is enforced by the schema, not just by the utility", () => {
  // 検索語の長さは、スキーマでしか制限していない。utils.ts の parseKeywords は
  // 語の数を 10 個に切るだけで、1 語の長さは見ない。スキーマから上限が消えると、
  // 何千文字の検索語でもそのまま ILIKE のパターンになってしまう。
  //
  // 境界の両側を用意する。上限ちょうど（200 文字）は通り、1 文字超え（201 文字）は
  // 弾かれること。両側を見るので、「上限が無い」場合と「上限が 1 ずれている」場合の
  // どちらも見つけられる。
  const atLimit = "a".repeat(MAX_QUERY_LENGTH);
  const overLimit = "a".repeat(MAX_QUERY_LENGTH + 1);

  // GET /api/v1/clips が使うスキーマ。200 文字は通る。
  assert.equal(
    clipCursorListQuerySchema.safeParse({ title: atLimit }).success,
    true,
  );
  // 201 文字は弾かれる。実際のルートでは parseSearchParams が
  // BadRequestError（INVALID_QUERY）を投げ、400 が返る。
  assert.equal(
    clipCursorListQuerySchema.safeParse({ title: overLimit }).success,
    false,
  );
  // オフセット方式のスキーマにも同じ上限が付いていること。
  assert.equal(
    clipListQuerySchema.safeParse({ title: overLimit }).success,
    false,
  );
  // GET /api/v1/playlists が使うスキーマ。検索語のキーは title ではなく name。
  assert.equal(
    playlistCursorListQuerySchema.safeParse({ name: atLimit }).success,
    true,
  );
  assert.equal(
    playlistCursorListQuerySchema.safeParse({ name: overLimit }).success,
    false,
  );
});

// ---------------------------------------------------------------------------
// 3 段目：取得済みページの並べ替え
// ---------------------------------------------------------------------------

test("rankByKeywords orders a page by score and keeps ties in cursor order", () => {
  // DB から返ってきた 1 ページ分を想定した行。id の大きい順に並べてあるのは、
  // リポジトリが新しい順（createdAt と id の降順）で取ってくるのを真似ているため。
  // 点数は utils.ts の scoreFields で決まる。大文字小文字は区別しない。
  //   完全一致 300 > 前方一致 200 > 部分一致 100 > 一致なし 0
  const rows = [
    { id: 3, title: "Best of Netflix" }, // 部分一致 100
    { id: 2, title: "Netflix" }, // 完全一致 300
    { id: 1, title: "Netflix Original" }, // 前方一致 200
    { id: 0, title: "Prime Video" }, // 不一致 0
  ];

  // rankByKeywords の第 3 引数は、行から点を付けるフィールドの値を取り出す関数。
  // ここでは title だけ。
  // 期待する id の並びは、点の高い順に 2（完全）→ 1（前方）→ 3（部分）→ 0（なし）。
  // 0 点の行も消えずに最後に残る。rankByKeywords は並べ替えるだけで、
  // 行を絞り込むのは 2 段目の where 条件の役目。
  // 同点の扱いは、下の「is stable for equal scores」で確かめる。
  assert.deepEqual(
    rankByKeywords(rows, ["netflix"], (row) => [row.title]).map((r) => r.id),
    [2, 1, 3, 0],
  );
});

test("rankByKeywords keeps the original order when nothing is searched", () => {
  // キーワードが空（検索していない）ときは、点を付けずに、並びを変えないまま返す。
  // 第 3 引数の関数も呼ばれない。
  const rows = [{ id: 3 }, { id: 2 }, { id: 1 }];
  const ranked = rankByKeywords(rows, [], (row) => [String(row.id)]);

  // 並びは入力と同じ。
  assert.deepEqual(ranked, rows);
  // ただし、入力の配列そのものではなくコピーを返すこと。assert/strict の notEqual は
  // 参照が違うことを見る。配列の sort() はその場で並べ替えるので、実装でうっかり
  // rows.sort(...) と書くと、呼び出し元の配列まで並び替わってしまう。
  assert.notEqual(ranked, rows, "入力配列を書き換えずコピーを返すこと");
});

test("rankByKeywords is stable for equal scores", () => {
  // 同点はカーソル順（= 取得順）のまま。ここが崩れるとページ間で並びが揺れる。
  // 3 行とも、大文字小文字を無視すれば "netflix" と完全に一致するので、
  // 全部 300 点で同点になる。
  const rows = [
    { id: 9, title: "Netflix" },
    { id: 8, title: "netflix" },
    { id: 7, title: "NETFLIX" },
  ];

  // 期待する並びは入力と同じ 9 → 8 → 7。実装は、点が同じなら元の位置（index）の
  // 小さい方を先にする比較をしているので、sort が安定かどうかに頼らずに順が保たれる。
  assert.deepEqual(
    rankByKeywords(rows, ["netflix"], (row) => [row.title]).map((r) => r.id),
    [9, 8, 7],
  );
});
