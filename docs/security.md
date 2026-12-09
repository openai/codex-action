# Security

Running Codex as part of a GitHub workflow can be a powerful tool, but it is important to take precautions to ensure your use of Codex does not become an attack vector for malicious users.

## Limiting who can run your workflow

One of the most fundamental ways to safeguard your workflow is to limit who can run it in the first place. By default, `openai/codex-action` can only be run by a user who has _write_ access to your repository. While you can expand this list via `allow-users`, allow trusted GitHub bot actors (`github-actions[bot]`) via `allow-bots`, or list custom trusted bots via `allow-bot-users`, do so with caution. `allow-bot-users` does not support `*`; list each trusted bot explicitly.

Further, while you may design your workflow such that those with _write_ access can trigger it on content from arbitrary users (i.e., by adding a label to an issue created by an external user) such that you rely on manual approval as a means of defense, it is still important to consider other potential exploits, such as untrusted input.

## Defending against untrusted input

There is a lot of valuable context that can be used to fuel your invocation of Codex to help it do its job, but these same sources can also be used as vehicles for _prompt injection_, co-opting the model into doing things you did not intend. This list of sources includes, but is not limited to:

- **Pull requests**: the title of a pull request is often clear, but it is fairly easy to hide information in a pull request body using an HTML comment (`<!-- -->`) that is readily available to the model but effectively invisible to the user.
- **Commit messages**: a pull request can be composed of many commits. The messages for individual commits often go unnoticed, but could read by Codex.
- **Repository instruction files**: when Codex operates on pull request-controlled content, files such as `AGENTS.md`, `AGENTS.override.md`, or configured fallback project docs from that content should be considered part of the untrusted input surface.
- **Screenshots**: screenshots and other media have been known to be used as vehicles for prompt injection.

## Pin pull request revisions to the triggering event

Pull request refs such as `refs/pull/<number>/merge`, `refs/pull/<number>/head`, and branch names can change after a maintainer approves or triggers a workflow. Check out and fetch immutable commit SHAs from the triggering event instead. For `pull_request` workflows, `github.sha` is the event's merge commit; `github.event.pull_request.head.sha` and `github.event.pull_request.base.sha` identify the corresponding head and base commits.

Checking the triggering actor's repository permissions does not establish trust in the checked-out code. In privileged workflows such as `pull_request_target` or `issue_comment`, do not execute fork-controlled code or load fork-controlled files as trusted instructions. Pinning a SHA prevents the revision from changing; it does not make untrusted code safe.

## Limit command permissions

