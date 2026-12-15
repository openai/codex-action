import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const actionPath = fileURLToPath(new URL("../action.yml", import.meta.url));
const action = readFileSync(actionPath, "utf8");

const oidc = {
  GITHUB_OIDC: "true",
  OIDC_AUDIENCE: "https://api.openai.com",
  IDENTITY_PROVIDER_ID: "idp-test",
  SERVICE_ACCOUNT_ID: "acct-test",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test/oidc?job=1&audience=old",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-credential",
  ACTIONS_RUNTIME_TOKEN: "synthetic-credential",
};

function actionStep(name) {
  const marker = `    - name: ${name}\n`;
  const start = action.indexOf(marker);
  assert.notEqual(start, -1, `missing action step: ${name}`);

  const next = action.indexOf("\n    - name: ", start + marker.length);
  return action.slice(start, next < 0 ? undefined : next);
}

function actionScript(name) {
  const step = actionStep(name);
  const marker = "      run: |\n";
  const start = step.indexOf(marker);
  assert.notEqual(start, -1, `missing script for ${name}`);
  return step
    .slice(start + marker.length)
    .split("\n")
    .map((line) => (line.startsWith("        ") ? line.slice(8) : line))
    .join("\n");
}

test("Responses proxy replaces inherited Node options without exposing its API key", () => {
  const step = actionStep("Start Responses API proxy");

  assert.match(step, /printenv "\$credential_env" \| \(/);
  assert.match(step, /exec env -u PROXY_API_KEY -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_RUNTIME_TOKEN/);
  assert.match(step, /-u NODE_OPTIONS NODE_OPTIONS=--disable-sigusr1/);
});

test(
  "Responses proxy environment removes unsafe Node options and its API key",
  { skip: process.platform === "win32" },
  () => {
    const result = spawnSync(
      "env",
      [
        "-u",
        "PROXY_API_KEY",
        "-u",
        "NODE_OPTIONS",
        "NODE_OPTIONS=--disable-sigusr1",
        process.execPath,
        "-e",
        `const { readFileSync } = require("node:fs");
process.stdout.write(JSON.stringify({
  nodeOptions: process.env.NODE_OPTIONS,
  apiKeyInEnvironment: Object.hasOwn(process.env, "PROXY_API_KEY"),
  receivedApiKey: readFileSync(0, "utf8") === "synthetic-proxy-key\\n",
}));`,
      ],
      {
        encoding: "utf8",
        input: "synthetic-proxy-key\n",
        env: {
          ...process.env,
          NODE_OPTIONS: "--require=/nonexistent-codex-action-preload.js",
          PROXY_API_KEY: "synthetic-proxy-key",
        },
      }
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      nodeOptions: "--disable-sigusr1",
      apiKeyInEnvironment: false,
      receivedApiKey: true,
    });
  }
);

test(
  "Responses proxy startup leaves no credential-bearing background process",
  { skip: process.platform !== "linux", timeout: 10_000 },
  async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "codex-proxy-process-"));
    const executable = path.join(directory, "codex-responses-api-proxy");
    const readyPath = path.join(directory, "ready.json");
    const secret = `codex-proxy-synthetic-${process.pid}-${randomUUID()}`;
    const cleanupPids = new Set();

    t.after(() => {
      for (const pid of cleanupPids) {
        if (pid <= 1 || pid === process.pid || pid === process.ppid) {
          continue;
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") {
            throw error;
          }
        }
      }
      rmSync(directory, { recursive: true, force: true });
    });

    writeFileSync(
      executable,
      `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
writeFileSync(process.env.PROXY_READY_FILE, JSON.stringify({
  pid: process.pid,
  nodeOptions: process.env.NODE_OPTIONS,
  apiKeyInEnvironment: Object.hasOwn(process.env, "PROXY_API_KEY"),
  receivedApiKey: readFileSync(0, "utf8") === ${JSON.stringify(`${secret}\n`)},
}));
writeFileSync(process.env.SERVER_INFO_FILE, "{}");
setInterval(() => {}, 1000);
`
    );
    chmodSync(executable, 0o755);

    const script = actionScript("Start Responses API proxy");
    const launcher = spawn("bash", ["-c", script], {
      env: {
        ...process.env,
        NODE_OPTIONS: "--require=/nonexistent-codex-action-preload.js",
        PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
        GITHUB_OIDC: "false",
        PROXY_API_KEY: secret,
        PROXY_READY_FILE: readyPath,
        SERVER_INFO_FILE: path.join(directory, "server-info.json"),
        UPSTREAM_URL: "",
      },
      stdio: "ignore",
    });
    t.after(() => launcher.kill());
    assert.deepEqual(await once(launcher, "exit"), [0, null]);

    let proxy;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        proxy = JSON.parse(readFileSync(readyPath, "utf8"));
        break;
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    assert.ok(proxy, "background proxy did not report ready");
    cleanupPids.add(proxy.pid);
    assert.equal(proxy.nodeOptions, "--disable-sigusr1");
    assert.equal(proxy.apiKeyInEnvironment, false);
    assert.equal(proxy.receivedApiKey, true);

    const secretBearingPids = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }

      try {
        const environment = readFileSync(`/proc/${entry}/environ`, "utf8");
        if (environment.split("\0").includes(`PROXY_API_KEY=${secret}`)) {
          const pid = Number(entry);
          cleanupPids.add(pid);
          secretBearingPids.push(pid);
        }
      } catch (error) {
        if (!["EACCES", "ENOENT", "EPERM", "ESRCH"].includes(error.code)) {
          throw error;
        }
      }
    }

    assert.deepEqual(
      secretBearingPids,
      [],
      "a persistent background process retained PROXY_API_KEY"
    );
  }
);

