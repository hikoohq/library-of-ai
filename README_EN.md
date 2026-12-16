[简体中文](./README.md) | English

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-green)](./LICENSE)

# Library of AI — Open Workspaces and Git Worktrees

Library of AI manages existing repositories and local files in Hikoo workspaces. It runs inside Hikoo or in a standalone desktop window.

## Key Capabilities

- Register existing directories and repositories with open workspace metadata while keeping the files in place.
- Isolate parallel tasks with Git branches and worktrees. Use copy-on-write where the filesystem supports it and configure the sandbox's writable paths.
- Browse and edit the workspace tree and move eligible files to the trash.
- Inspect cleanup targets and block unsafe removal involving active sessions or worktrees with uncommitted changes.
- Export selected workspace content while excluding the workspace's Harness data directory, local browser data, and links outside the workspace by default. Additional exclusion rules can be configured.

## Download & Install

Choose the installer for your operating system and architecture on [Hikoo Releases](https://github.com/hikoohq/hikoo/releases) or the [Hikoo download page](https://hikoohq.com/download). Choose an installer beginning with `Library-of-AI-` for the standalone window, or the `Hikoo-` installer to use it inside Hikoo.

All six desktop apps are released through `hikoohq/hikoo`. This repository hosts the plugin source.

## Build from Source

Use Git, Node.js 22.12 or later, and pnpm 10.31.0. Start from this repository's root.

1. Check out the foundation next to this repository at the commit specified by `vortex.ref`. Skip cloning if the sibling checkout already exists.

   ```sh
   git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai
   git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"
   ```

2. Install dependencies and build the foundation in the sibling `vortex-of-ai` directory.

   ```sh
   (cd ../vortex-of-ai && pnpm install --frozen-lockfile && pnpm run build)
   ```

3. Install dependencies and build the plugin and its UI assets in this repository.

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

Run `pnpm run verify` for repository health, type and dependency boundary checks, and tests.

To run a step separately, use `pnpm run build` to build the plugin, `pnpm run typecheck` for type checking, `pnpm run test` for tests, or `pnpm run check:boundaries` for dependency boundary checks.

## Related Repositories & License

- [Hikoo](https://github.com/hikoohq/hikoo) hosts the product overview and desktop releases.
- [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) supplies the desktop foundation and plugin runtime.
- This repository is licensed under [AGPL-3.0-only](./LICENSE).
