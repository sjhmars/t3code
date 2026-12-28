# T1 每日上游同步

在 [T1_RULES.md](../../T1_RULES.md) 用中文维护需要保留的功能。允许 AI 适配重构。新增功能时也建议补充自动化测试。[t1-protection.json](./t1-protection.json) 仅列出回归测试和必须运行的 Git 测试用例。

## 启用

1. 在 [Sync T3 upstream](https://github.com/sjhmars/t3code/actions/workflows/sync-t3-upstream.yml) 选 main，手动运行 dry-run。默认不写入仓库，也不发送代码。每天按北京时间 03:17 调度，实际启动时间可能延后。
2. 在 [Environments](https://github.com/sjhmars/t3code/settings/environments) 创建 `t1-sync-ai` 环境，限制部署分支为 main。把专用密钥放在该环境的 `DEEPSEEK_API_KEY` Secret。
3. 确认允许向 DeepSeek 发送冲突代码及诊断后，在 [Actions Variables](https://github.com/sjhmars/t3code/settings/variables/actions) 设置 `T1_SYNC_AI_ENABLED=true`。手动选择 dry-run 并同时勾选 allow_dry_ai 和 probe 可用合成代码测试一次。仅勾选 allow_dry_ai 会使用真实冲突，可能计费。定时预演不调用模型。
4. 仓库变量 `T1_SYNC_MODE` 默认 dry-run。review 模式将验证通过的更新推到审核分支并创建草稿 PR，需要在 [Actions 设置](https://github.com/sjhmars/t3code/settings/actions) 允许创建 PR。auto 模式在验证通过后直接快进 main，涉及权限、依赖、测试、执行脚本、疑似恢复遥测或后台抓取等敏感修改仍走审核。手动模式只能降低权限。off 暂停后续同步，必要时另行取消正在运行的任务。

## AI 如何工作

- 固定 fork、上次同步标记和官方 main 的提交。先做 Git 三方合并。上游工作流不导入，上游不能改写规则、同步脚本和进度标记。无冲突且验证通过时不调用模型。
- 每个文件按顺序分批处理，每批最多 4 个冲突块，包含规则、相对路径、三方冲突和相邻上下文。删除或新增冲突可能包含整个文件。只根据输出替换指定冲突块，不执行模型命令。凭据特征过滤不能保证检出所有机密，请勿在仓库中提交密钥。
- 每批首次请求后最多再调用 5 次。空白、非法 JSON、截断、字段或数量不符时，带上具体原因要求重答。多块连续两次响应格式错误后逐块请求，拆分也占用本批剩余次数。修复请求同样最多纠错 5 次。人工判断、安全检查失败、HTTP 错误、网络故障、预算不足直接停止。日志显示文件、块位置、预期数量及可识别的实际数量，不记录原始回答。
- 初次合并任务将通过校验的回答加密保存到 GitHub Actions 缓存，失败时也尝试保存。相同 fork 提交和密钥下按文件路径及冲突内容匹配，命中后再次校验，继续完整构建和测试。缓存被清除、工作被取消或超过任务时限时，可能需要重新请求。预演探针和后续编译修复不使用该缓存。
- 模型固定为 `deepseek-flash`。可选仓库变量 `T1_SYNC_BUDGET_CNY` 默认每次运行 5 元。根据 [DeepSeek 官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 按输入 2 元、输出 8 元每百万 token 保守预估。每次调用前预留输入和最大输出费用，调用后按用量累计。估算不等同于平台账单硬上限。格式纠错会累计费用。每次运行独立计算预算，重新请求会再次计费。每次请求限时 120 秒，AI 任务限时 25 分钟，单份请求数据上限 240000 字节。
- [可复用的验证流程](../../workflows/t1-sync-round.yml) 无独立定时器。每轮在无模型密钥和发布权限的独立任务中重建候选，安装锁定依赖，编译桌面端，执行 T1 专项测试、国际化和变更检查。编译或测试失败后可向模型发送筛选后的日志和本次变更中的相关源码，每轮只允许精确替换一处，最多追加三轮完整验证。失败的候选补丁保留 5 天，含源码，请勿未经核对直接应用。
- 不能确定的合并、二进制冲突、测试文件冲突、无法定位的故障、超预算、超出传输限制或验证失败时，查看运行摘要和日志。主分支与进度标记保持原样。发布任务用原始受信版本重新生成候选，核对已测试的 Git 树和远端 main，禁止强制推送。回滚时同时撤销代码和同步标记。

本地离线测试使用 `node --test .github/scripts/t1-sync/sync.test.mjs`。