function writeProxyConfig(t, endpoint) {
  assert.ok(actionStep("Write Codex proxy config").includes(
    "USE_DEFAULT_ENDPOINT: ${{ inputs['responses-api-endpoint'] == '' }}"
  ));
  const home = mkdtempSync(path.join(tmpdir(), "codex-proxy-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, "config.toml");
  const existing = '[model_providers.other]\nname = "Other"\n';
  writeFileSync(config, existing);

  const result = spawnSync("bash", ["-c", actionScript("Write Codex proxy config")], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...(endpoint === "" ? oidc : {}),
      ACTION_PATH: path.dirname(actionPath),
      CODEX_HOME: home,
      PROXY_PORT: "12345",
      SAFETY_STRATEGY: "drop-sudo",
      USE_DEFAULT_ENDPOINT: String(endpoint === ""),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const toml = readFileSync(config, "utf8");
  const [before, proxy] = toml.split("[model_providers.codex-action-responses-proxy]");
  assert.ok(before.includes(existing));
  assert.doesNotMatch(before, /cyber_access_programs/);
  assert.ok(proxy.includes('base_url = "http://127.0.0.1:12345/v1"'));
  assert.doesNotMatch(toml, /synthetic-credential|env_key|bearer_token|daybreak/);
  return proxy;
}

test("the default OpenAI endpoint supports Cyber programs", { skip: process.platform === "win32" }, (t) => {
  assert.match(writeProxyConfig(t, ""), /^capabilities\.cyber_access_programs = true$/m);
});

test("custom Responses endpoints do not declare Cyber program support", { skip: process.platform === "win32" }, (t) => {
  const proxy = writeProxyConfig(t, "https://azure.example/openai/v1/responses");
  assert.doesNotMatch(proxy, /cyber_access_programs/);
});

test("Codex launch scrubs job credentials and replaces Node options", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-exec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "node"), `#!/bin/bash
    [[ -z "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" && -z "$ACTIONS_RUNTIME_TOKEN" && -z "$ACTIONS_ID_TOKEN_REQUEST_URL" ]] || exit 1
    [[ "$NODE_OPTIONS" == --disable-sigusr1 && "$1" == --disable-sigusr1 && "$3" == run-codex-exec ]]
  `, { mode: 0o755 });
  const result = spawnSync("bash", ["-c", actionScript("Run codex exec")], {
    encoding: "utf8",
    env: { ...process.env, ...oidc, PATH: `${dir}:${process.env.PATH}`, NODE_OPTIONS: "--inspect" },
  });
  assert.equal(result.status, 0, result.stderr);
});

