// biome-ignore-all lint/security/noSecrets: Function names used as regression fixtures are false positives.

// コメント機能のバックエンドを強化した部分のテスト。
//
// テストは 6 本。
//   1. トランザクションの衝突（Prisma の P2034）を 409 で返すこと
//      （エラー変換の関数を実際に呼ぶ）
//   2〜5. migration 20260809000000_harden_clip_comments の SQL と
//      prisma/schema.prisma の字面を見る。SQL を DB に流しはしない。
//   6. コメントの投稿・削除・通報・通報の解決が、共通の順序
//      ユーザー → クリップ → コメント でロックを取ること（ソースの字面）
//
// 通報がクリップの削除や退会で閉じられることは、
// clip-comment-report-lifecycle.test.mjs で見ている。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/client";
import { assertAppearsInOrder, sourceSection } from "../helpers/source.mjs";

const errorsModule = await import("../../src/server/http/errors.ts");
const { toErrorPayload } = errorsModule.default ?? errorsModule;

test("retryable Prisma transaction conflicts map to HTTP 409", () => {
  // P2034 は、Prisma が「書き込みの衝突かデッドロックでトランザクションが失敗した。
  // やり直せば通るかもしれない」と知らせるエラー。行ロックを取り合う経路が
  // 増えたので、これを 500 ではなく 409 で返し、retryable: true で
  // 「同じリクエストをもう一度送ってよい」とクライアントに伝える。
  // ここで確かめるのは、P2034 を受け取ったあとの変換だけ。実際の DB で
  // デッドロックや書き込みの衝突が起きたときに、それが P2034 として届くかどうかは
  // 見ていない。渡すエラーはこのテストの中で作っている。
  const error = new PrismaClientKnownRequestError("deadlock", {
    code: "P2034",
    clientVersion: "test",
    meta: { operation: "comment moderation" },
  });

  // exposeDetails は、応答に details を含めるかどうか。本番では false にして
  // details を返さない。ここでは details の中身まで見たいので true にする。
  assert.deepEqual(toErrorPayload(error, { exposeDetails: true }), {
    status: 409,
    body: {
      message: "Transaction conflict; retry the request",
      code: "TRANSACTION_CONFLICT",
      details: {
        prismaCode: "P2034",
        retryable: true,
        meta: { operation: "comment moderation" },
      },
    },
  });
});

test("comment hardening migration enforces complete report resolution states", () => {
  const migration = readFileSync(
    "prisma/migrations/20260809000000_harden_clip_comments/migration.sql",
    "utf8",
  );
  // 改行やインデントの違いで外れないよう、連続する空白を 1 つの空白にしてから探す。
  const normalized = migration.replace(/\s+/g, " ");

  // CHECK 制約により、通報の行は次の 2 つの状態のどちらかでなければならない。
  // 未解決：resolved_at、resolved_by_id、resolution の 3 つとも空。
  assert.match(
    normalized,
    /"resolved_at" IS NULL AND "resolved_by_id" IS NULL AND "resolution" IS NULL/,
  );
  // 解決済み：resolved_at と resolution が入っていて、resolution は 4 種類のどれか。
  // resolved_by_id は求めない。解決した人のユーザー行が物理削除されると、
  // 外部キーの ON DELETE SET NULL で空になるため。
  assert.match(
    normalized,
    /"resolved_at" IS NOT NULL AND "resolution" IS NOT NULL AND "resolution" IN \('dismissed', 'comment_deleted', 'clip_deleted', 'owner_deleted'\)/,
  );
  // "resolution" IS NOT NULL を省いた書き方になっていないこと。
  // PostgreSQL では NULL IN (...) は true でも false でもなく UNKNOWN になり、
  // AND でつないだ全体も UNKNOWN になる。CHECK 制約は false のときだけ拒否し、
  // UNKNOWN は通すので、resolution が空の「解決済み」の行が入り込める。
  assert.doesNotMatch(
    normalized,
    /"resolved_at" IS NOT NULL AND "resolution" IN/,
    "a nullable IN expression makes a PostgreSQL CHECK evaluate to UNKNOWN and pass",
  );
});

