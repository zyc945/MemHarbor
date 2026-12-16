# 发布快照与升级

GitHub 是规范源。R2 的 schema 3 使用 `_blobs/<git-blob-sha>` 保存内容，`_snapshots/<uuid>.json` 保存不可变索引与元数据，`_current.json` 是当前快照指针。发布失败不会清理旧快照；ETag 条件写阻止旧发布者覆盖已切换的新指针。Git 与 R2 之间仍非事务，持续并发或中断后可重试 reconcile。

## 普通同步与强制修复

Cron、通过验签且匹配仓库/分支的 push webhook、常规写入后的发布使用 `reconcileIfChanged()`。只有指针和 Manifest 的结构、主题身份及 Git Commit 一致，且与最后读取的 Git HEAD 相同，才返回 `up_to_date`，不获取 Git Tree/Blob，也不创建快照或更新指针。指针/Manifest 缺失、损坏或版本不匹配时仍执行完整发布；GitHub 和存储请求失败会报错，不会当作同步成功。

新的 Worker 实例仍检查 GitHub 仓库为私有；默认无变化检查需要 2 次 GitHub GET（仓库属性、HEAD）和 2 次 R2 GET（指针、Manifest），R2 PUT 为 0。同实例可复用私有仓库检查结果。启用正文搜索时，Cron 保留独立索引补建/修复，可能产生额外读写。业务写入自身的 Git 快照读取不属于发布快路径。

快路径不逐个验证 Blob。读取时可发现 Blob 缺失或 SHA 元数据不符；正文被损坏但 SHA 元数据保持不变时，仍需完整修复才能发现。管理员使用写令牌调用 `POST /api/v1/admin/reconcile`，请求体 `{"all":true}`，无论 HEAD 是否变化都会全量校验和修复；按 topic 修复同样保留完整快照发布。此优化不改变 Git/R2 数据格式，也不解决首次大规模导入或有变化时的全量发布成本。

## 现有 schema 3 的增量升级

本轮不更改基础发布格式或协议，原数据与默认请求免迁移。正文索引默认关闭，启用后在 `_search/v2/<git_commit>.json` 独立构建；原始快照先发布，旁路失败不改变 published。WRITE-only `POST /api/v1/admin/search-index` 的 `{}` 请求可补建调用时固定的快照，不修改 Git 或基础指针；旧 reconcile 入口不变。普通读取不构建索引，增强查询遇到未就绪/损坏索引明确报错，不返回假空结果。在线 GC 见下文“保留期垃圾回收”。

已使用 v1 正文索引的部署升级后补建 v2，并确认维护响应 index_version=2；v1 对象保留。v2 增加完整性校验并修复列表围栏解析，旧正文游标需要重新分页，元数据游标保持兼容。回滚后，若当前提交仅有 v2 索引，由旧版按其规则补建 v1，不回退 Git 或基础指针。关闭正文检索的部署无需构建索引。

Webhook 缺省沿用既有 secret，Cron 仅在明确选择后配置。兼容升级与回滚只涉及应用及新增配置，保留最新数据；不能照搬下方针对 schema 1/2 的旧迁移步骤去重建、覆盖或回退现有 schema 3 服务。详见[分层使用与升级](TIERS-USAGE.md)。

## 从 schema 1/2 升级

1. 确认 Git 文件已满足 UUID/path 格式；旧路径 ID 先按 [迁移指南](IDENTITY_MIGRATION.md) 离线处理。
2. 部署新 Worker，使用写令牌调用 `POST /api/v1/admin/reconcile`，请求体 `{"all":true}`。此操作不修改 GitHub。
3. 确认 published 为 true，再检查 list、search、load_context。旧索引存在但没有新指针时，读取返回 PUBLISH_ERROR，故安排短暂维护窗口。
4. 旧路径对象不影响新版本读取。不要直接回滚旧 Worker：旧版索引可能已过期，需配套重建其服务数据。

## 保留与容量

旧清单和 blob 不自动删除，以保护并发读和已发出的分页游标。删除记忆只从当前快照及 Git 当前分支移除，Git 历史、旧 R2 快照仍可能包含内容；持有旧游标且有读权限的客户端仍能分页旧索引。不要把删除操作当作物理擦除。

## 保留期垃圾回收

写令牌调用 `POST /api/v1/admin/gc`，请求体 `{}`（默认保留 7 天）或 `{"retain_days": n}`（2–3650）。它保留当前快照、保留期内的全部快照及其引用的 blob 和当前提交的正文索引，只删除上传时间早于保留期、且不被这些快照引用的 `_snapshots/`、`_blobs/`、`_search/` 对象。保留期内有无法读取的快照时，本次不删除任何 blob。不改 Git，也不需要停写。

与并发发布的配合：发布时复用的 blob 若上传超过 1 天会重新写入，因此正在准备的快照只引用 1 天内上传的 blob，而 GC 的截止时间至少早 2 天，不会删掉它们。代价是活跃仓库每天最多把复用的 blob 重写一次。

游标绑定快照；快照被回收后，旧游标返回快照不可用，客户端从第一页重新查询。删除的记忆正文在保留期过后才从 R2 消失；Git 历史和备份需另行处理。不要配置会删除当前引用 blob 的桶级生命周期规则。

## 无效主题与完整修复

单个主题不再阻塞整库发布：规范文件名位于根目录或不合规目录、缺少 CONTEXT、YAML/身份无效、UUID 重复、NFC 冲突、非普通文件、超限、非 UTF-8 或含 NUL 时，该主题（或该文件）被跳过，记录在快照的 `skipped` 中，reconcile 返回 `skipped`，列表和搜索返回 `skipped_topics` 计数，日志只记录数量。创建或移动到被跳过的目录仍会冲突。

普通发布用 HEAD 元数据判断 blob 是否可复用，不再读取全文；`POST /api/v1/admin/reconcile` 的 `{"all":true}` 和按 topic 修复会重新读取并核对 blob 内容。push webhook 验签后返回 202，在后台执行 `reconcileIfChanged()`；没有执行上下文（如单元测试）时同步执行。

缓存避免每次变更重复下载全部文件，但仍遍历完整 Git tree、验证文件并生成完整清单。冷启动所需外部请求随不同 blob 数量增长，R2 请求和内存也随仓库增长。较大导入需要评估 [Workers 限额](https://developers.cloudflare.com/workers/platform/limits/)；Free 的外部子请求额度可能不足，Paid 也不代表无限容量。当前不支持超大仓库或分批导入。

## 部署配置

仓库中的 wrangler.jsonc 仅包含占位值。复制为被 Git 忽略的 wrangler.local.jsonc 后填写实际部署配置；所有 secret/deploy 命令使用 `--config wrangler.local.jsonc`。

也可以将配置保存在仓库之外，使用 `--config /absolute/path/wrangler.production.json`；此时 `main` 应为源入口的绝对路径，因为相对路径基于配置文件位置解析。令牌只放 Worker secrets 或外部安全环境。

本次清理只移除当前版本中的个人部署标识，不重写历史提交。开源前如需清理旧历史，应另行审查并规划迁移；不要把当前文件脱敏视为历史已清除。
