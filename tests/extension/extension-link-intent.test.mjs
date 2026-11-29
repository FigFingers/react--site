// 拡張機能との連携と連携解除が、ユーザーの操作をきっかけにだけ起きることのテスト。
//
// 連携の解除はサーバーに残る状態なので、ページを開いたときなどに自動で連携し直す
// 仕組みがあると、解除しても次の読み込みで黙って元に戻ってしまう。
// そこで連携は、アカウント画面のボタン（ExtensionLinkButton）から
// linkExtensionToCurrentUserFromUserAction を呼んだときだけ行う。
//
// テストは 3 本。
//   1. ルートのレイアウトに自動で連携する部品が無く、アカウント画面にボタンがあること
//      （ソースの字面で見る）
//   2. 一度解除したあとでも、ボタンの操作で同じ拡張をもう一度連携できること
//   3. 別のブラウザの拡張を解除したときに、このブラウザの拡張へは解除を伝えないこと
//
// 2 と 3 は、ブラウザ・拡張・サーバーの代わりに window と fetch のスタブを立て、
// サイトの関数（src/lib/extension/client.ts）を実際に呼ぶ。
//   - window.postMessage で拡張へ送ったメッセージは記録しておき、後で種類や中身を見る。
//     拡張の代わりに返事をするのも、このスタブの役目。
//   - fetch はサーバーの代わりに決まった応答を返し、呼ばれた URL と中身を記録する。
// 本物の拡張やサーバーにはつながないので、拡張がメッセージを受け取ったあとに
// どう動くかまでは確かめていない。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// リポの他テストと同じ interop 耐性のある形にする。静的な default import は
// client.ts が default を持たないため、tsx が CJS へ落としている現在だけ通る。
// package.json に type: module が付くか tsx が真の ESM を吐いた時点で、
// このファイルだけでなく npm test 全体がリンク時 SyntaxError で落ちる。
const extensionClientModule = await import("../../src/lib/extension/client.ts");
const {
  linkExtensionToCurrentUserFromUserAction,
  unlinkExtensionFromCurrentUser,
} = extensionClientModule.default ?? extensionClientModule;

// 拡張は、インストールされたブラウザごとに instance ID（UUID）を持つ。
// CURRENT はこのブラウザの拡張、OTHER は同じユーザーが別のブラウザに入れた拡張。
// ORIGIN はサイト自身のオリジンの代わり。
const CURRENT_INSTANCE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_INSTANCE_ID = "22222222-2222-4222-8222-222222222222";
const ORIGIN = "https://example.test";

function jsonResponse(body, ok = true) {
  // fetch の応答（Response）の代わり。client.ts が使う ok と json() だけを持つ。
  return {
    ok,
    async json() {
      return body;
    },
  };
}

function installExtensionWindow(instanceId = CURRENT_INSTANCE_ID) {
  const listeners = new Set();
  const messages = [];
  const browserWindow = {
    location: { origin: ORIGIN },
    setTimeout,
    clearTimeout,
    addEventListener(type, handler) {
      if (type === "message") listeners.add(handler);
    },
    removeEventListener(type, handler) {
      if (type === "message") listeners.delete(handler);
    },
    postMessage(message, targetOrigin) {
      messages.push({ message, targetOrigin });
      if (message.type !== "GET_EXTENSION_INSTANCE_ID") return;

      queueMicrotask(() => {
        for (const handler of listeners) {
          handler({
            source: browserWindow,
            origin: ORIGIN,
            data: {
              type: "EXTENSION_INSTANCE_ID_RESPONSE",
              requestId: message.requestId,
              ok: true,
              extensionInstanceId: instanceId,
            },
          });
        }
      });
    },
  };

  globalThis.window = browserWindow;
  return messages;
}

test("a root reload does not recreate a revoked extension link", () => {
  // ExtensionLinker は、ページを開いたときに拡張がログインしていなければ自動で
  // 連携する部品だった（#92 で削除。#92 の時点では、どこにも置かれていなかった）。
  // ルートのレイアウトに置かれると、どのページを開いても自動で連携が走り、
  // 解除が次の読み込みで元に戻る。同じ部品が戻ってこないように見張る。
  // ソースの字面を見るだけなので、別の名前で同じことをする部品は捕まえられない。
  const layout = readFileSync("src/app/layout.tsx", "utf8");
  const accountPage = readFileSync(
    "src/app/(site_data)/(protected)/account/page.tsx",
    "utf8",
  );

  // レイアウトに自動連携の部品が無いこと。
  // 連携の入口として、アカウント画面にボタンがあること。
  assert.doesNotMatch(layout, /ExtensionLinker/);
  assert.match(accountPage, /<ExtensionLinkButton \/>/);
});

