# 友AI之馆 · Library of AI

Hikoo 工作区插件。依赖 AI之卷的开放格式和 AI之座的活动会话能力，单独开窗，不搬动原始项目。

## 下载安装

友AI之馆（Library of AI）既内置于 **Hikoo** 主应用，也提供独立桌面应用安装包（`Library-of-AI-*`），请前往 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases) 或 [Hikoo 官网下载页](https://hikoohq.com/download) 下载（macOS / Windows / Linux）。

> 所有 6 款 Hikoo 桌面应用均统一由 [`hikoohq/hikoo`](https://github.com/hikoohq/hikoo/releases) 发版，本仓不单独重复上传安装包。

```text
src/
├─ workspaces.ts  登记、修改、清理和能力调用
├─ git.ts         Git 分支、worktree 与改动检查
├─ export.ts      选中内容、链接与敏感目录过滤
└─ plugin.ts      workspaces 能力与调用权限
ui/              AI的织者列表/详情及表单抽屉
```

所有方法通过宿主、插件或本插件窗口调用。ID 使用开放规范的小写资源 ID，目录由宿主选择器提供。

| 方法 | 参数 |
| --- | --- |
| `workspaces.list` | `{}` |
| `workspaces.get` | `{workspaceId}` |
| `workspaces.create` | `{id?, name, rootPath, repos}` |
| `workspaces.update` | `{workspaceId, name?, repos?}` |
| `branches.create` | `{workspaceId, repoId, name, from?}` |
| `worktrees.create` | `{workspaceId, memberId, repoId, branch}`（已存在的本地分支） |
| `worktrees.list` | `{workspaceId}` |
| `worktrees.remove` | `{workspaceId, memberId, repoId}` |
| `workspaces.export` | `{workspaceId, selections, destination}`（相对路径数组、已存在的绝对目标目录） |
| `workspaces.cleanup` | `{workspaceId}` |

清理和删除 worktree 拒绝活动成员或任何 Git 改动（包含未跟踪文件），在错误详情中给出清单。删除用 Git 正常执行，不强制删除。清理保留原始仓库、根目录文档及其他文件。

`workspaces.get` 同时返回 `activeSessions` 和含 `changes` 的 `worktrees`；页面先列出阻挡项，后台在实际清理时重新检查。

导出不覆盖目标文件，不保留外部链接；内部链接复制内容，循环链接跳过。成员 Harness 目录和当前开放目录中的浏览器资料始终排除。工作区目录中的特殊文件或不安全的目标目录会报错。

开发：`pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm build`、`pnpm test`、`pnpm check:boundaries`。实际 Git/文件测试在本仓 `.tmp` 创建并回收自己的目录。签名发行：`pnpm pack:release -- --key <Ed25519-private.pem> --out <output>`；私钥不可提交。
