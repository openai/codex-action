import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const actionPath = fileURLToPath(new URL("..", import.meta.url));
const actionYaml = readFileSync(path.join(actionPath, "action.yml"), "utf8");
const runStep = actionYaml
  .split("    - name: Run codex exec\n")[1]
  .split("      run: |\n")[1]
  .split(/^    - name:/m)[0];
const usage = {
  input_tokens: 120, cached_input_tokens: 0, output_tokens: 24, reasoning_output_tokens: 8,
};
const completed = (counts = usage) => JSON.stringify({ type: "turn.completed", usage: counts });
const record = completed() + "\n";
const posixOnly = { skip: process.platform === "win32" };

function run({ stdout = record, stderr = "", exitCode = 0, enabled = true, args = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-token-usage-"));
  try {
    const fakeCodex = path.join(dir, "codex");
    const fixturePath = path.join(dir, "fixture.mjs");
    const invocations = path.join(dir, "invocations");
    const output = path.join(dir, "github-output");
    writeFileSync(output, "");
    writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`);
    chmodSync(fakeCodex, 0o755);
    writeFileSync(fixturePath, `
      import { appendFileSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      appendFileSync(${JSON.stringify(invocations)}, JSON.stringify(args) + "\\n");
      for await (const chunk of process.stdin) {}
      writeFileSync(args[args.indexOf("--output-last-message") + 1], "fixture final");
      const bytes = Buffer.from(${JSON.stringify(Buffer.from(stdout).toString("base64"))}, "base64");
      const split = Math.max(1, Math.floor(bytes.length / 2));
      await new Promise((resolve) => process.stdout.write(bytes.subarray(0, split), resolve));
      await new Promise((resolve) => setTimeout(resolve, 15));
      process.stdout.write(bytes.subarray(split));
      process.stderr.write(${JSON.stringify(stderr)});
      process.exitCode = ${exitCode};
    `);
    const result = spawnSync("/bin/bash", ["-c", runStep], {
      cwd: dir, encoding: "utf8", timeout: 8000,
      env: {
        PATH: `${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        ACTION_PATH: actionPath,
        GITHUB_OUTPUT: output,
        CODEX_PROMPT: "fixture prompt",
        CODEX_EMIT_TOKEN_USAGE: String(enabled),
        CODEX_OUTPUT_FILE: path.join(dir, "last-message"),
        CODEX_WORKING_DIRECTORY: dir,
        CODEX_ARGS: JSON.stringify(args),
        CODEX_SAFETY_STRATEGY: "read-only",
      },
    });
    assert.ifError(result.error);
    assert.ok(existsSync(invocations), result.stderr);
    const calls = readFileSync(invocations, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 1);
    return { ...result, args: calls[0], outputs: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("publishes only the four usage counters from the same invocation", posixOnly, () => {
  const result = run({
    args: ["--json"],
    stdout: JSON.stringify({ type: "item.completed", text: "민감한-stdout" }) + "\n" +
      completed({ ...usage, note: "hidden-metadata" }) + "\r\n",
    stderr: completed({ ...usage, input_tokens: 888 }) + "\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.args.filter((arg) => arg === "--json").length, 1);
  assert.equal(result.args[result.args.indexOf("--sandbox") + 1], "read-only");
  assert.match(result.outputs, /fixture final/);
  const [, delimiter, payload] = result.outputs.match(/^token-usage<<([^\r\n]+)\r?\n([^\r\n]+)\r?\n\1$/m);
  assert.deepEqual(JSON.parse(payload), usage);
  assert.ok(delimiter);
  assert.doesNotMatch(result.outputs + result.stdout, /민감한-stdout|hidden-metadata/);
});

test("reuses the legacy Codex JSON flag without adding a duplicate", posixOnly, () => {
  const result = run({ args: ["--experimental-json"] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.args.filter((arg) => arg === "--json" || arg === "--experimental-json"),
    ["--experimental-json"],
  );
  assert.match(result.outputs, /^token-usage<</m);
});

test("keeps token usage opt-in and preserves the existing final message", posixOnly, () => {
  const result = run({ enabled: false, stdout: "standard stdout log\n" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.args.includes("--json"));
  assert.match(result.stdout, /standard stdout log/);
  assert.match(result.outputs, /fixture final/);
  assert.doesNotMatch(result.outputs, /token-usage/);
});

const invalid = [
  ["no stdout usage", "", /missing turn.completed/],
  ["duplicate usage", record + record, /duplicate turn.completed/],
  ["malformed JSON", 'not-json-private-marker\n', /malformed JSONL/],
  ["unterminated record", completed(), /incomplete JSONL/],
  ["invalid UTF-8", Buffer.from([0xff, 0x0a]), /invalid UTF-8/],
  ["missing field", completed({ ...usage, output_tokens: undefined }) + "\n", /invalid .* usage/],
  ["negative field", completed({ ...usage, input_tokens: -1 }) + "\n", /invalid .* usage/],
  ["fractional field", completed({ ...usage, input_tokens: 1.25 }) + "\n", /invalid .* usage/],
  ["numeric string", completed({ ...usage, input_tokens: "100" }) + "\n", /invalid .* usage/],
  ["all-zero usage", completed({ input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }) + "\n", /all token counts are zero/],
];

for (const [name, stdout, expected] of invalid) {
  test(`fails closed on ${name}`, posixOnly, () => {
    const result = run({ stdout, stderr: record });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.args.includes("--json"));
    assert.match(result.stdout + result.stderr, expected);
    assert.doesNotMatch(result.stdout + result.stderr, /not-json-private-marker/);
    assert.equal(result.outputs, "");
  });
}

test("preserves Codex exit failure even if it reports usage", posixOnly, () => {
  const result = run({ exitCode: 17 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout + result.stderr, /exited with code 17/);
  assert.equal(result.outputs, "");
});

test("keeps Linux launcher diagnostics out of the Codex JSONL stream", posixOnly, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-token-usage-launcher-"));
  try {
    const launcherSource = readFileSync(path.join(actionPath, "src/runCodexExec.ts"), "utf8");
    const [, launcher] = launcherSource.match(/const LINUX_DROP_SUDO_SCRIPT = String\.raw`([\s\S]*?)`;/);
    const programs = {
      setpriv: 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"',
      id: "echo 65534",
      getent: "echo nobody:x:65534:",
      sudo: "exit 1",
      rootHelper: "echo root-helper-diagnostic",
      codex: `printf '%s\\n' '${completed()}'`,
    };
    for (const [name, script] of Object.entries(programs)) {
      writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    const fixtureLauncher = launcher.replace(
      /\/usr\/bin\/(setpriv|id|getent|sudo)/g,
      (_, program) => path.join(dir, program),
    );
    const result = spawnSync("/bin/sh", [
      "-c", fixtureLauncher, "launcher", path.join(dir, "rootHelper"),
      "main.js", "runner", "1001", "[]", path.join(dir, "codex"),
    ], { encoding: "utf8", timeout: 8000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, record);
    assert.match(result.stderr, /root-helper-diagnostic/);
    assert.match(result.stderr, /sudo probe is disabled/);
    assert.match(result.stderr, /Launching Codex/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
