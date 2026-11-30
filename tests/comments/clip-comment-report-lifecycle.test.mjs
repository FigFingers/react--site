// biome-ignore-all lint/security/noSecrets: Function names used as regression fixtures are false positives.

// コメントの通報（clip_comment_reports）が、コメントやクリップが消えたり
// 所有者が退会したりしたあとに、未解決のまま残らないことのテスト。
//
// 通報は、コメントが付いているクリップの所有者に届く。このアプリに管理者はいない。
// 未解決の通報（resolvedAt が null）は、次のどれかで解決済みにする。
//   - dismissed：所有者が「問題なし」として閉じた
//   - comment_deleted：コメントが消された
//   - clip_deleted：クリップが論理削除された
//   - owner_deleted：クリップの所有者が退会した（ユーザーの論理削除）
// クリップを論理削除したときや所有者が退会したときに閉じ忘れると、もう誰も見ない
// 通報が未解決のまま残る。
//
// あわせて、ロックを取る順序も見る。投稿・通報・クリップの削除・退会は、
// 同じユーザーやクリップの行のロックを取り合う。経路によって順序が違うと、互いに
// 相手がロックしている行を待ってデッドロックする。共通の順序は
//   ユーザー（id の小さい順）→ クリップ → コメント
// で、ここではソースがその順で書かれているかを見る。
//
// どのテストもソースの字面を見るだけで、DB には触れない。
// assertAppearsInOrder は「この順に書いてあるか」しか見ないので、実際にその順で
// 動くかや、デッドロックが起きないかまでは確かめていない
// （tests/helpers/source.mjs の説明も参照）。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { assertAppearsInOrder, sourceSection } from "../helpers/source.mjs";

// 字面を見るソース。repositories には SQL と Prisma の呼び出しが、
// services にはトランザクションの中の手順が書いてある。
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

  // 通報（reportClipComment）の手順。
  // 1. トランザクションの外で、クリップの所有者を読んでおく（findActiveOwnerById）。
  //    ロックする所有者の id をロックの前に知っておくため。
  // 2. トランザクションを始め、通報する人と所有者をロックする（lockActorAndClipOwner）。
  // 3. 通報する人と所有者が、どちらも退会していないことを確かめる（isActive）。
  // 4. クリップ、コメントの順にロックする（lockClipCommentForModeration）。
  // 5. ロックしたクリップの所有者が、1 で読んだ人と同じかを確かめる（comment.clipOwnerId）。
  //    2 でロックしたのは 1 で読んだ人なので、1 のあとで所有者が別の人に変わっていたら、
  //    新しい所有者のロックは取れていない。そのときは通報せずに 404 を返す。
  // 6. 通報を作る。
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
  // 2 でロックするのは、1 で読んだ所有者（clipOwner.userId）そのもの。
  assert.match(
    report,
    /lockActorAndClipOwner\(userId, clipOwner\.userId, tx\)/,
  );
  // 所有者が退会していたら、クリップが無いものとして 404 を返す。
  // 退会した人には通報が届いても誰も見ないので、受け付けない。
  assert.match(report, /throw new NotFoundError\("Clip not found"\)/);
});

test("user locks are deduplicated and acquired in bigint ID order", () => {
  // ユーザーの行をまとめてロックする関数（lockUsersByIdOrder）。
  // 同じ id が 2 回渡されても 1 つにまとめ（new Set）、id の小さい順に
  // （ORDER BY id ASC）、排他ロック（FOR UPDATE）を取る。
  // どの経路も id の小さい順にロックすれば、2 つのトランザクションが同じ 2 人の行を
  // 逆の順にロックすることが無くなり、デッドロックしない。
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
  // id の配列は bigint[] として渡す。users.id は BIGINT なので、型をそろえる。
  assert.match(userLocks, /ANY\(\$\{uniqueUserIds\}::bigint\[\]\)/);
  // 退会済み（deleted_at が入っている）ユーザーも、ロックの対象から外さない。
  // 呼び出し側は、ロックした行の deletedAt を見て（isActive）経路ごとのエラーを返す。
  // 外すと「退会済み」と「存在しない」の区別がつかない。また、論理削除した
  // ユーザーをあとで物理削除するときも、その行をロックできる必要がある。
  assert.doesNotMatch(userLocks, /deleted_at\s+IS\s+NULL/i);

  // 退会のときに、その人のクリップをまとめてロックする関数（lockOwnedClipsByIdOrder）。
  // これも id の小さい順に排他ロックを取る。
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
  // 論理削除済みのクリップも含める。ここでロックしたクリップの id が、
  // そのまま通報をまとめて閉じる対象になる（resolveClipCommentReportsForClips）。
  // 消してあるクリップに未解決の通報が残っていれば、それも閉じる。
  assert.doesNotMatch(clipLocks, /deleted_at\s+IS\s+NULL/i);
});

