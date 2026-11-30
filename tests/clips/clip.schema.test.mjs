// クリップの区間（startMs〜endMs、単位はミリ秒）が、空や逆向きにならないことのテスト。
// endMs は startMs より大きくなければならない。同じ値（長さ 0）も認めない。
//
// 区間は 2 か所で確かめている。
//   - スキーマ（src/server/schemas/clips.schema.ts）：リクエストの中身だけで
//     判定できるとき。作成は両端が必ずそろっているので、ここで見る。
//     更新（PATCH）は、両端がそろって送られてきたときだけ、ここで見る。
//   - resolveClipRange（src/server/domain/clips.ts）：PATCH で片方だけが
//     送られてきたとき。保存されている反対側の値と合わせないと判定できないので、
//     サービス（updateClip）がクリップを読んだあとに呼ぶ。
//
// updateClip は resolveClipRange のあと、新しい区間の外に出てしまうコメントの
// 時刻アンカー（atMs）が無いかも確かめるが、そこは DB を読むので、このテストでは見ていない。
// ここではスキーマと resolveClipRange を直接呼ぶだけで、DB にはつながない。
import assert from "node:assert/strict";
import { test } from "node:test";

const { clipCreateBodySchema, clipUpdateBodySchema } = await import(
  "../../src/server/schemas/clips.schema.ts"
);
const { resolveClipRange } = await import("../../src/server/domain/clips.ts");

test("clipCreateBodySchema keeps a valid time range", () => {
  // 作成のリクエスト。必須の項目はすべてそろえてある。
  const base = {
    vodId: 1,
    name: "clip",
    title: "title",
    startMs: 1000,
    endMs: 2000,
    url: "https://www.netflix.com/watch/1",
  };
  // 1000〜2000 ms は通る。
  assert.equal(clipCreateBodySchema.safeParse(base).success, true);
  // endMs を startMs と同じ 1000 にすると、長さ 0 の区間になるので落ちる。
  assert.equal(
    clipCreateBodySchema.safeParse({ ...base, endMs: 1000 }).success,
    false,
  );
});

test("clipUpdateBodySchema rejects an invalid complete range", () => {
  // PATCH で両端がそろっていれば、スキーマの段階で逆向き（2000〜1000）を落とす。
  assert.equal(
    clipUpdateBodySchema.safeParse({ startMs: 2000, endMs: 1000 }).success,
    false,
  );
  // A partial range is validated against the stored counterpart in the service.
  // 片方だけなら、スキーマは通す。保存されている反対側の値が分からないので、
  // ここでは正しいか決められない。判定は、次のテストで確かめる resolveClipRange に任せる。
  assert.equal(clipUpdateBodySchema.safeParse({ startMs: 2000 }).success, true);
});

test("partial clip updates are validated against the stored range", () => {
  // 保存されているクリップの区間。
  const current = { startMs: 1000, endMs: 2000 };
  // startMs だけを 1500 に変える。endMs には保存されている 2000 を使うので、
  // 1500〜2000 として通る。戻り値は更新したあとの区間そのもの。
  assert.deepEqual(resolveClipRange(current, { startMs: 1500 }), {
    startMs: 1500,
    endMs: 2000,
  });
  // startMs だけを 2500 にすると、保存されている endMs の 2000 より後ろになり、
  // 区間が逆向きになる。戻り値の null は「区間として成り立たない」という意味で、
  // updateClip はこのとき 400 INVALID_CLIP_RANGE を返す。
  assert.equal(resolveClipRange(current, { startMs: 2500 }), null);
  // endMs だけを 500 にすると、保存されている startMs の 1000 より前になる。
  assert.equal(resolveClipRange(current, { endMs: 500 }), null);
});
