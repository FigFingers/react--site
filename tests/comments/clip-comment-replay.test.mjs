import assert from "node:assert/strict";
import { test } from "node:test";

// DB には触れず、サービスが読み込む prisma を偽物に差し替えて、論理削除されたクリップへの
// 再送を動かす。SQL の中身と、ロックが実際に同時実行を止めるかどうかは見ていない。
const unexpectedQuery = async () => {
  throw new Error("unexpected query");
};
const tx = {
  $queryRaw: unexpectedQuery,
  clip: { findFirst: unexpectedQuery },
  clipComment: { findUnique: unexpectedQuery, create: unexpectedQuery },
};
globalThis.prisma = { $transaction: async (run) => run(tx) };
const commentsModule = await import("../../src/server/services/comments.ts");
const { createClipCommentAsUser } = commentsModule.default ?? commentsModule;

const savedComment = {
  id: 10n,
  clipId: 5n,
  userId: 1n,
  body: "hello",
  atMs: null,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  deletedAt: null,
  user: { name: "Alice", deletedAt: null },
};

test("a retry after the clip is soft-deleted returns the comment that was already saved", async (t) => {
  // 投稿は成功したが応答が届かず、そのあいだにクリップが論理削除された場合。
  // 論理削除ではコメントは消えないので、再送には保存済みのコメントを返す。
  t.mock.method(tx.clip, "findFirst", async () => null);
  t.mock.method(tx, "$queryRaw", async () => [{ id: 1n }]);
  const lookup = t.mock.method(
    tx.clipComment,
    "findUnique",
    async () => savedComment,
  );

  const comment = await createClipCommentAsUser(1, 5, "hello", null, "req-1");

  assert.deepEqual(comment, {
    id: 10,
    clipId: 5,
    userId: 1,
    username: "Alice",
    body: "hello",
    atMs: null,
    createdAt: savedComment.createdAt,
  });
  assert.deepEqual(lookup.mock.calls[0].arguments[0].where, {
    userId_clientRequestId: { userId: 1n, clientRequestId: "req-1" },
  });
});

test("a soft-deleted clip still rejects a comment that was never saved", async (t) => {
  t.mock.method(tx.clip, "findFirst", async () => null);
  t.mock.method(tx, "$queryRaw", async () => [{ id: 1n }]);
  t.mock.method(tx.clipComment, "findUnique", async () => null);

  await assert.rejects(createClipCommentAsUser(1, 5, "hello", null, "req-2"), {
    status: 404,
    code: "NOT_FOUND",
  });
});

test("a retired user cannot replay onto a soft-deleted clip", async (t) => {
  t.mock.method(tx.clip, "findFirst", async () => null);
  t.mock.method(tx, "$queryRaw", async () => []);

  await assert.rejects(createClipCommentAsUser(1, 5, "hello", null, "req-1"), {
    status: 401,
  });
});

test("without clientRequestId, a soft-deleted clip returns 404 without locking anyone", async (t) => {
  t.mock.method(tx.clip, "findFirst", async () => null);

  await assert.rejects(createClipCommentAsUser(1, 5, "hello", null), {
    status: 404,
    code: "NOT_FOUND",
  });
});
