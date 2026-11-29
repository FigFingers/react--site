// biome-ignore-all lint/security/noSecrets: URL fixtures are false positives.

// クリップを外部の配信サービスで再生するときの処理（src/lib/clips/playback.ts）のテスト。
//
// 前半は openClipPlayback と clearPlaybackClipId のテスト。クリップを押すと、
// openClipPlayback は次のことをこの順で行う。
//   1. 再生する URL を組み立てる。対応していないサービスならここで終わる。
//   2. 新しいタブで URL を開く。ポップアップがブロックされたらここで終わる。
//   3. 拡張機能が読む cookie（name・title・service・clipId など）を書く。
//   4. clipSelected イベントを window に投げる。拡張機能はこれで、どのクリップが
//      押されたかを知る。
// 1 か 2 で終わったときは、3 と 4 を一切しないことが大事。再生していないのに
// cookie だけ書き換わると、別のタブで再生中のクリップに違うクリップのコメントが
// 出てしまう。
//
// 後半（buildServiceUrl・buildPlaybackUrl）は、1 の URL の組み立てだけを見る。

import assert from "node:assert/strict";
import test from "node:test";

const {
  buildPlaybackUrl,
  buildServiceUrl,
  clearPlaybackClipId,
  openClipPlayback,
} = await import("../../src/lib/clips/playback.ts");

/**
 * openClipPlayback は document.cookie / window への副作用が本体なので、
 * 最小の DOM スタブを立てて副作用そのものを検証する。
 * cookie は名前ごとに最後の書き込みを保持し、max-age=0 は削除として扱う。
 */
