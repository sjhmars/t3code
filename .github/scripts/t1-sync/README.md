# T1 每日同步

在 sjhmars/t3code 的 main 上每天北京时间 03:17 调度。GitHub 可能延后执行。入口为 [Sync T3 upstream](../../workflows/sync-t3-upstream.yml)，无需运行本地 T1。

## 使用

- 仓库变量 `T1_SYNC_MODE` 支持 `off`、`dry-run`、`review`、`auto`。缺失或无效时默认预演。手动运行只能降低配置允许的权限。切换为 off 不会取消已启动的任务。
- 允许 AI 时，设置仓库变量 `T1_SYNC_AI_ENABLED=true`，将 `DEEPSEEK_API_KEY` 放到限 main 的 `t1-sync-ai` 环境中。沿用官方 DSH Headless 和 deepseek-flash。定时任务只在 review、auto 且开启 AI 时允许付费请求。没有更新时不安装依赖，不调用模型。
- 手动预演选择 dry-run，勾选 allow_dry_ai 才允许使用模型。可用 replay_upstream 指定上游 main 历史中的完整提交号。probe 只运行合成文件编辑和会话续接，需要 dry-run 和 allow_dry_ai，不能和回放一起使用。
- review 发布到独立分支并创建草稿 PR。auto 对普通改动直推 main，敏感路径、测试文件删除、额外业务文件等仍进入草稿 PR。需要允许 GitHub Actions 创建 PR。主分支前进时停止，禁止强推。预演永远不发布。
- `T1_SYNC_BUDGET_CNY` 默认 10 元，按已返回的 API 用量和对应时间段的 Flash 单价累计估算，超过即终止。最后一次请求可能超出限额。实际扣费以平台为准。重新启动工作流会重新计费。

## 两个任务

1. **sync** 在有更新时固定上游提交，按上次同步标记执行 Git 三方合并，保留本仓库的工作流、同步脚本和 [T1 规则](../../T1_RULES.md)。没有冲突时先直接验证。有冲突或验证失败才启动 DSH。它能查看完整 Git 历史、修改关联源码与测试，在安装了项目依赖的工作区自行运行命令。每次外部验证在干净的独立副本中运行桌面构建、T1 专项测试、翻译检查和 check:changed。失败时同一会话读取 /context/verify.log 的原始输出，继续修复。重复提交同一个失败版本时停止。没有固定 AI 请求次数或修复轮次，整个任务最长 6 小时。
2. **publish** 在另一台运行机上用自己的索引应用补丁，核对已测 Git tree、锁定的上游版本、控制文件和远端 main。该节点独占写权限，不运行候选项目代码，也不接收 DeepSeek 密钥。

安装和独立验证容器可联网解析软件包，没有密钥或模型通道。模型进程在无外网容器中通过临时网关调用 DeepSeek，能读取项目和测试日志，相关内容可能发给模型。独立测试容器没有模型通道和仓库凭据。跨任务只上传已验证的补丁，保留 5 天。工作区和会话随本次运行结束而清理。

## 验证

本地执行 `node --test .github/scripts/t1-sync/sync.test.mjs` 可使用临时 Git 仓库和模拟 API 测试合并、修复、预算、发布及拒绝路径，不调用付费服务。实际云端预演还覆盖 Docker、依赖安装和官方 DSH。
