import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("a live proxy releases the startup step's stdout and stderr", {
  skip: process.platform === "win32",
}, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-proxy-streams-"));
  const info = path.join(dir, "server.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const action = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
  const script = action.split("    - name: Start Responses API proxy\n")[1]
    .split("      run: |\n")[1].split("\n    - name: ")[0].replace(/^        /gm, "");

  writeFileSync(path.join(dir, "codex-responses-api-proxy"), `#!/bin/sh
read -r key
echo "proxy stdout"
echo "proxy stderr" >&2
echo "$$" > "$SERVER_INFO_FILE"
exec sleep 8
`, { mode: 0o755 });

  // spawnSync waits for EOF on both pipes even after the script exits.
  const result = spawnSync("bash", ["-c", script], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
      SERVER_INFO_FILE: info,
      GITHUB_OIDC: "false",
      PROXY_API_KEY: "synthetic",
      UPSTREAM_URL: "",
    },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const pid = Number(readFileSync(info, "utf8").trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  try {
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  } finally {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
});