test(
  "nested Codex Node launchers inherit SIGUSR1 protection",
  { skip: process.platform === "win32", timeout: 5_000 },
  async (t) => {
    const nested = `const inspector = require("node:inspector");
process.stdout.write(JSON.stringify({
  pid: process.pid,
  nodeOptions: process.env.NODE_OPTIONS,
  inspector: inspector.url() ?? null,
}) + "\\n");
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({ inspector: inspector.url() ?? null }) + "\\n");
});`;
    const parent = `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(nested)}], {
  stdio: ["pipe", "pipe", "pipe"],
});
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
process.stdin.pipe(child.stdin);
child.once("exit", (code) => { process.exitCode = code ?? 1; });`;
    const child = spawn(
      "env",
      [
        "-u",
        "NODE_OPTIONS",
        "NODE_OPTIONS=--disable-sigusr1",
        process.execPath,
        "--disable-sigusr1",
        "-e",
        parent,
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: "--require=/nonexistent-codex-action-preload.js",
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    t.after(() => child.kill());

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const [ready] = await once(child.stdout, "data");
    const status = JSON.parse(ready.toString());
    assert.equal(status.nodeOptions, "--disable-sigusr1");
    assert.equal(status.inspector, null);

    process.kill(status.pid, "SIGUSR1");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const checked = once(child.stdout, "data");
    const exited = once(child, "exit");
    child.stdin.end("check");

    const [afterSignal] = await checked;
    assert.deepEqual(JSON.parse(afterSignal.toString()), { inspector: null });
    assert.deepEqual(await exited, [0, null]);
    assert.doesNotMatch(stderr, /Debugger listening/);
  }
);

test("defers Linux sudo cleanup to the protected Codex launcher", () => {
  const expected = `\${{ inputs['safety-strategy'] == 'drop-sudo' && (inputs['openai-api-key'] != '' || inputs['github-oidc'] == 'true' || inputs.prompt != '' || inputs['prompt-file'] != '') && (runner.os != 'Linux' || (inputs.prompt == '' && inputs['prompt-file'] == '')) }}`;

  for (const name of [
    "Drop sudo privilege, if appropriate",
    "Verify sudo privilege removed",
  ]) {
    const condition = actionStep(name)
      .split("\n")
      .find((line) => line.startsWith("      if: "));

    assert.equal(condition, `      if: ${expected}`);
  }
});

test("auth validation gates setup-node on job credentials, including proxy reuse", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, "output");
  writeFileSync(path.join(dir, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output,
    HAS_API_KEY: "false", UPSTREAM_URL: "", GITHUB_OIDC: "false",
    IDENTITY_PROVIDER_ID: "", SERVICE_ACCOUNT_ID: "",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "", ACTIONS_ID_TOKEN_REQUEST_URL: "",
  };
  assert.match(actionStep("Ensure Node.js available"), /steps.auth.outputs.setup-node == 'true'/);
  const script = actionScript("Validate authentication settings");
  for (const [inputs, error] of [
    [{}, null],
    [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidc.ACTIONS_ID_TOKEN_REQUEST_TOKEN }, null],
    [{ HAS_API_KEY: "true", UPSTREAM_URL: "https://azure.example" }, null],
    [{ UPSTREAM_URL: "https://azure.example" }, "requires openai-api-key"],
    [oidc, null],
    [{ ...oidc, HAS_API_KEY: "true" }, "cannot be combined"],
    [{ ...oidc, UPSTREAM_URL: "https://azure.example" }, "cannot be combined"],
    [{ ...oidc, IDENTITY_PROVIDER_ID: "" }, "requires oidc-audience"],
    [{ ...oidc, SERVICE_ACCOUNT_ID: "" }, "requires oidc-audience"],
    [{ ...oidc, OIDC_AUDIENCE: "" }, "requires oidc-audience"],
    [{ ...oidc, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" }, "id-token: write"],
    [{ ...oidc, ACTIONS_ID_TOKEN_REQUEST_URL: "" }, "id-token: write"],
    [{ IDENTITY_PROVIDER_ID: "idp-test" }, "require github-oidc"],
    [{ SERVICE_ACCOUNT_ID: "acct-test" }, "require github-oidc"],
    [{ GITHUB_OIDC: "maybe" }, "must be 'true' or 'false'"],
  ]) {
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...env, ...inputs } });
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    if (error) assert.ok(result.stderr.includes(error), result.stderr);
    const setupNode = !error && !inputs.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    assert.equal(readFileSync(output, "utf8"), setupNode ? "setup-node=true\n" : "");
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-credential|idp-test|acct-test/);
  }
  const needsExecve = "runner.os == 'Linux' && inputs['safety-strategy'] == 'drop-sudo' && (inputs.prompt != '' || inputs['prompt-file'] != '')";
  assert.ok(actionStep("Validate authentication settings").includes(`NEEDS_EXECVE: \${{ ${needsExecve} }}`));
  writeFileSync(path.join(dir, "no-execve.cjs"), "delete process.execve;");
  writeFileSync(path.join(dir, "node"), '#!/bin/sh\nexec "$TEST_NODE" --require "$TEST_SHIM" "$@"\n', { mode: 0o755 });
  for (const required of [false, true]) {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...env, ...oidc, NEEDS_EXECVE: String(required),
        TEST_NODE: process.execPath, TEST_SHIM: path.join(dir, "no-execve.cjs"),
      },
    });
    assert.equal(result.status, required ? 1 : 0, result.stderr);
  }
  writeFileSync(path.join(dir, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const incompatible = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...env, ...oidc } });
  assert.equal(incompatible.status, 1);
  assert.match(incompatible.stderr, /Node\.js 24 is recommended/);
});

