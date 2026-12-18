import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(
  new URL("../scripts/manageCodexOutput.mjs", import.meta.url)
);

function parseOutputs(file) {
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
}

test("prepares and cleans runner-owned output", () => {
  const root = mkdtempSync(path.join(tmpdir(), "managed-output-test-"));
  const githubOutput = path.join(root, "github-output");
  writeFileSync(githubOutput, "", "utf8");

  try {
    const prepare = spawnSync(
      process.execPath,
      [scriptPath, "prepare", "drop-sudo", ""],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: githubOutput, TMPDIR: root },
      }
    );
    assert.equal(prepare.status, 0, prepare.stderr);

    const outputs = parseOutputs(githubOutput);
    assert.ok(outputs.output_file);
    assert.ok(outputs.output_dir);
    assert.equal(existsSync(outputs.output_dir), true);
    assert.equal(path.dirname(outputs.output_file), outputs.output_dir);

    const cleanup = spawnSync(
      process.execPath,
      [scriptPath, "cleanup", "drop-sudo", ""],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_MANAGED_OUTPUT_DIR: outputs.output_dir,
        },
      }
    );
    assert.equal(cleanup.status, 0, cleanup.stderr);
    assert.equal(existsSync(outputs.output_dir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uses the configured user for unprivileged output and root cleanup", () => {
  const root = mkdtempSync(path.join(tmpdir(), "managed-output-user-test-"));
  const fakeBin = path.join(root, "bin");
  const fakeSudo = path.join(fakeBin, "sudo");
  const githubOutput = path.join(root, "github-output");
  const logFile = path.join(root, "sudo.log");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(githubOutput, "", "utf8");
  writeFileSync(
    fakeSudo,
    `#!/bin/sh
printf '%s\n' "$*" >> "$SUDO_LOG"
if [ "$1" = "-u" ]; then
  shift 2
  if [ "$1" = "--" ]; then shift; fi
  exec "$@"
fi
if [ "$1" = "rm" ]; then
  exec "$@"
fi
exit 2
`,
    "utf8"
  );
  chmodSync(fakeSudo, 0o755);

  try {
    const env = {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
      SUDO_LOG: logFile,
      GITHUB_OUTPUT: githubOutput,
      TMPDIR: root,
    };
    const prepare = spawnSync(
      process.execPath,
      [scriptPath, "prepare", "unprivileged-user", "guest"],
      { encoding: "utf8", env }
    );
    assert.equal(prepare.status, 0, prepare.stderr);

    const outputs = parseOutputs(githubOutput);
    assert.equal(existsSync(outputs.output_dir), true);

    const cleanup = spawnSync(
      process.execPath,
      [scriptPath, "cleanup", "unprivileged-user", "guest"],
      {
        encoding: "utf8",
        env: { ...env, CODEX_MANAGED_OUTPUT_DIR: outputs.output_dir },
      }
    );
    assert.equal(cleanup.status, 0, cleanup.stderr);
    assert.equal(existsSync(outputs.output_dir), false);

    const log = readFileSync(logFile, "utf8");
    assert.match(log, /-u guest -- mktemp -d -t codex-action-output\.XXXXXX/);
    assert.match(log, new RegExp(`rm -rf -- ${outputs.output_dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails before creating output when unprivileged-user has no codex-user", () => {
  const root = mkdtempSync(path.join(tmpdir(), "managed-output-user-test-"));
  const githubOutput = path.join(root, "github-output");
  writeFileSync(githubOutput, "", "utf8");

  try {
    const result = spawnSync(
      process.execPath,
      [scriptPath, "prepare", "unprivileged-user", ""],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: githubOutput },
      }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /codex-user is required/);
    assert.equal(readFileSync(githubOutput, "utf8"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


// Run the actual composite step bodies with a fake CLI. Scheduling of the
// cleanup step is simulated here; hosted always() behavior needs CI.
const actionRoot = fileURLToPath(new URL("../", import.meta.url));
const action = readFileSync(path.join(actionRoot, "action.yml"), "utf8");

function actionStep(name) {
  const marker = "    - name: " + name + "\n";
  const start = action.indexOf(marker);
  assert.notEqual(start, -1, name);
  const next = action.indexOf("\n    - name: ", start + marker.length);
  return action.slice(start, next < 0 ? undefined : next);
}

function runStep(name, env) {
  const step = actionStep(name);
  const marker = "      run: |\n";
  const start = step.indexOf(marker);
  assert.notEqual(start, -1, name);
  const script = step.slice(start + marker.length).split("\n")
    .filter((line) => line.startsWith("        "))
    .map((line) => line.slice(8)).join("\n");
  return spawnSync("bash", ["-e", "-c", script], {
    env, encoding: "utf8", timeout: 15000,
  });
}

for (const explicit of [false, true]) {
  for (const exitCode of [0, 17]) {
    test("composite output lifecycle: " + (explicit ? "explicit" : "managed") +
      ", exit " + exitCode, { skip: process.platform === "win32" }, () => {
      const root = mkdtempSync(path.join(tmpdir(), "managed-output-composite-"));
      try {
        const githubOutput = path.join(root, "github-output");
        const finalOutput = path.join(root, "final-output");
        const callerOutput = path.join(root, "caller.md");
        writeFileSync(githubOutput, "");
        writeFileSync(finalOutput, "");
        const fake = path.join(root, "codex");
        const fakeJS = path.join(root, "fake-codex.mjs");
        writeFileSync(fakeJS, [
          'import assert from "node:assert/strict";',
          'import { writeFileSync } from "node:fs";',
          'for (const key of ["ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"]) assert.equal(process.env[key], undefined);',
          'assert.equal(process.env.NODE_OPTIONS, "--disable-sigusr1");',
          'const args = process.argv.slice(2);',
          'writeFileSync(args[args.indexOf("--output-last-message") + 1], "fixture message");',
          'process.exitCode = ' + exitCode + ';',
          'process.stdin.resume();',
        ].join("\n"));
        writeFileSync(fake, '#!/bin/sh\nexec "' + process.execPath + '" "' + fakeJS + '" "$@"\n', { mode: 0o755 });
        const env = {
          ...process.env,
          PATH: root + path.delimiter + path.dirname(process.execPath) + path.delimiter + process.env.PATH,
          TMPDIR: root, ACTION_PATH: actionRoot, GITHUB_OUTPUT: githubOutput,
          SAFETY_STRATEGY: "unsafe", CODEX_USER: "",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-token",
          ACTIONS_RUNTIME_TOKEN: "synthetic-token",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/token",
          NODE_OPTIONS: "--require=/nonexistent-managed-output-preload.js",
          CODEX_PROMPT: "fixture prompt", CODEX_PROMPT_FILE: "",
          CODEX_HOME: "", CODEX_WORKING_DIRECTORY: root,
          CODEX_SANDBOX: "", CODEX_PERMISSION_PROFILE: "",
          CODEX_ARGS: "", CODEX_OUTPUT_SCHEMA: "", CODEX_OUTPUT_SCHEMA_FILE: "",
          CODEX_MODEL: "", CODEX_EFFORT: "", CODEX_SAFETY_STRATEGY: "unsafe",
        };
        let outputs;
        if (!explicit) {
          const prepare = runStep("Prepare managed Codex output", env);
          assert.equal(prepare.status, 0, prepare.stderr);
          outputs = parseOutputs(githubOutput);
          assert.ok(existsSync(outputs.output_dir));
        }
        const outputFile = explicit ? callerOutput : outputs.output_file;
        const result = runStep("Run codex exec", {
          ...env, GITHUB_OUTPUT: finalOutput, CODEX_OUTPUT_FILE: outputFile,
        });
        if (exitCode === 0) {
          assert.equal(result.status, 0, result.stderr);
          assert.match(readFileSync(finalOutput, "utf8"), /fixture message/);
        } else {
          assert.notEqual(result.status, 0);
          assert.match(result.stderr, /codex exited with code 17/);
          assert.equal(readFileSync(finalOutput, "utf8"), "");
        }
        assert.equal(readFileSync(outputFile, "utf8"), "fixture message");
        if (!explicit) {
          const cleanup = runStep("Clean managed Codex output", {
            ...env, CODEX_MANAGED_OUTPUT_DIR: outputs.output_dir,
          });
          assert.equal(cleanup.status, 0, cleanup.stderr);
          assert.equal(existsSync(outputs.output_dir), false);
        } else {
          assert.equal(readFileSync(callerOutput, "utf8"), "fixture message");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
