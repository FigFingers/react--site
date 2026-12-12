// biome-ignore-all lint/security/noSecrets: Function names used as regression fixtures are false positives.

// コメントの通報が、コメントやクリップが消えたり所有者が退会したりしたあとに、
// 未解決のまま残らないことと、ロックの順序のテスト。
// 通報はクリップの所有者に届き、このアプリに管理者はいない。閉じ忘れると、
// もう誰も見ない通報が未解決のまま残る。
// ロックはどの経路も ユーザー（id の小さい順）→ クリップ → コメント の順に取る。
// 経路によって順序が違うとデッドロックする。どれもソースの字面を見るだけで、
// 実際にその順で動くかや、デッドロックが起きないかまでは確かめていない。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { assertAppearsInOrder, sourceSection } from "../helpers/source.mjs";

const commentsRepository = readFileSync(
  "src/server/repositories/comments.ts",
  "utf8",
);
const clipsRepository = readFileSync(
  "src/server/repositories/clips.ts",
  "utf8",
);
const usersRepository = readFileSync(
  "src/server/repositories/users.ts",
  "utf8",
);
const commentsService = readFileSync("src/server/services/comments.ts", "utf8");
const clipsService = readFileSync("src/server/services/clips.ts", "utf8");
const usersService = readFileSync("src/server/services/users.ts", "utf8");

test("report creation locks reporter and owner before the clip and rejects a deleted owner", () => {
  const report = sourceSection(
    commentsService,
    "export async function reportClipComment",
    "export async function listClipCommentReports",
  );

  // ロックする所有者の id を先に知るため、所有者はトランザクションの外で読んでおく。
  // そのあとで所有者が別の人に変わっていたら、新しい所有者のロックは取れていないので、
  // 通報せずに 404 を返す（comment.clipOwnerId の確認）。
  assertAppearsInOrder(report, [
    "findActiveOwnerById",
    "prisma.$transaction",
    "lockActorAndClipOwner",
    "isActive(locked.actor)",
    "isActive(locked.owner)",
    "lockClipCommentForModeration",
    "comment.clipOwnerId",
    "createClipCommentReport",
  ]);
  assert.match(
    report,
    /lockActorAndClipOwner\(userId, clipOwner\.userId, tx\)/,
  );
  // 退会した所有者には通報が届いても誰も見ないので、クリップが無いものとして
  // 404 を返す。
  assert.match(report, /throw new NotFoundError\("Clip not found"\)/);
});

test("user locks are deduplicated and acquired in bigint ID order", () => {
  const userLocks = sourceSection(
    usersRepository,
    "export async function lockUsersByIdOrder",
    "export async function shareLockUsersByIdOrder",
  );
  assertAppearsInOrder(userLocks, [
    "new Set",
    "FROM users",
    "ORDER BY id ASC",
    "FOR UPDATE",
  ]);

  // 共有ロックも同じ重複排除と ID 順を保つ。退会 UPDATE とは競合したまま、
  // 「退会の有無を見るだけ」の処理同士が互いを待たないための版。
  const shareLocks = sourceSection(
    usersRepository,
    "export async function shareLockUsersByIdOrder",
    "export async function lockOwnedClipsByIdOrder",
  );
  assertAppearsInOrder(shareLocks, [
    "new Set",
    "FROM users",
    "ORDER BY id ASC",
    "FOR SHARE",
  ]);
  assert.match(userLocks, /ANY\(\$\{uniqueUserIds\}::bigint\[\]\)/);
  // 退会済みのユーザーもロックする。外すと「退会済み」と「存在しない」の区別が
  // つかず、論理削除したユーザーをあとで物理削除するときにもロックできない。
  assert.doesNotMatch(userLocks, /deleted_at\s+IS\s+NULL/i);

  const clipLocks = sourceSection(
    usersRepository,
    "export async function lockOwnedClipsByIdOrder",
    "export async function list",
  );
  assertAppearsInOrder(clipLocks, [
    "FROM clips",
    "ORDER BY id ASC",
    "FOR UPDATE",
  ]);
  // ロックしたクリップが、そのまま通報を閉じる対象になる。論理削除済みのクリップに
  // 残った未解決の通報も閉じるため、論理削除済みも含める。
  assert.doesNotMatch(clipLocks, /deleted_at\s+IS\s+NULL/i);
});

test("clip soft deletion resolves reports while holding the clip lock", () => {
  const deletion = sourceSection(
    clipsService,
    "export async function deleteClip",
    "export function incrementClipViews",
  );

  // 物理削除ではコメントも通報も ON DELETE CASCADE で消えるので、閉じるものが残らない。
  // 所有者とクリップのロックを持ったまま通報を閉じて消すので、その間の投稿や通報は
  // ロックを待ち、待ち終わったときにはクリップが消えているので 404 になる。
  assertAppearsInOrder(deletion, [
    "findActiveOwnerById",
    "prisma.$transaction",
    "lockActorAndClipOwner",
    "repo.lockActiveById",
    "if (hard)",
    "resolveClipCommentReportsForClips",
    '"clip_deleted"',
    "repo.softDelete",
  ]);
  assert.match(deletion, /repo\.hardDelete\(id, tx\)/);
  assert.match(deletion, /repo\.softDelete\(id, tx\)/);
});

test("user deletion locks every owned clip and resolves reports before soft deletion", () => {
  const deletion = sourceSection(
    usersService,
    "export async function deleteUser",
    "export function listUserVods",
  );

  // 論理削除した所有者のクリップは一覧などで見え続けるが、通報を受け取る人は
  // もういないので、通報だけを閉じる。
  assertAppearsInOrder(deletion, [
    "prisma.$transaction",
    "repo.lockUsersByIdOrder",
    "repo.lockOwnedClipsByIdOrder",
    "if (hard)",
    "resolveClipCommentReportsForClips",
    '"owner_deleted"',
    "repo.softDelete",
  ]);
  assert.match(deletion, /repo\.hardDelete\(id, tx\)/);
  assert.match(deletion, /repo\.softDelete\(id, tx\)/);
});

test("lifecycle resolution updates all unresolved reports for the locked clips", () => {
  const resolver = sourceSection(
    commentsRepository,
    "export async function resolveClipCommentReportsForClips",
    "export async function lockClipCommentForModeration",
  );

  // この 4 つは migration の CHECK 制約が認める値と同じ。
  assert.match(
    commentsRepository,
    /"dismissed"[\s\S]*"comment_deleted"[\s\S]*"clip_deleted"[\s\S]*"owner_deleted"/,
  );
  assert.match(resolver, /resolvedAt:\s*null/);
  assert.match(resolver, /comment:\s*\{\s*clipId:\s*\{\s*in:\s*uniqueClipIds/);
  // 解決した時刻・人・種類をそろえて書く。CHECK 制約は、解決済みの行に
  // resolved_at と resolution の両方を求める。
  assert.match(resolver, /resolvedAt:\s*new Date\(\)/);
  assert.match(resolver, /resolvedById:\s*BigInt\(resolverId\)/);
  assert.match(resolver, /resolution,/);

  // 削除の関数が prisma を直接使うと、呼び出し側のトランザクションの外で書き込まれる。
  // 字面を探すだけなので、どの関数の行かまでは見ていない。clips.ts は update にも
  // return db.clip.update があるので、softDelete が prisma に戻っても 1 つ目は通る。
  assert.match(clipsRepository, /return db\.clip\.update/);
  assert.match(clipsRepository, /return db\.clip\.delete/);
  assert.match(usersRepository, /return db\.user\.update/);
  assert.match(usersRepository, /return db\.user\.delete/);
});