test("clip soft deletion resolves reports while holding the clip lock", () => {
  const deletion = sourceSection(
    clipsService,
    "export async function deleteClip",
    "export function incrementClipViews",
  );

  // クリップの削除（deleteClip）の手順。
  // 1. トランザクションの外で所有者を読み、中で操作者と所有者をロックする。
  // 2. クリップをロックする（repo.lockActiveById）。
  // 3. 物理削除（hard）なら、そのまま消す。コメントも通報も、外部キーの
  //    ON DELETE CASCADE で一緒に消えるので、閉じるものが残らない。
  // 4. 論理削除なら、そのクリップの未解決の通報を "clip_deleted" で閉じてから、
  //    クリップを論理削除する。
  // 所有者とクリップのロックを持ったまま通報を閉じてクリップを消すので、その間に
  // 新しいコメントや通報は割り込めない。投稿や通報は同じ所有者かクリップの行の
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
  // 物理削除も論理削除も、トランザクション（tx）の中で書き込むこと。
  // tx を渡さないと、ロックや通報の解決とは別に、トランザクションの外で書き込まれる。
  assert.match(deletion, /repo\.hardDelete\(id, tx\)/);
  assert.match(deletion, /repo\.softDelete\(id, tx\)/);
});

test("user deletion locks every owned clip and resolves reports before soft deletion", () => {
  const deletion = sourceSection(
    usersService,
    "export async function deleteUser",
    "export function listUserVods",
  );

  // 退会（deleteUser）の手順。
  // 1. 退会するユーザーをロックする。
  // 2. その人のクリップを、論理削除済みのものも含めてすべてロックする。
  // 3. 物理削除なら、そのまま消す。クリップもコメントも通報も CASCADE で消える。
  // 4. 論理削除なら、そのクリップすべてに付いた未解決の通報を "owner_deleted" で
  //    閉じてから、ユーザーを論理削除する。
  // 論理削除した所有者のクリップは消えずに残り、一覧などでは見え続ける。
  // ただ、通報を受け取る人がもういないので、通報だけを閉じる。
  // ユーザー → クリップの順は、ほかの経路と同じ共通の順序。
  assertAppearsInOrder(deletion, [
    "prisma.$transaction",
    "repo.lockUsersByIdOrder",
    "repo.lockOwnedClipsByIdOrder",
    "if (hard)",
    "resolveClipCommentReportsForClips",
    '"owner_deleted"',
    "repo.softDelete",
  ]);
  // クリップの削除と同じく、どちらもトランザクションの中で書き込むこと。
  assert.match(deletion, /repo\.hardDelete\(id, tx\)/);
  assert.match(deletion, /repo\.softDelete\(id, tx\)/);
});

test("lifecycle resolution updates all unresolved reports for the locked clips", () => {
  // 通報をクリップ単位でまとめて閉じる関数（resolveClipCommentReportsForClips）。
  // クリップの削除と退会の両方から呼ばれる。
  const resolver = sourceSection(
    commentsRepository,
    "export async function resolveClipCommentReportsForClips",
    "export async function lockClipCommentForModeration",
  );

  // 解決の種類 4 つが repositories/comments.ts にそろっていること。この 4 つは
  // ClipCommentReportResolution 型の値で、migration の CHECK 制約が認める値と同じ。
  assert.match(
    commentsRepository,
    /"dismissed"[\s\S]*"comment_deleted"[\s\S]*"clip_deleted"[\s\S]*"owner_deleted"/,
  );
  // 閉じる対象は、まだ解決していない通報（resolvedAt が null）のうち、
  // 渡されたクリップに付いたコメントへのものすべて。
  assert.match(resolver, /resolvedAt:\s*null/);
  assert.match(resolver, /comment:\s*\{\s*clipId:\s*\{\s*in:\s*uniqueClipIds/);
  // 解決した時刻、解決した人、解決の種類の 3 つをそろえて書く。
  // CHECK 制約は、解決済みの行に resolved_at と resolution の両方を求める
  // （clip-comments.backend-hardening.test.mjs で見ている）。
  assert.match(resolver, /resolvedAt:\s*new Date\(\)/);
  assert.match(resolver, /resolvedById:\s*BigInt\(resolverId\)/);
  assert.match(resolver, /resolution,/);

  // クリップとユーザーを論理削除・物理削除する関数が、引数で受け取った db
  // （トランザクション）を使って書き込むこと。prisma を直接使うと、呼び出し側が
  // トランザクションの中で呼んでも、その外で書き込まれてしまう。
  // 字面を探すだけなので、どの関数の行かまでは見ていない。たとえば clips.ts には
  // update 関数にも return db.clip.update があり、softDelete が prisma を直接使う形に
  // 戻っていても、下の 1 つ目の assert は通る。
  assert.match(clipsRepository, /return db\.clip\.update/);
  assert.match(clipsRepository, /return db\.clip\.delete/);
  assert.match(usersRepository, /return db\.user\.update/);
  assert.match(usersRepository, /return db\.user\.delete/);
});
