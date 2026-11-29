// biome-ignore-all lint/security/noSecrets: Japanese assertion messages are false positives.

// 再生ハンドオフの結果を「自分が押した再生の結果」とだけ対応づける仕組みのテスト。
//
// 流れは次のとおり。
//   1. サイトがクリップやプレイリストの再生を拡張に渡すとき、
//      createHandoffRequestId() で requestId を発行して一緒に送る。
//   2. 拡張は渡された内容を確かめ、EXTENSION_PLAYBACK_HANDOFF_RESULT として
//      成否を返す。そのとき requestId をそのまま返す（echo）。
//   3. 画面右下の表示（ExtensionPlaybackHandoffStatus）は、届いた結果を
//      consumeHandoffResult(requestId) に通し、true のときだけ表示する。
//
// この仕組みが無いと、連打したときや別のタブで再生したときの結果を、
// 「いま押したクリップの結果」として出してしまう。
//
// 発行済みの id は handoffRequest.ts のモジュール内の配列に溜まる。テスト同士で
// 状態が混ざらないよう、各テストの最初に resetHandoffRequestsForTest() で空にする。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const {
  consumeHandoffResult,
  createHandoffRequestId,
  resetHandoffRequestsForTest,
} = await import("../../src/lib/extension/handoffRequest.ts");

test("a result carrying an id we issued is accepted", () => {
  resetHandoffRequestsForTest();
  // いちばん基本の形。発行した id がそのまま返ってきたら表示する。
  const id = createHandoffRequestId();

  assert.equal(consumeHandoffResult(id), true);
});

test("a result from another tab or request is dropped", () => {
  resetHandoffRequestsForTest();
  // 自分でも 1 つ発行しておく。発行履歴が空だから落ちたのではなく、
  // 「履歴にあるものと違う id だから落ちた」ことを確かめるため。
  createHandoffRequestId();

  // 発行した覚えのない id。別のタブや別の再生の結果として扱い、表示しない。
  assert.equal(consumeHandoffResult("someone-elses-request"), false);
});

test("a result without a requestId is still shown", () => {
  resetHandoffRequestsForTest();

  // requestId の無い結果は表示する。サイトが requestId を送っていなかった頃の
  // 拡張や、契約上 requestId を省略できる経路が残っている。ここで落とすと、
  // そうした拡張では成否の表示そのものが出なくなる。
  // undefined（キーが無い）と null（値が null）の両方を確かめる。
  assert.equal(consumeHandoffResult(undefined), true);
  assert.equal(consumeHandoffResult(null), true);
});

test("a malformed requestId is dropped", () => {
  resetHandoffRequestsForTest();

  // 形がおかしい requestId は、発行履歴を見るまでもなく落とす。
  // - 42：文字列でない
  // - ""：空文字。「requestId が無い」とは区別し、表示しない
  // - 129 文字：契約で決めた 1〜128 文字の範囲を超えている
  assert.equal(consumeHandoffResult(42), false);
  assert.equal(consumeHandoffResult(""), false);
  assert.equal(consumeHandoffResult("x".repeat(129)), false);
});

test("only the most recent ids are retained", () => {
  resetHandoffRequestsForTest();
  // 結果が返ってこないまま発行が続いても、覚えておく id は直近の 8 個まで
  // （handoffRequest.ts の MAX_TRACKED）。ここでは first、途中の 8 個、last の
  // 計 10 個を発行するので、残るのは後ろの 8 個で、first は押し出される。
  const first = createHandoffRequestId();
  for (let i = 0; i < 8; i += 1) createHandoffRequestId();
  const last = createHandoffRequestId();

  assert.equal(consumeHandoffResult(first), false, "古い id は落ちる");
  assert.equal(consumeHandoffResult(last), true, "直近の id は残る");
});