test("comment migrations keep Prisma defaults and cascade indexes aligned", () => {
  // schema.prisma と migration の SQL が、同じ DB の形を表していること。
  // ずれていると、次に migrate dev で migration を作るとき、そのずれを
  // 埋める余計な SQL が混ざる。
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const hardeningMigration = readFileSync(
    "prisma/migrations/20260809000000_harden_clip_comments/migration.sql",
    "utf8",
  );

  const commentModel = sourceSection(
    schema,
    "model ClipComment {",
    "model ClipCommentReport {",
  );
  // updated_at は、コメントの表を作った migration（20260726000000_add_clip_comments）で
  // DEFAULT CURRENT_TIMESTAMP 付きで作られている。schema 側も @default(now()) を書いて、
  // DB の DEFAULT と合わせる。
  assert.match(
    commentModel,
    /updatedAt\s+DateTime\s+@default\(now\(\)\)\s+@updatedAt/,
  );
  // clip_id だけのインデックス。クリップを物理削除すると、CASCADE でそのクリップの
  // コメントを clip_id で探して消す。既存の (clip_id, id) のインデックスは、
  // 論理削除されていない行だけを持つ部分インデックスなので、論理削除済みの
  // コメントはそのインデックスでは探せない。そこで、すべての行を持つインデックスを足す。
  assert.match(commentModel, /@@index\(\[clipId\]\)/);
  assert.match(
    hardeningMigration.replace(/\s+/g, " "),
    /CREATE INDEX "clip_comments_clip_id_idx" ON "clip_comments"\("clip_id"\);/,
  );

  const reportModel = sourceSection(
    schema,
    "model ClipCommentReport {",
    "model Playlist {",
  );
  // (comment_id, reporter_id) の一意制約は、同じ人が同じコメントを 2 回通報できなくする。
  // 一意制約のインデックスは comment_id が先頭なので、comment_id での検索にも使える。
  // そのため comment_id だけのインデックスは重複として消し、代わりに reporter_id の
  // インデックスを足す。通報した人のユーザー行を物理削除すると、CASCADE で
  // その人の通報を reporter_id で探して消すため。
  assert.match(reportModel, /@@unique\(\[commentId, reporterId\]\)/);
  assert.match(reportModel, /@@index\(\[reporterId\]\)/);
  assert.doesNotMatch(reportModel, /@@index\(\[commentId\]\)/);
  // この migration は適用済みなのでガードを足さない。IF EXISTS /
  // IF NOT EXISTS を後から入れると checksum が変わり、適用済み環境と
  // 不一致になる。適用済みの形のままであることを固定する。
  assert.match(
    hardeningMigration,
    /DROP INDEX "clip_comment_reports_comment_id_idx";/,
  );
  assert.match(
    hardeningMigration.replace(/\s+/g, " "),
    /CREATE INDEX "clip_comment_reports_reporter_id_idx" ON "clip_comment_reports"\("reporter_id"\);/,
  );
});

test("hardening migration repairs the linked-extension expiry default", () => {
  // 拡張の連携トークンの有効期限（linked_extensions.expires_at）の DEFAULT。
  // 期限の列を足した migration（20260705000000_add_linked_extension_expires_at）は、
  // DEFAULT を付ける前の形で既に適用されている。適用済みの migration は、
  // 書き換えると checksum が合わなくなるので書き換えない。そのため DEFAULT は
  // この migration で付ける。
  // schema.prisma の @default と migration の SET DEFAULT の両方があることを見る。
  // 2 つは書き方が違う（'90 days'::interval と interval '90 days'）が、
  // PostgreSQL では同じ式として扱われる。
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const hardeningMigration = readFileSync(
    "prisma/migrations/20260809000000_harden_clip_comments/migration.sql",
    "utf8",
  ).replace(/\s+/g, " ");

  assert.match(
    schema,
    /expiresAt\s+DateTime\s+@default\(dbgenerated\("\(now\(\) \+ '90 days'::interval\)"\)\)/,
  );
  assert.match(
    hardeningMigration,
    /ALTER TABLE "linked_extensions" ALTER COLUMN "expires_at" SET DEFAULT \(now\(\) \+ interval '90 days'\);/,
  );
});

test("comment hardening migration trims JavaScript Unicode whitespace", () => {
  // コメント本文の CHECK 制約（clip_comments_body_nonblank_check）は、前後の空白を
  // 除いた長さが 1〜500 であることを求める。サーバーは本文を JavaScript の trim() で
  // 整えてから保存する。HTTP を通らずに書き込まれた行も同じ基準で拒否できるよう、
  // DB 側も同じ文字を空白として扱う。
  // PostgreSQL の btrim は、除く文字を指定しないと半角スペースしか除かない。
  // そのままだと、全角スペース（U+3000）だけの本文を DB は空でないと判定する。
  // そこで JavaScript の trim() が除く文字を、U&'...' の書き方で並べて btrim に渡している。
  const migration = readFileSync(
    "prisma/migrations/20260809000000_harden_clip_comments/migration.sql",
    "utf8",
  );

  // 並べた文字のうち、タブ（\0009）、改行しない空白（\00A0）、全角スペース（\3000）、
  // BOM（\FEFF）がこの順で入っていることを、代表として見る。
  assert.match(migration, /U&'\\0009.*\\00A0.*\\3000.*\\FEFF'/s);
  // 除く文字を指定しない btrim("body") が残っていないこと。
  assert.doesNotMatch(migration, /char_length\(btrim\("body"\)\)/);
});

