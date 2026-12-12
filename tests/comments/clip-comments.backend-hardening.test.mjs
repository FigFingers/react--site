// biome-ignore-all lint/security/noSecrets: Function names used as regression fixtures are false positives.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/client";
import { assertAppearsInOrder, sourceSection } from "../helpers/source.mjs";

const errorsModule = await import("../../src/server/http/errors.ts");
const { toErrorPayload } = errorsModule.default ?? errorsModule;

test("retryable Prisma transaction conflicts map to HTTP 409", () => {
  // P2034 は、書き込みの衝突かデッドロックでトランザクションが失敗したことを示すエラーで、
  // やり直せば通るかもしれない。500 ではなく 409 と retryable: true で返す。
  // 実際の DB の衝突が P2034 として届くかどうかまでは見ていない。
  const error = new PrismaClientKnownRequestError("deadlock", {
    code: "P2034",
    clientVersion: "test",
    meta: { operation: "comment moderation" },
  });

  // 本番では exposeDetails が false で、details は返さない。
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
  const normalized = migration.replace(/\s+/g, " ");

  assert.match(
    normalized,
    /"resolved_at" IS NULL AND "resolved_by_id" IS NULL AND "resolution" IS NULL/,
  );
  // 解決済みの行に resolved_by_id は求めない。解決した人のユーザー行が物理削除されると、
  // ON DELETE SET NULL で空になるため。
  assert.match(
    normalized,
    /"resolved_at" IS NOT NULL AND "resolution" IS NOT NULL AND "resolution" IN \('dismissed', 'comment_deleted', 'clip_deleted', 'owner_deleted'\)/,
  );
  // resolution が NULL だと IN (...) は UNKNOWN になり、CHECK 制約は UNKNOWN を通すので、
  // "resolution" IS NOT NULL は省けない。
  assert.doesNotMatch(
    normalized,
    /"resolved_at" IS NOT NULL AND "resolution" IN/,
    "a nullable IN expression makes a PostgreSQL CHECK evaluate to UNKNOWN and pass",
  );
});

test("comment migrations keep Prisma defaults and cascade indexes aligned", () => {
  // schema.prisma と migration の SQL がずれていると、次に migrate dev で作る migration に
  // ずれを埋める余計な SQL が混ざる。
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
  // DB の updated_at には、表を作った migration（20260726000000_add_clip_comments）で
  // DEFAULT CURRENT_TIMESTAMP が付いている。
  assert.match(
    commentModel,
    /updatedAt\s+DateTime\s+@default\(now\(\)\)\s+@updatedAt/,
  );
  // クリップを物理削除すると、CASCADE でコメントを clip_id で探して消す。既存の
  // (clip_id, id) は論理削除されていない行だけの部分インデックスなので、すべての行を
  // 持つインデックスを足す。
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
  // 一意制約 (comment_id, reporter_id) のインデックスは comment_id での検索にも
  // 使えるので、comment_id だけのインデックスは消す。reporter_id のインデックスは、
  // 通報した人のユーザー行を物理削除したときに CASCADE で通報を探すため。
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
  // 期限の列を足した migration（20260705000000_add_linked_extension_expires_at）は
  // DEFAULT を付ける前の形で適用済みで、書き換えると checksum が合わなくなる。
  // そのため DEFAULT はこの migration で付ける。
  // schema.prisma と migration の書き方は違う（'90 days'::interval と interval '90 days'）が、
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
  // サーバーは本文を JavaScript の trim() で整えて保存する。HTTP を通らない書き込みも
  // 同じ基準で拒否できるよう、CHECK 制約の btrim にも trim() が除く文字を渡す。
  // 文字を指定しない btrim は半角スペースしか除かず、全角スペースだけの本文を通してしまう。
  const migration = readFileSync(
    "prisma/migrations/20260809000000_harden_clip_comments/migration.sql",
    "utf8",
  );

  // 並べた文字のうち、4 つだけを代表として見る。
  assert.match(migration, /U&'\\0009.*\\00A0.*\\3000.*\\FEFF'/s);
  assert.doesNotMatch(migration, /char_length\(btrim\("body"\)\)/);
});

test("comment mutations use the common lock order and creation requires an active owner", () => {
  // 投稿・削除・通報・通報の解決が、ユーザー → クリップ → コメント の順でロックを取ること。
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
  // ロックの前に読んだ所有者が、そのあとで別の人に変わっていたら、新しい所有者の
  // ロックは取れていないので、投稿せずに 404 を返す。
  assert.match(
    create,
    /if \(String\(clip\.userId\) !== String\(clipOwner\.userId\)\) \{\s*throw new NotFoundError\("Clip not found"\)/,
  );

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

  // この関数はファイルの最後にあり、終わりの目印にできる次の関数が無いので slice で切り出す。
  // 見つからないときは slice(-1) が最後の 1 文字を返し、下の assert が落ちる。
  const resolve = service.slice(
    service.indexOf("export async function resolveClipCommentReportsAsOwner"),
  );
  assertAppearsInOrder(resolve, [
    "lockActiveUser",
    "lockClipCommentForModeration",
    "resolveClipCommentReports",
  ]);

  // JOIN した 1 つの SQL で FOR UPDATE をかけると、clips と clip_comments のどちらを
  // 先にロックするかが決まらないので、SQL を 2 つに分けて順番を固定している。
  const moderationLock = repository.slice(
    repository.indexOf("export async function lockClipCommentForModeration"),
    repository.indexOf("export function softDeleteClipComment"),
  );
  assertAppearsInOrder(moderationLock, ["FROM clips", "FROM clip_comments"]);
});
