# T1 每日上游同步

[Sync T3 upstream](https://github.com/sjhmars/t3code/actions/workflows/sync-t3-upstream.yml) 每天按北京时间 03:17 调度，实际执行时间可能延后。仅接受本仓库 main 的定时和手动运行。默认只预演，无需密钥。

## 启用顺序

1. 在 [Actions](https://github.com/sjhmars/t3code/actions/workflows/sync-t3-upstream.yml) 手动选 `main`、`dry-run`，不勾选两项开关。检查运行摘要中的上游版本、阻塞路径和需审核的变更。预演遇到冲突会给出警告，绿色不代表已经同步。
2. 在 [Environments](https://github.com/sjhmars/t3code/settings/environments) 创建 `t1-sync-ai`，限制部署分支为 `main`，在此环境的 Secrets 中添加专用的 `DEEPSEEK_API_KEY`。避免在仓库变量、源码和日志中填写密钥。
3. 在 [Actions Variables](https://github.com/sjhmars/t3code/settings/variables/actions) 添加仓库变量 `T1_SYNC_AI_ENABLED=true`。模型默认用 `deepseek-flash`，可省略 `T1_SYNC_MODEL`。如需测试密钥，手动选 `dry-run`，同时勾选 `allow_dry_ai` 和 `probe`。只发送一条虚构文案，产生一次 API 调用。只勾选前者时允许预演请求实际的合规片段。
4. 需要写入时，在 [Actions General](https://github.com/sjhmars/t3code/settings/actions) 允许 GitHub Actions 创建拉取请求，确认仓库规则允许工作流推送审核分支。将仓库变量 `T1_SYNC_MODE` 设为 `review`，手动运行也选 `review`，先检查草稿 PR。默认使用 GitHub 内置令牌，无需 PAT。创建 PR 失败时摘要会给出对比分支链接。
5. 核对至少两轮实际更新后，再考虑 `T1_SYNC_MODE=auto`。只有低风险且测试通过的完整候选才能直接快进 main，受分支保护限制时会停止。敏感或大批量变更只创建草稿 PR。手动选择只能降低权限。改为 `off` 暂停后续同步，紧急情况下另行取消运行中的任务。

## 工作方式与边界

- 固定本次 fork 和官方提交，从 `.github/t3-upstream-revision` 指向的共同内容版本做逐文件三方比较。忽略上游工作流，禁止上游覆盖本目录或进度标记。普通文件使用 Git 合并，翻译按消息 ID 合并，对已删除的遥测搜索项及连接追踪文案执行精确保护。
- [保护清单](./t1-protection.json) 检查 T1 标识与共存、禁用后台抓取和产品遥测、DSH 隔离、Connect 和会话导入等关键文件、接入点与测试。新增定制时一同维护清单和相应行为测试。静态规则无法证明所有业务语义。
- AI 默认关闭。开启后仅当无其他阻塞项且符合要求时，才向 DeepSeek 发送冲突前后的短英文 UI 文案或搜索词。每轮至多 3 次，单条每侧至多 140 字符。模型只能选择已有文案、关键词顺序或转人工。拒绝代码、未知字段和截断回复。请求失败会停止，重跑可能再次计费。
- 校验任务无发布令牌和模型密钥。候选必须通过固定依赖安装、T1 专项测试、国际化及变更检查。发布任务从可信 main 重新计算并核对同一 Git 树，仅推送单父提交，不强推。草稿 PR 合并前重新核对 main 是否变化，过期时重跑。关闭过的同一候选不会自动重建 PR。
- 未解决的源码冲突、修改与删除冲突、强制保护失败等会阻止整批写入，保留原进度标记。先在独立分支人工处理摘要列出的冲突并验证，确保完整吸收目标版本后将代码与对应上游 SHA 一起合入。切勿只改进度标记。回滚时用普通反向提交同时撤销代码和标记。

离线检查可在仓库根目录执行 `node --test .github/scripts/t1-sync/sync.test.mjs`。测试使用临时 Git 仓库和模拟响应，不访问模型服务。
