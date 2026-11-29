// 再生ハンドオフの成否を画面に出す部品（ExtensionPlaybackHandoffStatus）のテスト。
//
// サイトがクリップの再生を拡張に渡すと、拡張はページの中から
// window.postMessage で EXTENSION_PLAYBACK_HANDOFF_RESULT を返してくる。
// この部品はそれを受け取り、画面の右下に「渡しました」か失敗の理由を数秒間出す。
//
// ここでは部品を動かさず、ソースの字面だけを見る。書いてあることは確かめるが、
// 実際にメッセージを受け取って表示されるかまでは見ない。
// どの結果を表示してよいかの判定（requestId の照合）は、
// handoff-request.test.mjs で動かして確かめている。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the root layout mounts a same-origin extension handoff status", () => {
  const layout = readFileSync("src/app/layout.tsx", "utf8");
  const status = readFileSync(
    "src/components/ExtensionPlaybackHandoffStatus.tsx",
    "utf8",
  );

  // ルートのレイアウトに置いてあること。再生はクリップの一覧、プレイリスト、
  // 最近観たクリップなど、どのページからでも始められるので、特定のページに
  // 置くと、そのページ以外で再生したときの結果が出ない。
  assert.match(layout, /<ExtensionPlaybackHandoffStatus \/>/);
  // 受け取るのは、このページ自身から届いたメッセージだけ。拡張はページの中から
  // window.postMessage で送るので、送り主（source）はこの window になり、
  // オリジンはサイト自身のものになる。iframe や別のウィンドウから届いた
  // メッセージで、偽の成否を出させないための確認。
  assert.match(status, /event\.source !== window/);
  assert.match(status, /event\.origin !== window\.location\.origin/);
  // 拡張との契約で決めた、結果のメッセージの種類。
  assert.match(status, /EXTENSION_PLAYBACK_HANDOFF_RESULT/);
  // スクリーンリーダーへの伝え方。表示が変わったら読み上げる（aria-live）。
  // 成功は控えめに伝え（status）、失敗は割り込んででも伝える（alert）。
  assert.match(status, /aria-live="polite"/);
  assert.match(status, /role=\{status\.ok \? "status" : "alert"\}/);
});