function installDomStub({ popupBlocked = false } = {}) {
  // テストする関数が何をしたかを、あとで確かめるための記録。
  // - cookies：cookie の名前 → 値（デコード済み）
  // - opened：window.open に渡された URL。ブロックされた試みも記録する
  // - events：window.dispatchEvent に渡されたイベント（clipSelected）
  const cookies = new Map();
  const opened = [];
  const events = [];
  // 元の記述子を保存する。undefined を代入するだけだと own property が残り、
  // `"document" in globalThis` が true のままになる。
  const originalDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  // document.cookie への代入を、ブラウザの代わりに解釈する。
  // "名前=値; path=/; max-age=3600; ..." の最初の "名前=値" だけを取り出して保存し、
  // 属性は max-age=0（削除）かどうかだけを見る。path や secure は見ないので、
  // 書き込みと削除で属性が食い違っていても、このスタブでは cookie が消えてしまう。
  // 実際のブラウザでは、属性が食い違うと cookie は消えない。その食い違いまでは、
  // ここでは確かめられない。
  globalThis.document = {
    set cookie(value) {
      const [pair, ...attrs] = value.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      if (attrs.some((a) => a.toLowerCase() === "max-age=0")) {
        cookies.delete(name);
        return;
      }
      cookies.set(name, decodeURIComponent(pair.slice(eq + 1)));
    },
    get cookie() {
      return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    },
  };

  // window は、openClipPlayback が使う open と dispatchEvent の 2 つだけを用意する。
  // ブラウザはポップアップをブロックすると window.open から null を返す。そこでこの
  // スタブの open も、popupBlocked のときは null を返し、そうでなければ開いたタブの
  // 代わりに {} を返す。
  globalThis.window = {
    open: (url) => {
      opened.push(url);
      return popupBlocked ? null : {};
    },
    dispatchEvent: (event) => events.push(event),
  };

  return {
    cookies,
    opened,
    events,
    // 各テストの finally で呼び、document と window をテスト前の状態に戻す。
    restore() {
      for (const [key, descriptor] of [
        ["document", originalDocument],
        ["window", originalWindow],
      ]) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

// 再生できるクリップの基本形。サービスは NETFLIX で、url は相対パスの
// /watch/70176435 なので、開く URL は
// https://www.netflix.com/watch/70176435?t=10（t は開始位置の秒）になる。
// id は持たせていない。id を付けるかどうかと、その値は、テストごとに決める。
const supportedClip = {
  name: "clip-a",
  title: "Title A",
  username: "alice",
  service: "NETFLIX",
  url: "/watch/70176435",
  starttime: 10,
  endtime: 20,
};

test("openClipPlayback writes the clipId cookie and event detail when id is valid", () => {
  const dom = installDomStub();
  try {
    // 正しい id（正の整数）を持つクリップを再生する、いちばん普通の場合。
    // 戻り値 true は「開けた」の意味。
    assert.equal(openClipPlayback({ ...supportedClip, id: 42 }), true);
    // 拡張機能は clipId の cookie で、どのクリップのコメントを出すかを決める。
    // cookie の値は文字列なので "42"。
    assert.equal(dom.cookies.get("clipId"), "42");
    // service の cookie も書く。拡張機能はこれで再生先のサービスを確かめる。
    assert.equal(dom.cookies.get("service"), "NETFLIX");
    // clipSelected イベントはちょうど 1 回。detail の clipId は数値のまま渡す。
    assert.equal(dom.events.length, 1);
    assert.equal(dom.events[0].detail.clipId, 42);
    // 開いた URL は 1 つで、開始位置（?t=10）付き。
    assert.deepEqual(dom.opened, [
      "https://www.netflix.com/watch/70176435?t=10",
    ]);
  } finally {
    dom.restore();
  }
});

test("openClipPlayback expires a stale clipId cookie when the clip has no id", () => {
  const dom = installDomStub();
  try {
    // まず id 42 のクリップを再生して、clipId の cookie を残しておく。
    openClipPlayback({ ...supportedClip, id: 42 });
    assert.equal(dom.cookies.get("clipId"), "42");

    // id を持たないクリップのハンドオフで前回の clipId が残ってはいけない
    // 次に id の無い clip-b を再生する。cookie の有効期限は 1 時間なので、何もしないと
    // 前の 42 が残り、拡張機能は clip-b の再生中に 42 のコメントを出してしまう。
    assert.equal(openClipPlayback({ ...supportedClip, name: "clip-b" }), true);
    // clipId の cookie は消えていること。
    assert.equal(dom.cookies.has("clipId"), false);
    // 2 回目の clipSelected（at(-1) は最後の要素）の detail にも clipId が無いこと。
    assert.equal(dom.events.at(-1).detail.clipId, undefined);
  } finally {
    dom.restore();
  }
});

test("openClipPlayback rejects non-positive and unsafe ids", () => {
  const dom = installDomStub();
  try {
    // クリップの id として正しくない値。どれも clipId の cookie を書かないこと。
    // - 0、-1：正の整数でない（DB の id は 1 から始まる）
    // - 1.5：整数でない
    // - MAX_SAFE_INTEGER + 1：JavaScript の数値で整数を正確に扱える範囲を超えている。
    //   この大きさでは隣り合う id を区別できないことがあり、別のクリップを指しうる
    // 再生そのものは行われる（id が無いクリップと同じ扱い）。ここでは cookie だけを見る。
    // assert.equal の 3 つ目の引数は、落ちたときにどの id だったかを表示するためのもの。
    for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      openClipPlayback({ ...supportedClip, id });
      assert.equal(dom.cookies.has("clipId"), false, `id=${id}`);
    }
  } finally {
    dom.restore();
  }
});

test("openClipPlayback writes no cookie at all for an unsupported service", () => {
  const dom = installDomStub();
  try {
    // 再生できないのに cookie を上書きすると、再生中の別クリップのパネルに
    // 誤ったコメントが出る。判定は cookie 書き込みより前でなければならない。
    // "unknown" は対応していないサービスなので、再生する URL が作れない（冒頭の手順 1 で終わる）。
    const result = openClipPlayback({
      ...supportedClip,
      service: "unknown",
      id: 42,
    });
    // 開けなかったので false。呼び出し側はこれを見て「開けませんでした」と出す。
    assert.equal(result, false);
    // cookie は 1 つも書かない（clipId だけでなく name や service も）。
    assert.equal(dom.cookies.size, 0);
    // clipSelected も投げない。
    assert.equal(dom.events.length, 0);
    // URL が無いので、タブを開こうともしない。
    assert.equal(dom.opened.length, 0);
  } finally {
    dom.restore();
  }
});

test("openClipPlayback performs no handoff when the popup is blocked", () => {
  // ブラウザがポップアップをブロックする状況を作る（window.open が null を返す）。
  const dom = installDomStub({ popupBlocked: true });
  try {
    // URL は作れたが、タブが開かなかった（冒頭の手順 2 で終わる）。戻り値は false。
    assert.equal(openClipPlayback({ ...supportedClip, id: 42 }), false);
    // 再生していないので、cookie は一切書かず、イベントも投げない。
    assert.equal(dom.cookies.size, 0);
    assert.equal(dom.events.length, 0);
    // タブを開こうとしてブロックされたので、opened には URL が 1 つ記録されている。
    assert.deepEqual(dom.opened, [
      "https://www.netflix.com/watch/70176435?t=10",
    ]);
  } finally {
    dom.restore();
  }
});

test("openClipPlayback does not clobber a valid clipId with a failed handoff", () => {
  const dom = installDomStub();
  try {
    // id 42 のクリップを再生中に、対応していないサービスのクリップを押した場合。
    openClipPlayback({ ...supportedClip, id: 42 });
    // 2 つ目のクリップは id を持たないが、再生できずに終わるので、cookie には触らない。
    // 「id が無いから clipId を消す」処理まで進まないこと。
    openClipPlayback({ ...supportedClip, service: "unknown" });
    // 再生中の 42 の clipId はそのまま残る。消えると、再生中のクリップの
    // コメントが出なくなる。
    assert.equal(dom.cookies.get("clipId"), "42");
  } finally {
    dom.restore();
  }
});

test("clearPlaybackClipId expires the cookie", () => {
  // clearPlaybackClipId は、プレイリストの再生を始めるときに PlaylistView.tsx が呼ぶ。
  // プレイリストの再生中、拡張機能は playQueue の id と順番で今のクリップを決める。
  // 直前の単体再生の clipId が残っていると、それを今のクリップと取り違えるおそれが
  // あるので、先に消す。
  const dom = installDomStub();
  try {
    openClipPlayback({ ...supportedClip, id: 42 });
    clearPlaybackClipId();
    assert.equal(dom.cookies.has("clipId"), false);
    // 他のレガシー cookie は残す（プレイヤー連携が読んでいる）
    assert.equal(dom.cookies.get("name"), "clip-a");
  } finally {
    dom.restore();
  }
});

test("buildServiceUrl prepends the service base to relative paths", () => {
  assert.equal(
    buildServiceUrl("NETFLIX", "/watch/70176435"),
    "https://www.netflix.com/watch/70176435",
  );
  assert.equal(
    buildServiceUrl("PRIME_VIDEO", "/detail/xyz"),
    "https://www.amazon.co.jp/primevideo/detail/xyz",
  );
  assert.equal(
    buildServiceUrl("DISNEY_PLUS", "/video/abc"),
    "https://www.disneyplus.com/video/abc",
  );
});

test("buildServiceUrl keeps absolute Disney+ URLs working", () => {
  assert.equal(
    buildServiceUrl("DISNEY_PLUS", "https://www.disneyplus.com/video/abc"),
    "https://www.disneyplus.com/video/abc",
  );
});

test("buildServiceUrl keeps absolute URLs as-is instead of double-prefixing", () => {
  assert.equal(
    buildServiceUrl("NETFLIX", "https://www.netflix.com/watch/70176435"),
    "https://www.netflix.com/watch/70176435",
  );
});

test("buildServiceUrl rejects absolute URLs on unknown hosts", () => {
  assert.equal(buildServiceUrl("NETFLIX", "https://example.com/watch"), null);
  assert.equal(
    buildServiceUrl("PRIME_VIDEO", "https://evil.example/primevideo"),
    null,
  );
});

test("buildServiceUrl rejects http (non-https) absolute URLs", () => {
  // 許可ホストでも downgrade URL は開かない
  assert.equal(
    buildServiceUrl("NETFLIX", "http://www.netflix.com/watch/70176435"),
    null,
  );
  assert.equal(
    buildServiceUrl("DISNEY_PLUS", "http://www.disneyplus.com/video/abc"),
    null,
  );
});

test("buildServiceUrl rejects absolute URLs that don't match the service", () => {
  // 未知のサービスコードは許可ホストのURLでも開かない
  assert.equal(
    buildServiceUrl("unknown", "https://www.netflix.com/watch/1"),
    null,
  );
  // サービスラベルと URL のホストが食い違う場合も弾く
  assert.equal(
    buildServiceUrl("NETFLIX", "https://www.primevideo.com/detail/xyz"),
    null,
  );
  assert.equal(
    buildServiceUrl("DISNEY_PLUS", "https://www.netflix.com/watch/1"),
    null,
  );
});

test("buildServiceUrl rejects unknown services and malformed values", () => {
  assert.equal(buildServiceUrl("unknown", "/watch/1"), null);
  assert.equal(buildServiceUrl("NETFLIX", "watch/1"), null);
});

test("buildPlaybackUrl appends the start time with the right separator", () => {
  assert.equal(
    buildPlaybackUrl("NETFLIX", "/watch/70176435", 338.105),
    "https://www.netflix.com/watch/70176435?t=338.105",
  );
  assert.equal(
    buildPlaybackUrl("NETFLIX", "https://www.netflix.com/watch/1?trkid=x", 10),
    "https://www.netflix.com/watch/1?trkid=x&t=10",
  );
  assert.equal(
    buildPlaybackUrl("NETFLIX", "/watch/70176435", undefined),
    "https://www.netflix.com/watch/70176435",
  );
  assert.equal(buildPlaybackUrl("NETFLIX", "https://example.com/x", 10), null);
});
