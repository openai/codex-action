import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));

function readInfo(t, contents, reuse = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-proxy-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "server.json");
  const output = path.join(dir, "output");
  if (contents !== undefined) writeFileSync(file, contents);
  writeFileSync(output, "");
  const result = spawnSync(process.execPath, [main, "read-server-info", file], {
    env: { ...process.env, GITHUB_OUTPUT: output, CODEX_REUSE_PROXY: String(reuse) },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  if (contents !== undefined) assert.equal(readFileSync(file, "utf8"), contents);
  return { ...result, output: readFileSync(output, "utf8") };
}

function checkRejected(t, contents) {
  const result = readInfo(t, contents);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /Start a fresh job/);
  assert.equal(result.output, "");
}

test("reuse rejects missing, malformed or invalid server info", (t) => {
  for (const value of [
    undefined,
    "not JSON",
    JSON.stringify({ port: 1234 }),
    JSON.stringify({ pid: -1, port: 1234 }),
    JSON.stringify({ pid: process.pid, port: 65536 }),
  ]) {
    checkRejected(t, value);
  }
});

test("reuse needs a live process and a listening loopback port", async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const contents = JSON.stringify({ pid: process.pid, port });
  try {
    checkRejected(t, JSON.stringify({ pid: 2147483647, port }));
    const result = readInfo(t, contents);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.output.split(/\r?\n/).includes(String(port)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  checkRejected(t, contents);
});

test("fresh startup still accepts the port before the listener is ready", (t) => {
  const result = readInfo(t, JSON.stringify({ port: 12345 }), false);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /12345/);
});
