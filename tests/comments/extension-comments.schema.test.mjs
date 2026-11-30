// 拡張機能からコメントを読み書きするときの、入力の形のテスト。
//
// 入力を zod のスキーマ（src/server/schemas/extension.schema.ts）の safeParse に直接通し、
// 通るか落ちるかだけを見る。DB にもルートにもつながない。
//   - extensionCommentListQuerySchema：コメント一覧のクエリ
//   - extensionCommentCreateBodySchema：コメント投稿のリクエストの中身
// どちらも extensionInstanceId（拡張の instance ID。UUID）が必須。
// .strict() なので、スキーマに無いキーが付いていたら落とす。
//
// 投稿の atMs（時刻アンカー）は、このファイルでは見ていない。
import assert from "node:assert/strict";
import { test } from "node:test";

// Using dynamic import to resolve TypeScript paths via tsx
const { extensionCommentListQuerySchema, extensionCommentCreateBodySchema } =
  await import("../../src/server/schemas/extension.schema.ts");

// 一覧のクエリ。クエリ文字列の値は文字列で届くので、cursor と limit は
// 数字の文字列を数に変えて受け取る（z.coerce）。
// cursor は、前のページの最後のコメントの id。一覧はこの id より小さい id のコメントを返す。
// limit は 1 ページの件数で、1〜100。省くと 20。
// biome-ignore lint/security/noSecrets: Schema name is a false positive.
test("extensionCommentListQuerySchema", async (t) => {
  const schema = extensionCommentListQuerySchema;

  await t.test("valid query parameters", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      cursor: "42",
      limit: "20",
    });
    assert.strictEqual(result.success, true);
    if (result.success) {
      // 文字列の "42" と "20" が、数の 42 と 20 になっていること。
      assert.strictEqual(result.data.cursor, 42);
      assert.strictEqual(result.data.limit, 20);
    }
  });

  await t.test("default limit", () => {
    // cursor も limit も省く。最初のページを、既定の 20 件で取る形。
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
    });
    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.strictEqual(result.data.limit, 20);
      assert.strictEqual(result.data.cursor, undefined);
    }
  });

  // cursor の 0 と負の数を落とす。コメントの id は 1 から始まるので、
  // どちらも前のページの最後の id にはなりえない。
  // 特に 0 を通すと、一覧を読む側（listClipCommentsByIdCursor）は if (opts.cursor) で
  // 「cursor 無し」と同じに扱い、気づかないうちに最初のページを返してしまう。
  await t.test("cursor must be positive", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      cursor: "0",
    });
    assert.strictEqual(result.success, false);
  });

  await t.test("cursor must not be negative", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      cursor: "-1",
    });
    assert.strictEqual(result.success, false);
  });

  // limit の境目。1 と 100 は通り、その外側の 0 と 101 は落ちる。
  await t.test("limit min boundary", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      limit: "1",
    });
    assert.strictEqual(result.success, true);
  });

  await t.test("limit min boundary - 0", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      limit: "0",
    });
    assert.strictEqual(result.success, false);
  });

  await t.test("limit max boundary", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      limit: "100",
    });
    assert.strictEqual(result.success, true);
  });

  await t.test("limit max boundary + 1", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      limit: "101",
    });
    assert.strictEqual(result.success, false);
  });

  // extensionInstanceId は、UUID の形でなければ落とし、無くても落とす。
  await t.test("invalid uuid", () => {
    const result = schema.safeParse({
      extensionInstanceId: "not-a-uuid",
    });
    assert.strictEqual(result.success, false);
  });

  await t.test("missing extensionInstanceId", () => {
    const result = schema.safeParse({
      cursor: "42",
    });
    assert.strictEqual(result.success, false);
  });

  // スキーマに無いキー（unknownKey）が付いていたら落とす。
  await t.test(".strict() rejects unknown keys", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      unknownKey: "value",
    });
    assert.strictEqual(result.success, false);
  });
});

// 投稿のリクエストの中身。body はコメントの本文。上限の 500 文字は前後の空白も
// 含めて送られてきたままの長さで数え、空かどうかは前後の空白を除いてから見る。
// clientRequestId は任意。
test("extensionCommentCreateBodySchema", async (t) => {
  const schema = extensionCommentCreateBodySchema;

  await t.test("valid body", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "This is a comment",
    });
    assert.strictEqual(result.success, true);
  });

  // clientRequestId は、同じ投稿を送り直したときに 2 つ目を作らないためのキー
  // （冪等キー）。同じ clientRequestId と同じ中身で送り直せば、サーバーは最初の投稿を
  // そのまま返す。省いてもよいが、付けるなら UUID の形でなければ落とす。
  await t.test("clientRequestId は任意の UUID", () => {
    const base = {
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "comment",
    };
    assert.equal(
      schema.safeParse({
        ...base,
        clientRequestId: "550e8400-e29b-41d4-a716-446655440001",
      }).success,
      true,
    );
    // UUID でない文字列は落ちる。
    assert.equal(
      schema.safeParse({ ...base, clientRequestId: "retry-1" }).success,
      false,
    );
  });

  // 本文の長さの境目。1 文字と 500 文字は通り、501 文字は落ちる。
  // 上限は Unicode の code point で数える（src/lib/comments/text.ts）。
  // ここで使う "a" は UTF-16 で数えても code point で数えても 1 文字なので、
  // 数え方の違いまでは、このテストでは見ていない。
  await t.test("body min boundary", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "a",
    });
    assert.strictEqual(result.success, true);
  });

  await t.test("body 500 characters", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "a".repeat(500),
    });
    assert.strictEqual(result.success, true);
  });

  await t.test("body 501 characters", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "a".repeat(501),
    });
    assert.strictEqual(result.success, false);
  });

  // 前後の空白は除いてから受け取る。保存されるのは除いたあとの "hello"。
  await t.test("body with leading/trailing whitespace gets trimmed", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "  hello  ",
    });
    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.strictEqual(result.data.body, "hello");
    }
  });

  // 空白だけの本文は、除くと空になるので落とす。
  await t.test("body empty after trim", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "   ",
    });
    assert.strictEqual(result.success, false);
  });

  // extensionInstanceId と body は必須。extensionInstanceId は UUID の形であること。
  await t.test("invalid uuid", () => {
    const result = schema.safeParse({
      extensionInstanceId: "not-a-uuid",
      body: "comment",
    });
    assert.strictEqual(result.success, false);
  });

  await t.test("missing extensionInstanceId", () => {
    const result = schema.safeParse({
      body: "comment",
    });
    assert.strictEqual(result.success, false);
  });

  await t.test("missing body", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
    });
    assert.strictEqual(result.success, false);
  });

  // スキーマに無いキー（unknownKey）が付いていたら落とす。
  await t.test(".strict() rejects unknown keys", () => {
    const result = schema.safeParse({
      extensionInstanceId: "550e8400-e29b-41d4-a716-446655440000",
      body: "comment",
      unknownKey: "value",
    });
    assert.strictEqual(result.success, false);
  });
});
