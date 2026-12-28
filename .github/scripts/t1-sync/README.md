# T1 每日同步

[Sync T3 upstream](../../workflows/sync-t3-upstream.yml) 仅在 sjhmars/t3code 的 main 上运行。每天北京时间 03:17 调度，GitHub 可能延后启动。无更新时跳过 Harness、构建和付费调用。保留 [功能规则](../../T1_RULES.md)、上次同步标记、翻译合并与工作流排除。上游修改已移除的 FeatureUsage.ts 时保留删除。

## 上线

当前版本在 sync.mjs 中将模式上限锁在 dry-run。通过下列验证后才可另行放开。仓库变量 T1_SYNC_MODE 支持 off、dry-run、review、auto，手动运行只能降低权限。off 不影响已经启动的任务。

1. 保留仅限 main 的环境 t1-sync-ai，环境密钥 DEEPSEEK_API_KEY，仓库变量 T1_SYNC_AI_ENABLED=true。默认模型 deepseek-flash。不要将密钥写到仓库或缓存中。
2. 先在 main 选择 dry-run，同时勾选 allow_dry_ai 和 probe。只验证合成文件的跨文件编辑和会话续接。
3. 真实预演选择 dry-run，只勾选 allow_dry_ai。模型工具可读取筛选后的仓库源码、三方冲突信息和诊断，相关内容可能发往 DeepSeek。未授权的预演不调用模型。探针和预演都不会推送。需要复现上一次上游版本时，手动 dry-run 可在 replay_upstream 中填写上游 main 历史中的完整 40 位提交号。留空选择最新上游。回放不支持定时、探针或发布。受保护的冲突会在 plan 日志列出并使运行失败。
4. 验证发布演练、构建、功能检查及只读复核通过后，先开放 review，再根据结果启用 auto。敏感变化和额外关联文件改动仍走草稿 PR。必须允许 Actions 创建 PR。运行过程中 main 前进时停止，禁止强推。回退先置 off 并取消正在执行的作业，然后撤销改造提交。若要撤销已经发布的同步，请同时撤销同步标记。

## 运行机制

- [官方 Headless](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) 及语法工具单独锁版本。缓存 npm 包，恢复后仍按 lock 校验安装。验证任务单独缓存 pnpm store。禁止缓存 API Key、DSH_HOME 和会话事件。
- 工作者在无外网 Docker 容器内运行。只允许回环网关通过挂载的临时套接字转发 DeepSeek Messages 请求。真实密钥保留在宿主进程。工作区没有 .git、项目依赖或发布令牌。冲突输入、测试输出和仓库内容都视为不可信。只允许编辑已有业务文件，受保护文件、未决冲突和未经授权的删除会被拒绝。凭据特征检测不能保证识别所有敏感数据。
- 每次运行 T1_SYNC_BUDGET_CNY 默认 5 元。按 [官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 的高峰费率估算，每百万 token 普通输入和缓存写入按 2 元、命中缓存按 0.04 元、输出按 8 元。请求前按未命中保守预留，流结束按返回的用量累计。仅对 429、502、503、504 响应最多重试两次，认证或计量失败即停止。合并与修复最多使用预算的 85%，其余留给复核。费用不可核算时停止。估算不等于服务商硬限额，重跑会重新计费。
- 同一任务内续接会话，允许一次修改多个关联文件，先用 Babel 和 TypeScript 定位语法和状态自引用错误。外部验证失败时新任务继承文件差异和过滤后的诊断，最多追加五轮修复。每次模型运行有独立超时。只传递有摘要校验的候选文件修改，不传递原始会话。
- 锁定版本的 oxfmt 在生成候选版本前仅格式化 Agent 修改的文件。独立无密钥、无写权限的验证任务先安装 Linux 桌面构建依赖并检查 libsecret，再运行桌面构建、[专项测试](./t1-protection.json)、国际化及变更检查。通过后在新只读会话中复核测试报告和最多 100 个重点差异，较长差异会截断。复核不能替代手机真机、外部登录和 Windows 安装验收。发布前重新计算 Git 树并核对已测试、已复核的版本。
- 查看运行摘要及失败阶段。验证失败的候选补丁和用于跨任务传递的源码改动保留五天，可能包含仓库源码。不要直接执行未验证补丁。离线测试使用 `node --test .github/scripts/t1-sync/sync.test.mjs`。