test("comment mutations use the common lock order and creation requires an active owner", () => {
  // コメントを書き換える 4 つの経路（投稿・削除・通報・通報の解決）が、
  // 共通の順序 ユーザー → クリップ → コメント でロックを取ること。
  const service = readFileSync("src/server/services/comments.ts", "utf8");
  const repository = readFileSync(
    "src/server/repositories/comments.ts",
    "utf8",
  );

  const create = sourceSection(
    service,
    "async function createCommentWithPolicies",
    "async function assertClipIsActive",
  );
  // 投稿（createCommentWithPolicies）の手順。
  // 1. クリップの所有者を読んでおく（findActiveOwnerById）
  // 2. 投稿者と所有者をロックする（lockActorAndClipOwner）
  // 3. 投稿者が退会していないかを確かめる
  // 4. 同じ clientRequestId の投稿が既にあれば、それをそのまま返す（冪等リプレイ）
  // 5. 所有者が退会していないかを確かめる
  // 6. クリップをロックする（lockActiveById）
  // 7. ロックしたクリップの所有者が、1 で読んだ人と同じかを確かめる
  // 冪等リプレイは所有者チェックより前。既に成功した投稿の再送が、その後の
  // 所有者退会で失敗に変わると冪等性の契約が壊れる。
  assertAppearsInOrder(create, [
    "findActiveOwnerById",
    "lockActorAndClipOwner",
    "isActive(locked.actor)",
    "replayExistingComment",
    "isActive(locked.owner)",
    "lockActiveById",
    "clip.userId",
  ]);
  assert.match(
    create,
    /lockActorAndClipOwner\(userId, clipOwner\.userId, tx\)/,
  );
  // 退会した所有者のクリップは読み取り経路が 200 で配信し続けるため、
  // 投稿だけを止める理由が伝わるコードで返す。404 に戻してはいけない。
  assert.match(
    create,
    /if \(!isActive\(locked\.owner\)\) \{\s*throw new ConflictError\(/,
  );
  assert.match(create, /"CLIP_OWNER_RETIRED"/);
  // 7 の確認。2 でロックしたのは 1 で読んだ人なので、1 のあとでクリップの所有者が
  // 別の人に変わっていたら、新しい所有者のロックは取れていない。そのときは投稿せずに 404 を返す。
  assert.match(
    create,
    /if \(String\(clip\.userId\) !== String\(clipOwner\.userId\)\) \{\s*throw new NotFoundError\("Clip not found"\)/,
  );

  // コメントの削除（deleteClipComment）。消せるのは投稿者本人か、クリップの所有者。
  // 操作者をロック → クリップとコメントをロック → そのコメントの未解決の通報を
  // "comment_deleted" で閉じる → コメントを論理削除、の順。
  // 消したあとは、通報を閉じる API がそのコメントを見つけられなくなるので、消す前に閉じる。
  const deletion = sourceSection(
    service,
    "export async function deleteClipComment",
    "export async function reportClipComment",
  );
  assertAppearsInOrder(deletion, [
    "lockActiveUser",
    "lockClipCommentForModeration",
    "resolveClipCommentReports",
    '"comment_deleted"',
    "softDeleteClipComment",
  ]);

  // 通報（reportClipComment）。clip-comment-report-lifecycle.test.mjs でも、
  // 同じ順序をもう少し細かく見ている。
  const report = sourceSection(
    service,
    "export async function reportClipComment",
    "export async function listClipCommentReports",
  );
  assertAppearsInOrder(report, [
    "findActiveOwnerById",
    "lockActorAndClipOwner",
    "lockClipCommentForModeration",
    "createClipCommentReport",
  ]);

  // 所有者が通報を「問題なし」として閉じる操作（resolveClipCommentReportsAsOwner）。
  // ここだけ sourceSection ではなく slice で切り出している。この関数がファイルの
  // 最後にあり、終わりの目印にできる次の関数が無いため。
  // 関数が見つからないと indexOf が -1 になり、slice(-1) は最後の 1 文字だけを返す。
  // そのときは下の assertAppearsInOrder が落ちるので、見逃しにはならない。
  const resolve = service.slice(
    service.indexOf("export async function resolveClipCommentReportsAsOwner"),
  );
  assertAppearsInOrder(resolve, [
    "lockActiveUser",
    "lockClipCommentForModeration",
    "resolveClipCommentReports",
  ]);

  // 削除・通報・通報の解決の 3 経路が使う lockClipCommentForModeration の中で、
  // clips の行を先に、clip_comments の行をあとにロックしていること。JOIN した 1 つの
  // SQL で FOR UPDATE をかけると、2 つの行のどちらを先にロックするかが決まらないので、
  // SQL を 2 つに分けて順番を固定している。
  const moderationLock = repository.slice(
    repository.indexOf("export async function lockClipCommentForModeration"),
    repository.indexOf("export function softDeleteClipComment"),
  );
  assertAppearsInOrder(moderationLock, ["FROM clips", "FROM clip_comments"]);
});