test("proxy startup selects the credential, rejects reuse and reports exchange errors", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = path.join(dir, "server info.json");
  const script = [actionScript("Check Responses API proxy status"), actionScript("Start Responses API proxy")].join("\n");
  writeFileSync(path.join(dir, "codex-responses-api-proxy"), `#!/usr/bin/env node
const fs = require("node:fs");
const env = process.env;
for (const name of ["PROXY_API_KEY", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_RUNTIME_TOKEN"]) {
  if (Object.hasOwn(env, name)) throw new Error("unexpected credential in environment");
}
if (process.argv.includes("--help")) {
  console.log(env.OLD_PROXY ? "usage: proxy" : "usage: proxy --github-oidc");
  process.exit(0);
}
const expected = env.GITHUB_OIDC === "true" ? "synthetic-credential" : "synthetic-key";
if (fs.readFileSync(0, "utf8") !== expected + "\\n") throw new Error("incorrect stdin");
if (env.NODE_OPTIONS !== "--disable-sigusr1") throw new Error("unsafe Node options");
if (env.FAIL_EXCHANGE) {
  console.error("token exchange failed (HTTP 403)");
  process.exit(42);
}
fs.writeFileSync(env.SERVER_INFO_FILE, JSON.stringify(process.argv.slice(2)));
`, { mode: 0o755 });
  const env = {
    ...process.env, ...oidc, PATH: `${dir}:${process.env.PATH}`,
    SERVER_INFO_FILE: server, UPSTREAM_URL: "", PROXY_API_KEY: "",
    NODE_OPTIONS: "--require=/nonexistent-codex-action-preload.js",
  };
  function launch(overrides, error) {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8", env: { ...env, ...overrides }, timeout: 5000,
    });
    assert.equal(result.status, error ? 1 : 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-credential|synthetic-key/);
    if (error) assert.match(result.stderr, error);
  }
  const api = { GITHUB_OIDC: "false", PROXY_API_KEY: "synthetic-key", UPSTREAM_URL: "https://azure.example" };
  const baseArgs = ["--http-shutdown", "--server-info", server];
  launch({ OLD_PROXY: "1" }, /does not support GitHub OIDC/);
  launch({ FAIL_EXCHANGE: "1" }, /token exchange failed \(HTTP 403\)[\s\S]*exit code 42/);
  launch({});
  assert.deepEqual(JSON.parse(readFileSync(server)), [
    ...baseArgs, "--github-oidc", "--oidc-audience", oidc.OIDC_AUDIENCE,
    "--identity-provider-id", oidc.IDENTITY_PROVIDER_ID, "--service-account-id", oidc.SERVICE_ACCOUNT_ID,
    "--github-oidc-request-url", oidc.ACTIONS_ID_TOKEN_REQUEST_URL,
  ]);
  launch({}, /Omit authentication inputs/);
  launch(api, /Omit authentication inputs.*responses-api-endpoint[\s\S]*fresh job or use a new codex-home/);
  rmSync(server);
  launch({ ...api, OLD_PROXY: "1" });
  assert.deepEqual(JSON.parse(readFileSync(server)), [...baseArgs, "--upstream-url", api.UPSTREAM_URL]);
});
