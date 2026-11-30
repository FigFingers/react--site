// ソースコードを文字列として受け取り、その字面を確かめるテストのための関数。
//
// tests/comments/ のロック順のテストなどが使う。DB を立てず、実際のトランザクションも
// 使わずに、「この関数の中に、この呼び出しが、この順に書いてあるか」を見る。
// 字面しか見ないので、振る舞いが同じでも書き方を変えると落ちることがあるし、
// 逆に、書いてあるだけで実際には動かない行でも通ってしまう。
import assert from "node:assert/strict";

/**
 * ソース文字列から [start, end) の区間を切り出す。
 * 目印が見つからない場合は空文字列を返さず、その場で落とす。
 * 空文字列を返すと assert.doesNotMatch が素通りして偽陰性になるため。
 */
export function sourceSection(source, start, end) {
  // start も end も、最初に見つかった 1 か所だけを使う。
  // 同じ文字列がソースに 2 回出てくると、2 回目は見ない。
  const startIndex = source.indexOf(start);
  assert.notEqual(startIndex, -1, `missing section start: ${start}`);

  // end は start の後ろから探す。start より前にある同じ文字列を拾うと、
  // 区間が逆向きになって中身が空になるため。
  const endIndex = source.indexOf(end, startIndex + start.length);
  assert.notEqual(endIndex, -1, `missing section end after "${start}": ${end}`);

  return source.slice(startIndex, endIndex);
}

/**
 * トークンがこの順で現れることを確認する。
 *
 * 注意: これはソース上の「字面の並び」しか見ていない。実行順序でも、
 * 到達可能性でもない。コメント行や文字列リテラルにも一致する。
 * 振る舞いの検証は tests/smoke/ の統合テストで行うこと。
 */
export function assertAppearsInOrder(source, tokens) {
  // 各トークンは、1 つ前のトークンの直後から探す。
  // 前のトークンより後ろでしか探さないので、見つかれば「この順に並んでいる」と言える。
  let searchFrom = 0;
  let previous = -1;
  let previousToken = "(先頭)";

  for (const token of tokens) {
    const index = source.indexOf(token, searchFrom);
    assert.notEqual(
      index,
      -1,
      `${token} が ${previousToken} より後に見つからない`,
    );
    assert.ok(
      index > previous,
      `${token} は ${previousToken} より後に来ること`,
    );
    previous = index;
    // 前方一致する別の識別子を拾わないよう、トークン長ぶん進める
    searchFrom = index + token.length;
    previousToken = token;
  }
}
