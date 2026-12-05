// 再生ハンドオフの成否を出す部品（ExtensionPlaybackHandoffStatus）のテスト。
// ソースの字面を見るだけで、実際にメッセージを受け取って表示されるかまでは見ない。
// requestId の照合は handoff-request.test.mjs で動かして確かめている。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the root layout mounts a same-origin extension handoff status", () => {
  const layout = readFileSync("src/app/layout.tsx", "utf8");
  const status = readFileSync(
    "src/components/ExtensionPlaybackHandoffStatus.tsx",
    "utf8",
  );

  // 再生はどのページからでも始められるので、ルートのレイアウトに置く。
  assert.match(layout, /<ExtensionPlaybackHandoffStatus \/>/);
  // iframe や別のウィンドウから届いたメッセージで、偽の成否を出させないための確認。
  assert.match(status, /event\.source !== window/);
  assert.match(status, /event\.origin !== window\.location\.origin/);
  assert.match(status, /EXTENSION_PLAYBACK_HANDOFF_RESULT/);
  assert.match(status, /aria-live="polite"/);
  assert.match(status, /role=\{status\.ok \? "status" : "alert"\}/);
});
