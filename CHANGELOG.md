# codex-action Changelog

## [v1.16](https://github.com/openai/codex-action/tree/v1.16) (2026-12-18)

- [#212](https://github.com/openai/codex-action/pull/212) renames the Marketplace listing to OpenAI Codex GitHub Action and updates its description and branding.

## [v1.15](https://github.com/openai/codex-action/tree/v1.15) (2026-12-07)

- [#201](https://github.com/openai/codex-action/pull/201) and [#202](https://github.com/openai/codex-action/pull/202) add [GitHub Actions OIDC](./README.md#github-actions-oidc) support so workflows can authenticate to OpenAI without storing an API key.
- [#197](https://github.com/openai/codex-action/pull/197) and [#198](https://github.com/openai/codex-action/pull/198) remove GitHub OIDC credentials from the Codex process environment and use the runner’s Node.js and npm in jobs with `id-token: write`. Node.js 24 is recommended.
- [#199](https://github.com/openai/codex-action/pull/199) reject new credentials and endpoint overrides when reusing a Responses API proxy. Omit authentication inputs and `responses-api-endpoint` on subsequent calls in the same job.
- [#200](https://github.com/openai/codex-action/pull/200) report proxy startup failures as soon as the proxy exits.

## [v1.14](https://github.com/openai/codex-action/tree/v1.14) (2026-11-16)

- [#192](https://github.com/openai/codex-action/pull/192) fix Linux `drop-sudo` socket ACL verification and preserve the runner environment with `sudo-rs` on Ubuntu 26.04.
- [#187](https://github.com/openai/codex-action/pull/187) prevent Codex output from being interpreted as GitHub Actions workflow commands.
- [#186](https://github.com/openai/codex-action/pull/186) preserve `TMPDIR` when dropping sudo privileges on Linux.
- [#184](https://github.com/openai/codex-action/pull/184) preserve UTF-8 characters split across subprocess output chunks, including non-ASCII executable paths.

## [v1.13](https://github.com/openai/codex-action/tree/v1.13) (2026-10-05)

- [#183](https://github.com/openai/codex-action/pull/183) preserve system service access when restricting runner sockets under Linux `drop-sudo`.
- Bound output draining to five seconds after Codex exits so descendants retaining log streams cannot keep the action open.
- Linux `drop-sudo` now requires `setfacl` (the `acl` package) and ACL support on `/run`.

## [v1.12](https://github.com/openai/codex-action/tree/v1.12) (2026-08-20)

- Strengthen Linux runner privilege isolation and Responses API proxy credential handling.
- Reject Codex arguments and configuration overrides that conflict with protected execution settings.
- Require unprivileged user namespaces for Linux `drop-sudo`; run the action after steps that need `sudo`, Docker, or privileged service sockets.
- Document runner requirements, permission-profile behavior, and trusted configuration boundaries.

## [v1.11](https://github.com/openai/codex-action/tree/v1.11) (2026-07-04)

- [#116](https://github.com/openai/codex-action/pull/116) keep the permission profile helper backward compatible

## [v1.10](https://github.com/openai/codex-action/tree/v1.10) (2026-07-02)

- [#113](https://github.com/openai/codex-action/pull/113) add Codex permission profile support

## [v1.9](https://github.com/openai/codex-action/tree/v1.9) (2026-06-22)

- [#85](https://github.com/openai/codex-action/pull/85) update the internal `setup-node` pin to `v6.3.0`

## [v1.8](https://github.com/openai/codex-action/tree/v1.8) (2026-04-29)

- [#91](https://github.com/openai/codex-action/pull/91) tighten what bots are allowed

## [v1.7](https://github.com/openai/codex-action/tree/v1.7) (2026-04-24)

- [#89](https://github.com/openai/codex-action/pull/89) restrict bot permission bypass

## [v1.6](https://github.com/openai/codex-action/tree/v1.6) (2026-03-16)

- [#77](https://github.com/openai/codex-action/pull/77) enable GitHub-hosted Linux bubblewrap support

## [v1.5](https://github.com/openai/codex-action/tree/v1.5) (2026-03-16)

- [#74](https://github.com/openai/codex-action/pull/74) harden shell interpolation in action workflows

## [v1.4](https://github.com/openai/codex-action/tree/v1.4) (2025-11-19)

- [#58](https://github.com/openai/codex-action/pull/58) revert #56 and use the latest stable version of Codex CLI again

## [v1.3](https://github.com/openai/codex-action/tree/v1.3) (2025-11-19)

- [#56](https://github.com/openai/codex-action/pull/56) temporarily set the default version of Codex CLI to `0.58.0`

## [v1.2](https://github.com/openai/codex-action/tree/v1.2) (2025-11-07)

- [#52](https://github.com/openai/codex-action/pull/52) add `baseUrl` to `Octokit` constructor, if appropriate, for GHE

## [v1.1](https://github.com/openai/codex-action/tree/v1.1) (2025-11-05)

- [#47](https://github.com/openai/codex-action/pull/47) added support for Azure via the new `responses-api-endpoint` parameter
- [#36](https://github.com/openai/codex-action/pull/36) added `effort` parameter
- [#45](https://github.com/openai/codex-action/pull/45) pin the commit hash of the `actions/setup-node` action used by `openai/codex-action`

## [v1.0](https://github.com/openai/codex-action/tree/v1.0) (2025-10-06)

- Initial release (OpenAI DevDay 2025!)
