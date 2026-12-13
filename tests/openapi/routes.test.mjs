// biome-ignore-all lint/security/noSecrets: Japanese assertion messages are false positives.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// openapi/v1.yaml は手書きで、実行時にはどこからも読まれない。ずれても何も
// 落ちないため、ルートを消した・足したときに書き換え忘れると、存在しない
// 操作が契約に残り続ける（2026-11 時点で 26 操作が残っていた）。ここでは
// 「仕様の path + method」と「route ファイルが export するハンドラー」を
// 字面で突き合わせる。中身（リクエスト・レスポンスの形）までは見ない。

const API_DIR = "src/app/api";
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

// 仕様に載せないと決めているルート。理由は AGENTS.md の Architecture にある。
const NOT_DOCUMENTED = new Map([
  ["auth/[...nextauth]", "Auth.js の配線。v1 の契約には含めない"],
  ["receive", "互換のためだけに残している旧取り込み口"],
]);

function specOperations() {
  const lines = readFileSync("openapi/v1.yaml", "utf8").split("\n");
  const start = lines.indexOf("paths:");
  assert.notEqual(start, -1, "paths: が見つからない");

  const operations = new Set();
  const servers = new Map();
  let current = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const path = line.match(/^ {2}["']?(\/[^"':]*)["']?:\s*$/);
    if (path) {
      current = path[1];
      continue;
    }
    const method = line.match(/^ {4}(get|post|put|patch|delete):/);
    if (method && current) {
      operations.add(`${method[1].toUpperCase()} ${current}`);
      continue;
    }
    if (/^ {4}servers:\s*$/.test(line) && current) {
      const url = lines[i + 1]?.match(/^ {6}- url: (\S+)\s*$/);
      assert.ok(url, `${current} の servers に url が無い`);
      servers.set(current, url[1]);
    }
  }
  return { operations, servers };
}

function routeFiles(dir = API_DIR) {
  return readdirSync(dir, { recursive: true })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /(^|\/)route\.[jt]sx?$/.test(file))
    .sort();
}

function exportedMethods(source) {
  const methods = new Set();
  for (const match of source.matchAll(
    /export\s+(?:async\s+)?(?:function|const)\s+([A-Z]+)\b/g,
  )) {
    methods.add(match[1]);
  }
  // export const { GET, POST } = createRouteHandlers(...) と export { GET }
  for (const match of source.matchAll(/export\s+(?:const\s+)?\{([^}]*)\}/g)) {
    for (const name of match[1].matchAll(/\b([A-Z]+)\b/g)) methods.add(name[1]);
  }
  return [...methods].filter((method) => METHODS.includes(method));
}

// src/app/api/v1/clips/[clipId]/route.ts       → /clips/{clipId}（server /api/v1）
// src/app/api/extension/sync/route.ts          → /extension/sync（server /api）
function documentedPath(routeDir) {
  const path = `/${routeDir}`.replace(/\[([^\]]+)\]/g, "{$1}");
  if (path.startsWith("/v1/")) return path.slice("/v1".length);
  if (path.startsWith("/extension/")) return path;
  return null;
}

function implementedOperations() {
  const operations = new Set();
  for (const file of routeFiles()) {
    const routeDir = file.replace(/\/?route\.[jt]sx?$/, "");
    if (NOT_DOCUMENTED.has(routeDir)) continue;

    const path = documentedPath(routeDir);
    assert.ok(
      path,
      `src/app/api/${file} は /api/v1 でも /api/extension でもない。` +
        "仕様に載せるか、載せない理由を NOT_DOCUMENTED に書くこと",
    );
    const source = readFileSync(join(API_DIR, file), "utf8");
    for (const method of exportedMethods(source)) {
      operations.add(`${method} ${path}`);
    }
  }
  return operations;
}

test("every documented operation has a route handler, and vice versa", () => {
  const { operations: documented } = specOperations();
  const implemented = implementedOperations();

  const missingHandler = [...documented].filter((op) => !implemented.has(op));
  const undocumented = [...implemented].filter((op) => !documented.has(op));

  assert.deepEqual(
    missingHandler,
    [],
    "仕様にあるのにハンドラーが無い操作（実装するか、仕様から消す）",
  );
  assert.deepEqual(
    undocumented,
    [],
    "ハンドラーがあるのに仕様に無い操作（openapi/v1.yaml に書き足す）",
  );
});

test("documented paths resolve to where the routes actually live", () => {
  const spec = readFileSync("openapi/v1.yaml", "utf8");
  // 既定の server は /api/v1。/api/extension/* は v1 の下に無いので、
  // 各 path item で /api に差し替える。差し替え漏れは /api/v1/extension/...
  // という存在しない URL を指す。
  assert.match(spec, /^servers:\n {2}- url: \/api\/v1\n/m);

  const { operations, servers } = specOperations();
  const paths = new Set([...operations].map((op) => op.split(" ")[1]));
  for (const path of paths) {
    const expected = path.startsWith("/extension/") ? "/api" : undefined;
    assert.equal(servers.get(path), expected, `${path} の servers`);
  }
});

test("the drift check itself sees the routes it claims to compare", () => {
  // 正規表現が export の書き方を取りこぼすと、両方が空集合になって
  // 上のテストが素通りする。代表的な書き方ごとに 1 つずつ確かめる。
  assert.deepEqual(
    exportedMethods(
      "export const { GET, PATCH, DELETE } = createRouteHandlers({",
    ).sort(),
    ["DELETE", "GET", "PATCH"],
  );
  assert.deepEqual(
    exportedMethods(
      "export async function POST(req) {}\nexport function OPTIONS() {}",
    ),
    ["POST"],
  );

  const implemented = implementedOperations();
  for (const op of [
    "GET /clips",
    "DELETE /playlists/{playlistId}/clips/{clipId}",
    "POST /extension/sync",
  ]) {
    assert.ok(implemented.has(op), `${op} を拾えていない`);
  }
});