Use `permission-profile` to select the narrowest filesystem and network policy that still lets Codex
complete the task. For workflows that edit the checkout, prefer the built-in `:workspace` profile
over the legacy `sandbox: workspace-write` setting. Use a custom profile when the workflow needs a
more specific policy. See the
[Codex permissions documentation](https://developers.openai.com/codex/permissions) for the available
built-in profiles and configuration schema.

Permission profiles constrain commands that Codex runs; they do not replace the action's
`safety-strategy`, which controls the privileges of the Codex process itself. Continue to use
`drop-sudo` or a deliberately configured `unprivileged-user` when a profile grants filesystem writes
or network access.

Permission profiles and the legacy `sandbox` input do not compose. The action rejects both inputs
together and rejects `codex-args` that would weaken protected permission, trust, provider, or
command-execution settings. Alternate configuration profiles, additional writable directories, and
conflicting hook or sandbox bypasses are also rejected; existing benign flags, configuration
overrides, and `--enable use_legacy_landlock` remain available. `--full-auto` conflicts with a
permission profile or an effective read-only sandbox. Image attachments and overrides loading local
instruction, compaction, or catalog files are rejected only for custom named permission profiles
because their unsandboxed reads can bypass scoped filesystem access. Explicitly unsafe, unrestricted
runs retain argument pass-through.

The existing `codex-home/config.toml` and named permission profiles remain trusted inputs and are not
sanitized by this validation. Do not point `codex-home` at configuration controlled by an untrusted
checkout; review every loaded configuration layer when a workflow relies on restricted permissions.

## Avoid shell injection in workflow steps

GitHub Actions expands `${{ ... }}` expressions before the shell runs your `run:` script. If you splice untrusted values such as branch names, issue titles, comment bodies, or action inputs directly into the script, those values can break shell quoting and execute arbitrary commands.

Instead, pass those values through `env:` and quote the shell variables that consume them:

```yaml
- name: Safe shell usage
  env:
    PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}
  run: |
    git fetch origin "$PR_BASE_SHA"
```

<!-- TODO ## Protecting secrets -->

## Look out for API key abuse

If you have effectively opened up your use of `openai/codex-action` to the world by configuring `allow-users: "*"`, you might find yourself the target of API key abuse. For example, if your repository has nothing to do with crypto, but you suddenly see a large influx of GitHub issues asking about mining Bitcoins, there is a good chance that someone is trying to take advantage of the quota for your `OPENAI_API_KEY` to get Codex to do work on their behalf.

## GitHub OIDC credential scope

Grant `id-token: write` only to the job that needs it. Every step in that job
can request an identity token. Use trusted actions and restrict the OpenAI
identity mapping to the intended repository and a trusted ref or workflow.

Pass `prompt` or `prompt-file` so the action launches Codex for you. The proxy
handles authentication, and the action removes the credentials used to request
OIDC tokens from Codex's environment. If you omit both inputs, the action sets
up the proxy without launching Codex. A separate `run: codex exec ...` step
gets a fresh environment from GitHub. The action cannot filter that environment,
so Codex can inherit the credentials and request tokens itself.

This action skips `actions/setup-node` in OIDC jobs, so its cache-save script
does not run. GitHub can still reload action manifests and run automatic post
steps even when Codex is the last workflow step. If Codex modifies a manifest
or script that the runner later loads, the modified code can request an OIDC
token with the job's identity.

`drop-sudo` keeps the runner's user ID. Keep manifests and scripts used by
later steps, including post steps, outside Codex's writable paths. Even
`workspace-write` or `:workspace` can expose a local action or cleanup script
in the checkout.

For untrusted inputs, prefer the [Linux read-only example](../README.md#github-actions-oidc)
with `drop-sudo`. If Codex needs broad write access, use `unprivileged-user`
with a separate account that cannot modify or replace those files. Use a
separate job for each identity.

## Protecting your `OPENAI_API_KEY`

No doubt your `OPENAI_API_KEY` is an important secret that you do not want to share with the world. **Be sure to use either `drop-sudo` or `unprivileged-user` to ensure it stays secret!**

To underscore the importance of specifying either `drop-sudo` or `unprivileged-user` as the `safety-strategy` for `openai/codex-action`, we provide [an example](../examples/test-sandbox-protections.yml) of how **the combination of read-only access to the filesystem and `sudo` can be used to expose your `OPENAI_API_KEY`**. This often surprises developers, as many expect the combination of "read-only access" and no network to be a sufficient safeguard, but this is not the case in the presence of passwordless `sudo` (which is the default on GitHub-hosted runners). Notably, Linux's [procfs](https://en.wikipedia.org/wiki/Procfs) makes a considerable amount of information available via file-read operations to a user with appropriate privileges.

In the unfortunate event that your API key has leaked, see [this article](https://help.openai.com/en/articles/9047852-how-can-i-delete-my-api-key) that explains how to delete/revoke an API key using the [OpenAI Platform's API keys page](https://platform.openai.com/api-keys).

## Recommendation: run `openai/codex-action` as the last step in a job

Particularly if you run Codex with loose permissions, there are no guarantees what the state of the host is when the `openai/codex-action` completes. For example:

- Codex could have spawned processes that are still running after Codex exits.
- Codex could have overwritten the source code of other actions on the host, such as `actions/github-script`.
- Codex could have written to key configuration files, such as those in your `.git/hooks` folder, with the expectation that privileged processes may run later in the workflow that exercise them.

As shown in the example in the [`README`](../README.md), it is possible to take the output of the `openai/codex-action` and then pass it along to a new job within the workflow.