// 自動の連携をやめても、ユーザーが自分で連携し直す道は残っていること。
// 解除したあとに、アカウント画面のボタンと同じ関数で同じ拡張を連携し直す。
test("an explicit account action can link the same instance again after unlink", async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const messages = installExtensionWindow();
  const requests = [];

  // サーバーの代わり。呼ばれた URL と中身を requests に順に記録し、
  // URL ごとに決まった応答を返す。想定していない URL が呼ばれたら例外にして落とす。
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, options });
    if (url === "/api/extension/unlink") {
      return jsonResponse({ extensionInstanceId: CURRENT_INSTANCE_ID });
    }
    if (url === "/api/extension/link-token") {
      return jsonResponse({
        linkToken: "one-time-link-token",
        expiresAt: "2026-08-29T01:00:00.000Z",
      });
    }
    if (url === "/api/extension/link") {
      return jsonResponse({
        ok: true,
        extensionAuthToken: "new-extension-auth-token",
        expiresAt: "2026-11-27T00:00:00.000Z",
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    // 41 は解除する連携の id（linked_extensions の行）。CURRENT_INSTANCE_ID は、
    // その連携がこのブラウザの拡張のものだと画面が思っている instance ID。
    // 解除したら、続けてボタンの操作と同じ関数で連携し直す。
    await unlinkExtensionFromCurrentUser(41, CURRENT_INSTANCE_ID);
    const result = await linkExtensionToCurrentUserFromUserAction();

    assert.deepEqual(
      requests.map(({ url }) => url),
      [
        "/api/extension/unlink",
        "/api/extension/link-token",
        "/api/extension/link",
      ],
    );
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      linkedExtensionId: 41,
    });
    assert.deepEqual(JSON.parse(requests[2].options.body), {
      extensionInstanceId: CURRENT_INSTANCE_ID,
      linkToken: "one-time-link-token",
    });
    assert.deepEqual(
      messages.map(({ message }) => message.type),
      [
        "EXTENSION_UNLINKED",
        "GET_EXTENSION_INSTANCE_ID",
        "EXT_LINK_WITH_AUTH_TOKEN",
      ],
    );
    assert.equal(messages[0].message.extensionInstanceId, CURRENT_INSTANCE_ID);
    assert.equal(messages[2].message.extensionInstanceId, CURRENT_INSTANCE_ID);
    assert.equal(
      messages[2].message.extensionAuthToken,
      "new-extension-auth-token",
    );
    assert.ok(messages.every(({ targetOrigin }) => targetOrigin === ORIGIN));
    assert.equal(result.extensionInstanceId, CURRENT_INSTANCE_ID);
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});

// 解除の知らせ（EXTENSION_UNLINKED）を受け取った拡張は、instance ID が自分のもの
// のときだけ、手元のトークンを消す。そこで知らせに入れる instance ID は、
// 画面が思っているものではなく、サーバーが「実際に解除した」と返したものを使う。
// ここでは、画面はこのブラウザの拡張（CURRENT）だと思っているが、サーバーが
// 解除したのは別のブラウザの拡張（OTHER）だった、という食い違いを作る。
test("unlink targets the server-confirmed instance when another browser performs it", async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const messages = installExtensionWindow(CURRENT_INSTANCE_ID);

  globalThis.fetch = async () =>
    jsonResponse({ extensionInstanceId: OTHER_INSTANCE_ID });

  try {
    const result = await unlinkExtensionFromCurrentUser(
      42,
      CURRENT_INSTANCE_ID,
    );

    // 戻り値も、拡張への知らせも、サーバーの返した OTHER になっていること。
    // 知らせは 1 通だけ。CURRENT が入っていると、このブラウザの拡張が
    // 関係ないのにトークンを消し、こちらの連携まで切れてしまう。
    assert.equal(result.extensionInstanceId, OTHER_INSTANCE_ID);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].message.type, "EXTENSION_UNLINKED");
    assert.equal(messages[0].message.extensionInstanceId, OTHER_INSTANCE_ID);
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
