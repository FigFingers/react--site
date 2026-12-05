// biome-ignore-all lint/security/noSecrets: Japanese assertion messages are false positives.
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
  const id = createHandoffRequestId();

  assert.equal(consumeHandoffResult(id), true);
});

test("a result from another tab or request is dropped", () => {
  resetHandoffRequestsForTest();
  // 履歴が空だから落ちたのではないことを確かめるため、1 つ発行しておく。
  createHandoffRequestId();

  assert.equal(consumeHandoffResult("someone-elses-request"), false);
});

test("a result without a requestId is still shown", () => {
  resetHandoffRequestsForTest();

  // requestId の無い結果を返す古い拡張や経路が残っているので、落とすと、そうした
  // 拡張では成否の表示が出なくなる。
  assert.equal(consumeHandoffResult(undefined), true);
  assert.equal(consumeHandoffResult(null), true);
});

test("a malformed requestId is dropped", () => {
  resetHandoffRequestsForTest();

  // 空文字は「requestId が無い」とは区別して落とす。129 文字は契約の 1〜128 文字を
  // 超える。
  assert.equal(consumeHandoffResult(42), false);
  assert.equal(consumeHandoffResult(""), false);
  assert.equal(consumeHandoffResult("x".repeat(129)), false);
});

test("only the most recent ids are retained", () => {
  resetHandoffRequestsForTest();
  // 覚えておく id は直近の 8 個まで（MAX_TRACKED）。10 個発行するので、first は
  // 押し出される。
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

  // 古い id を捨てる処理が、新しい id まで捨てていないことを確かめる。
  assert.equal(consumeHandoffResult(older), true);
  assert.equal(consumeHandoffResult(newer), true, "後続の結果は残る");
});

test("a result is consumed, so a replayed one is dropped", () => {
  resetHandoffRequestsForTest();
  const id = createHandoffRequestId();

  // 契約 §6 の結果は 1 リクエストにつき 1 回だけ。
  assert.equal(consumeHandoffResult(id), true);
  assert.equal(consumeHandoffResult(id), false);
});

test("issued ids stay inside the contract's 1-128 character range", () => {
  resetHandoffRequestsForTest();
  const id = createHandoffRequestId();

  assert.ok(id.length >= 1 && id.length <= 128);
});

// ここから下の 2 本は、ソースの字面を見るだけのテスト。
test("both playback entry points send a requestId", () => {
  // 再生を拡張に渡す 2 つの経路のどちらかが requestId を送り忘れると、
  // その経路の結果は連打や別タブの結果と区別できなくなる。
  const playback = readFileSync("src/lib/clips/playback.ts", "utf8");
  const playlist = readFileSync(
    "src/app/(site_data)/(protected)/playlists/[playlistId]/PlaylistView.tsx",
    "utf8",
  );
  const status = readFileSync(
    "src/components/ExtensionPlaybackHandoffStatus.tsx",
    "utf8",
  );

  assert.match(playback, /requestId: createHandoffRequestId\(\)/);
  assert.match(playlist, /requestId: createHandoffRequestId\(\)/);
  assert.match(status, /consumeHandoffResult\(data\.requestId\)/);
});

test("PLAY_PLAYLIST_START names its target origin explicitly", () => {
  // window.location.origin が PlaylistView.tsx のどこかにあれば通る。postMessage の
  // 第 2 引数に書いてあるかまでは見ていない。
  const playlist = readFileSync(
    "src/app/(site_data)/(protected)/playlists/[playlistId]/PlaylistView.tsx",
    "utf8",
  );

  assert.match(playlist, /window\.location\.origin/);
});