test("a late result from an earlier handoff cannot overwrite a newer one", () => {
  resetHandoffRequestsForTest();
  const older = createHandoffRequestId();
  const newer = createHandoffRequestId();

  // 連打して A→B の順に投げ、B→A の順に結果が返る。
  // 新しい B の結果を受け取った時点で、B と、それより古い A の id をまとめて捨てる。
  // そのため、遅れて届いた A の結果は落ちて、B の表示を上書きしない。
  assert.equal(consumeHandoffResult(newer), true);
  assert.equal(
    consumeHandoffResult(older),
    false,
    "新しい結果を出した後に届いた古い結果は落ちる",
  );
});

test("results arriving in order are both shown", () => {
  resetHandoffRequestsForTest();
  const older = createHandoffRequestId();
  const newer = createHandoffRequestId();

  // 上のテストの逆で、A→B の順に結果が返る普通の場合。A を受け取ったときに
  // 捨てるのは A とそれより古いものだけなので、B はまだ残っていて表示される。
  // 古い id を捨てる処理が行き過ぎて、新しい id まで捨てていないことを確かめる。
  assert.equal(consumeHandoffResult(older), true);
  assert.equal(consumeHandoffResult(newer), true, "後続の結果は残る");
});

test("a result is consumed, so a replayed one is dropped", () => {
  resetHandoffRequestsForTest();
  const id = createHandoffRequestId();

  // 契約 §6 の結果は 1 リクエストにつき 1 回だけ。
  // 受け取った id はその場で捨てるので、同じ id の結果がもう一度届いても表示しない。
  assert.equal(consumeHandoffResult(id), true);
  assert.equal(consumeHandoffResult(id), false);
});

test("issued ids stay inside the contract's 1-128 character range", () => {
  resetHandoffRequestsForTest();
  // サイトが発行する id も契約の 1〜128 文字に収まること。
  // 収まらないと、拡張が受け付けないか、上の「形がおかしい」判定で、サイトが
  // 自分の結果を落としてしまう。crypto.randomUUID() の id は 36 文字。
  const id = createHandoffRequestId();

  assert.ok(id.length >= 1 && id.length <= 128);
});

// ここから下の 2 本は、実行せずにソースの字面を見るテスト。書いてあることは
// 確かめるが、その行が実際に動くかどうかまでは見ない。
test("both playback entry points send a requestId", () => {
  // 再生を拡張に渡す経路は 2 つある。
  // - playback.ts：クリップ 1 つの再生（clipSelected イベントの detail に入れる）
  // - PlaylistView.tsx：プレイリストの再生開始（PLAY_PLAYLIST_START に入れる）
  // どちらかが requestId を送り忘れると、その経路の結果は「requestId 無し」として
  // 届き、連打や別タブの結果と区別できなくなる。
  const playback = readFileSync("src/lib/clips/playback.ts", "utf8");
  const playlist = readFileSync(
    "src/app/(site_data)/(protected)/playlists/[playlistId]/PlaylistView.tsx",
    "utf8",
  );
  // 結果を受け取って表示する側。
  const status = readFileSync(
    "src/components/ExtensionPlaybackHandoffStatus.tsx",
    "utf8",
  );

  assert.match(playback, /requestId: createHandoffRequestId\(\)/);
  assert.match(playlist, /requestId: createHandoffRequestId\(\)/);
  // 表示する側が、届いた結果の requestId を照合に通していること。
  assert.match(status, /consumeHandoffResult\(data\.requestId\)/);
});

test("PLAY_PLAYLIST_START names its target origin explicitly", () => {
  // プレイリストの再生開始は window.postMessage で送る。その第 2 引数に、
  // 送り先のオリジンとしてサイト自身のオリジン（window.location.origin）を
  // 省略せずに書いていること。
  // 字面を探すだけなので、window.location.origin が PlaylistView.tsx の
  // どこかに書いてあれば通る。postMessage の引数の位置までは見ていない。
  const playlist = readFileSync(
    "src/app/(site_data)/(protected)/playlists/[playlistId]/PlaylistView.tsx",
    "utf8",
  );

  assert.match(playlist, /window\.location\.origin/);
});
