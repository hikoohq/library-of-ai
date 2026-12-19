简体中文 | [English](./README_EN.md)

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/library-of-ai/releases/latest)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-green)](./LICENSE)

# 友AI之馆 · Library of AI — 开放工作区与 Git Worktree

友AI之馆管理 Hikoo 工作区中的现有仓库和本地文件。它可以在 Hikoo 主应用中使用，也提供独立桌面窗口。

## 核心能力

- 用开放工作区元数据登记现有目录与仓库，保留原有文件位置。
- 通过 Git 分支与 Worktree 隔离并行任务。在文件系统支持时用写时复制加快准备，并可配置沙箱的写入范围。
- 浏览和编辑工作区文件树，将可移除文件移入回收站。
- 工作区清理前先检查目标，拦截涉及活跃会话或含未提交改动的 Worktree。
- 导出选定工作区内容，默认排除工作区内的 Harness 数据目录、本地浏览器数据以及指向工作区外的链接，并可另设排除规则。

## 下载安装

友AI之馆独立窗口安装包在本仓发布。请从 [Library of AI Releases](https://github.com/hikoohq/library-of-ai/releases/latest) 选择适合系统与架构的 `Library-of-AI-` 安装包。

在 Hikoo 内使用时，请从 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases/latest) 选择对应的 `Hikoo-` 主应用安装包。

## 从源码构建

使用 Git、Node.js 22.12 或更新版本与 pnpm 10.31.0。从本仓根目录开始。

1. 在相邻目录检出底座，以 `vortex.ref` 指定的提交为准。已有相邻副本时跳过克隆。

   ```sh
   git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai
   git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"
   ```

2. 在相邻的 `vortex-of-ai` 目录安装依赖并构建底座。

   ```sh
   (cd ../vortex-of-ai && pnpm install --frozen-lockfile && pnpm run build)
   ```

3. 在本仓安装依赖并构建插件与界面产物。

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

运行 `pnpm run verify` 检查仓库健康、类型与依赖边界，并执行测试。

单独运行时可用 `pnpm run build` 构建插件、`pnpm run typecheck` 检查类型、`pnpm run test` 运行测试，或用 `pnpm run check:boundaries` 检查依赖边界。

## 相关仓库与许可

- [Hikoo 主仓](https://github.com/hikoohq/hikoo) 提供产品总览与主应用安装包。
- [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) 提供桌面基座与插件运行时。
- 本仓采用 [AGPL-3.0-only](./LICENSE) 许可。
