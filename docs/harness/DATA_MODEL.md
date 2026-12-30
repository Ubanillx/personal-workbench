# 数据架构

> 账号密码 + 多组织改造（`009`/`010`）已在本分支生效：新增 `organizations` 与 `organization_join_requests`，
> `users` 重建（用户名/邮箱/密码哈希/组织归属/强制改密），`task_comments` 与 `notifications` 重建（角色与事件类型的 CHECK 放开），
> 五张业务表补 `NOT NULL org_id`，`access_tokens` 已删除。设计和决策见 `ACCOUNTS_AND_ORGS.md`。
>
> 多组织升级（P1/P2，迁移 `033` / `034`）：新增 `organization_memberships`（从 `users.org_id` 回填，含 `ended_at` 历史）、
> `access_sessions.active_org_id`、`order_team_members.org_id`。**P2 起会话按成员表解析当前组织与角色**，
> 组织加入/移出/归档/改角色与批量导入双写成员表；`users.org_id / users.role` 过渡期保留供旧查询使用，
> 等成员管理界面落地后再由后续迁移删除。设计见 `MULTI_ORG_MEMBERSHIP.md`。

## 存储位置

| 路径                                               | 内容                                       | 是否纳入备份                                           |
| -------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------ |
| `data/workbench.sqlite`                            | **正式数据库**（单文件 SQLite，约 332 KB） | ✅ 手动/自动备份                                       |
| `data/backups/workbench-<ISO时间戳>.sqlite.bak`    | 正式库备份，保留最近 5 份                  | 自身即备份                                             |
| `data/uploads/reports/<reportId>/v<版本>.<ext>`    | **老式**周报正文（迁移脚本还没搬走的那些） | ❌ 无备份；D-46 起新正文只写 NAS，本机不再持有唯一副本 |
| `data/workbench.sqlite.before-migration-<ISO>.bak` | 应用新迁移前的自动快照                     | 由 `db/client.ts` 生成，不受 5 份裁剪约束              |

- 时间戳统一为 ISO-8601 UTC 字符串（`new Date().toISOString()`），主键统一 `randomUUID()`（TEXT）。
- 数据库路径由 `DATABASE_PATH` 决定，默认 `data/workbench.sqlite`。

## 表清单（32 张活表 + 34 个迁移）

### 身份、组织与认证（6）

| 表                           | 关键字段                                                                                                           | 说明                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `users`                      | `username` UNIQUE, `email` UNIQUE, `password_hash`, `role(admin/manager/member)`, `org_id`, `must_change_password` | 角色与归属受 CHECK 约束；管理员 `org_id` 为 NULL，其他人**必须**有组织    |
| `organization_memberships`   | `(user_id, org_id)`, `role(manager/member)`, `joined_at`, `ended_at`, `created_by`                                 | 一人多组织的成员关系；P2 起会话按它解析当前组织，移出/归档只写 `ended_at` |
| `organizations`              | `name` UNIQUE, `status(active/archived)`, `kind(department/leadership)`, `created_by`, `archived_at`               | 多组织主体；`kind=leadership` 的成员对订单全局只读；解散 = `archived`     |
| `organization_join_requests` | `kind(join/leave/invite)`, `user_id`, `org_id`, `status(pending/approved/rejected/cancelled)`, `decided_by`        | 入组/退组/被拉入台账；033 起唯一索引放宽为「每人每组织一条 pending」      |
| `access_sessions`            | `session_hash` UNIQUE, `expires_at`, `revoked_at`, `active_org_id`                                                 | 浏览器会话（cookie 值的 sha256），有效期 30 天；033 加当前组织列          |
| `api_tokens`                 | `token_hash` UNIQUE                                                                                                | ⚠️ 仅由 JSON 迁移代码写入，无路由读取（`DEBT-05`）                        |

> `access_tokens`（用户长期令牌）已在 `010` 迁移中删除：登录改为用户名 + 密码，会话仍走 `access_sessions`。

### 任务（7，个人维度由迁移 019 新增）

| 表                       | 关键字段                                                                                                                                                                              | 说明                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `tasks`                  | `org_id`, `status`, `priority`, `progress`, `owner_id`, `created_by`, `source`, `is_private`, `archived_at`, `wecom_fingerprint`, `order_key`, `order_factory`, `overdue_notified_at` | 主表，见下方状态机；`order_key = 合同号\|节点`，与 `order_factory` 一起按导入人唯一（订单导入去重）                 |
| `task_progress_logs`     | `task_id`, `content`, `progress_snapshot`                                                                                                                                             | 进度汇报流水（经 `task_id` 归属组织）                                                                               |
| `task_comments`          | `task_id`, `author_role(admin/manager/member)`, `content`, `edited_at`                                                                                                                | 评论；作者可编辑正文，`edited_at` 记录最后修改时间（迁移 020）                                                      |
| `task_events`            | `task_id`, `event_type`, `content`                                                                                                                                                    | 时间线（创建/改派/提交/通过/退回/归档/恢复/调整组织）                                                               |
| `task_dimensions`        | `id`, `user_id`, `name`, `rule_key`, `created_at`, `updated_at`                                                                                                                       | 个人维度，同一账号名称唯一（1-40 字符）；所有角色只管理本人的维度；`rule_key` 非空表示订单节点自动维度（唛头/验货） |
| `task_dimension_links`   | `(user_id, task_id, dimension_id)` 复合主键                                                                                                                                           | 一条任务可归入本人多个维度；复合外键 `(dimension_id,user_id)` 防止跨账号关联                                        |
| `personal_task_handling` | `(user_id,task_id)` 复合主键, `handled`, `updated_at`                                                                                                                                 | 本人已处理标记，同一账号跨维度共用；独立于任务进度与验收                                                            |
| `order_step_rules`       | `(user_id,name)` 唯一, `anchor(customer/factory/earliest)`, `lead_days`, `day_type(calendar/workday)`                                                                                 | 订单节点规则（迁移 022/023）；没有自定义规则时用代码里的默认「唛头/验货」                                           |

迁移 `019_personal_task_dimensions.sql` 只新增上述三张空表和索引，不回填、不复制、不改写历史任务。
删除维度级联删除该维度的关联，不删除任务或个人处理标记；删除任务/账号时对应关联和处理标记级联清理。
个人关联不是任务访问凭据：所有任务读取、筛选、统计及个人写操作仍先按当前组织与任务可见性鉴权，改派后旧关联不会恢复查看权。

迁移 `020_task_comment_edits.sql` 只给 `task_comments` 增加可空的 `edited_at`：编辑评论时只更新 `content` 与
`edited_at`，`created_at` 保持不变（时间线次序稳定）；未编辑的历史评论该列为 `NULL`，不回填。

迁移 `021_order_tracking.sql` 给 `tasks` 增加可空的 `order_key`（部分唯一索引：按 `created_by` 去重），
并给 `task_dimensions` 增加可空的 `rule_key`（节点名，如「唛头」/「验货」）。订单导入用它做幂等更新，
看板用它识别「订单节点卡」并只显示未来 7 天内到期的订单任务；手动任务两列均为 `NULL`，不受影响。

迁移 `022_order_step_rules.sql` 新增 `order_step_rules`：每个账号一份节点规则（节点名、基准交期、提前天数）。
导入规则文件时整体替换本人规则；没有自定义规则时使用代码里的默认「唛头 / 验货」。

迁移 `023_order_rule_day_type.sql` 给 `order_step_rules` 增加 `day_type`（默认 `calendar`，可设 `workday`）：
工作日模式只跳过周六、周日，不处理法定节假日。

迁移 `024_order_factory.sql` 给 `tasks` 增加可空的 `order_factory`（工厂名），并把订单去重索引改为
`(created_by, order_key, COALESCE(order_factory, ''))`：同一合同号下不同工厂各自生成唛头/验货任务。
历史订单任务该列为 `NULL`；重新导入时若工厂匹配，会补写该列并更新标题，而不是重复建任务。

迁移 `025_sales_order_tracking.sql` 只新增 6 张空表（订单头、节点、规则、事件、导入批次、跟单组），
不改动 `tasks` 等现有表；与旧「订单节点导入」的 `order_key` / `order_step_rules` 并行存在、互不影响。

迁移 `026_order_reminder_reads.sql` 新增 1 张表，只记录「谁点掉了哪个跟单提醒」。
迁移 `027_order_node_skip_events.sql` 重建 `order_node_events`，把审计动作扩到 `skip` / `restore`（节点不适用与恢复）。

迁移 `028_order_collaboration.sql` 给 `organizations` 增加 `kind`，并新增协作接收人、跨组织授权、协作申请 3 张表；
迁移 `029_order_collaboration_notifications.sql` 重建 `notifications`，增加 `order_id` 与 4 个跨组织协作事件类型。
迁移 `030_order_collaboration_settings.sql` 新增单例表 `order_collaboration_settings`（协作审核 / 接收人模式两个开关，
默认都开启），并把「同一订单 + 同一组织只能有一条待审批」改成「同一订单 + 同一申请人」，
让同组织的多个后来者都能各自申请并入。
迁移 `031_order_business_key_nullif.sql` 重建订单业务键唯一索引，把工厂合同号的空字符串视为缺失：
`(org_id, 客户合同号, COALESCE(NULLIF(工厂合同号, ''), 工厂, ''))`，与解析端的 `工厂合同号 || 工厂` 对齐。
迁移 `032_order_reminder_policies.sql` 新增提醒策略（按组织 + 节点）与推送去重两张表，重建 `order_node_rules`
（锚点扩到订单导入日 / 验货日期 / 上游节点完成日，增加 `anchor_node_code` 与 `day_type`），
并重建 `notifications` 增加 `order_due` / `order_overdue` 事件类型。
提醒（工厂交期 / 客户 ETD / 验货 / 船期 / 节点截止）仍按需查询订单与节点算出来，不写 `notifications`；
键由订单 + 类型 + 日期 + 当天组成，已读只压当天。开启推送的节点会另外写一条 `order_due` / `order_overdue`
通知用于实时弹窗，铃铛列表会过滤这些落库记录，避免同一条提醒出现两次。

迁移 `033_organization_memberships.sql`（多组织 P1/P2）新增 `organization_memberships` 并从 `users.org_id` 回填
（原 `manager` 保留 `manager`，其余 `member`；`joined_at` 取最近一次已通过的入组/拉入时间，缺失时用账号创建时间；
`ended_at` 为空的成员关系才参与当前组织解析）；给 `access_sessions` 增加可空的 `active_org_id`
（不加外键，失效组织由会话读取时回落）；把「每人一条 pending 申请」放宽为「每人每组织一条」。
迁移 `034_order_team_org.sql` 重建 `order_team_members`，增加 `NOT NULL org_id` 并按双方旧 `users.org_id` 回填
（销售员无组织时退回跟单员组织；允许跨组织关系按关系所在组织各存一行）。
P2 起 `sessionUser` 用成员表覆盖当前组织与角色（`POST /api/session/org` 切换），组织流程同时双写
`users.org_id/role` 与成员表；管理员仍固定「全部组织」视图。

### 销售跟单（13，迁移 025 / 026 / 028 / 030 / 032）

| 表                             | 关键字段                                                                                                                                | 说明                                                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sales_orders`                 | `org_id`, `customer_contract_no`, `item_no`, `factory_contract_no`, `factory_contract_due`, `customer_contract_etd`, `progress_percent` | 订单头：10 个订单信息字段 + 货号（选填）原样落库；业务唯一键 `(org_id, 客户合同号, COALESCE(NULLIF(工厂合同号, ''), 工厂, ''))`；货号用于关联样品表 |
| `order_nodes`                  | `order_id`, `node_code`, `status`, `assignee_id`, `due_date`, `completed_at`, `completed_by`, `remark`                                  | 27 个销售节点；041 停用产品部挂载位，旧节点与审计保留，新订单不再生成                                                                               |
| `order_node_rules`             | `org_id`, `node_code`, `anchor`, `lead_days`, `anchor_node_code`, `day_type`, `dependency_codes`                                        | 按组织的节点时效与串行依赖；锚点为交期 / 订单导入日 / 验货日期 / 上游节点完成日，行内空值回退代码目录默认值                                         |
| `order_node_events`            | `order_id`, `node_id`, `action`, `from_status`, `to_status`, `actor_id`, `created_at`                                                   | 完成 / 重开 / 不适用 / 恢复 / 改派 / 挂载 / 导入的审计流水                                                                                          |
| `order_import_batches`         | `file_sha256`, `total_rows`, `success_rows`, `failed_rows`, `failure_json`                                                              | 每次导入的批次结果与失败行明细                                                                                                                      |
| `order_team_members`           | `(org_id, supervisor_id, member_id)`                                                                                                    | 跟单组上下级关系；034 起按组织隔离（当前代码不读这层关系）                                                                                          |
| `order_reminder_reads`         | `(user_id, reminder_key)`, `read_at`                                                                                                    | 跟单到期提醒的已读状态；key 带当天日期，点掉只压当天                                                                                                |
| `order_reminder_policies`      | `(org_id, node_code)`, `enabled`, `offsets`(JSON 天数数组), `push`, `updated_by`                                                        | 按组织 + 节点类型的提醒日与推送开关；无行时用内置默认（交期 7/3/1/0，节点 3/1/0）                                                                   |
| `order_reminder_deliveries`    | `(recipient_id, reminder_key, day)`, `created_at`                                                                                       | 到期提醒推送去重；同一人同一条提醒同一天只发一次，重复扫描不刷屏                                                                                    |
| `collaboration_receivers`      | `(org_id, user_id)`, `active`, `created_by`                                                                                             | 产品部门维护的协作接收人名单；接收人模式开启时只有名单内成员能被跨部门指派                                                                          |
| `order_access_grants`          | `order_id`, `user_id`, `source(node/collaboration)`, `revoked_at`                                                                       | 跨组织订单访问授权；节点指派自动建 node 授权，无节点回收；审批并入为 collaboration 授权                                                             |
| `order_collaboration_requests` | `order_id`, `requester_id`, `requester_org_id`, `status`, `decided_by`                                                                  | 同合同（不限组织）被别人先导入时的并入申请；订单第一个导入人（`sales_orders.created_by`）或 admin 审批                                              |
| `order_collaboration_settings` | `id=1`, `require_review`, `receiver_mode`, `updated_by`                                                                                 | 全局协作开关（admin）；关闭审核时自动批准 pending，关闭接收人模式时放开跨部门指派                                                                   |

订单头有 `org_id`；节点、事件经 `order_id` 归属组织；`order_team_members` 034 起直接带 `org_id`（旧关系回填时取销售员组织，缺失时退回跟单员组织）。
`order_nodes.status`：`pending` / `in_progress` / `done` / `skipped`（不适用）；
`progress_percent` = 已完成 / 非不适用销售节点，全部不适用时记 100%（产品部挂载位不计入）。
已完成与不适用都视为满足下游前置。详见 [`ORDER_TRACKING.md`](ORDER_TRACKING.md)。

### 产品部样品跟进（8，迁移 035 / 036 / 037 / 040 / 041 / 045）

| 表                       | 关键字段                                                                                                  | 说明                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `sample_products`        | `org_id`, `item_no`, `factory`, `created_by`, `tracker_id`, `planned_sample_date`, `required_sample_date` | 唯一键为 `(org_id, item_no, factory)`。实际跟进人为 `COALESCE(tracker_id, created_by)`             |
| `sample_assignments`     | `sample_id`, `previous_id`, `tracker_id`, `actor_id`, `actor_name`, `detail`, `created_at`                | 每次改派记录原跟进人、新跟进人和操作人，与节点流水按时间合并显示                                   |
| `sample_dimensions`      | `id`, `user_id`, `name`                                                                                   | 个人样品维度，同一账号内名称唯一                                                                   |
| `sample_dimension_links` | `user_id`, `sample_id`, `dimension_id`                                                                    | 每个账号对同一样品最多一条归类。复合外键约束维度归属，删除维度后关联自动清除                       |
| `sample_nodes`           | `sample_id`, `node_code`, `status`, `due_date`, `completed_at`, `completed_by`, `remark`                  | 11 个产品部跟进节点（高清图以 remark 存路径/链接）；高清图 / QA 按到样后 5 / 10 个工作日估算截止日 |
| `sample_node_events`     | `sample_id`, `node_id`, `action`, `from_status`, `to_status`, `actor_id`                                  | 产品部完成 / 重开 / 不适用 / 恢复 / 导入的审计流水                                                 |
| `sample_order_links`     | `(sample_id, order_id)`, `source`, `matched_at`                                                           | 样品 ↔ 订单多对多；`item_no` 来源按货号和非空工厂名匹配，`manual` 来源由详情多选追加且导入时保留   |
| `sample_import_batches`  | `file_sha256`, `total_rows`, `success_rows`, `failed_rows`, `failure_json`                                | 样品表每次导入的批次结果与失败行明细                                                               |

`sample_nodes.status`：`pending` / `done` / `skipped`；`progress` 由已完成 / 非不适用节点实时聚合，不存第二份。
订单侧的「产品部样品进度」直接读 `sample_nodes.status`，产品部勾选完成即显示为完成，没有第二份确认状态；
产品部完成节点时按 `sample_order_links` 通知每张关联订单的导入人。样品节点的「是否需要线验」是派生值：
同货号 `factory_contract_due` 最早的首单完成销售「是否线验」后，该节点自动变为不需要（skipped）。
详见 [`SAMPLE_TRACKING.md`](SAMPLE_TRACKING.md)。

041 会重建自动关联（工厂名两端空格忽略，空工厂不猜测匹配），保留手动关联。旧产品部挂载位只设为未挂载，审计记录保留；服务端拒绝再操作这些节点。

### 协作（1）

| 表              | 关键字段                                                                                           | 说明                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `notifications` | `recipient_id`, `actor_id`, `task_id`, `report_id`, `order_id`, `event_type`, `is_read`, `read_at` | 站内通知，22 种事件类型（含 4 种组织事件 + 4 种跨组织协作 + 2 种跟单到期提醒 + 1 种样品完成），前端经 SSE 实时推送未读 |

### 个人（3）

| 表                | 关键字段                                                                            | 说明                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `todos`           | `org_id`, `owner_id`, `content`, `todo_date`, `is_completed`                        | 待办：**本人数据**（`owner_id` 由迁移 017 加入，管理员也只看自己的）                                     |
| `notes`           | `org_id`, `owner_id`, `content`, `is_pinned`                                        | 随手记：同上                                                                                             |
| `important_files` | `org_id`, `owner_id`, `visibility`, `name`, `file_path`, `category`, `last_used_at` | 重要文件收藏：`visibility` **每条自己选**（`org` = 组织内公开，`private` = 创建人 + 本组织管理员，D-55） |

> `todos` / `notes` 的 `owner_id` 是 D-54 加的：改造前这两张表只有 `org_id`（同组织互相可见），
> 而「随手记」本来就该是私人的。迁移 017 把历史行认领给本组织**最早的启用组织管理者**
> （没有 manager 就回落到最早的启用管理员）；`owner_id` 允许为 NULL 只服务于
> 「老数据 + 当时没有可认领账号」这一种情况，那种行按「不存在」处理（谁都读不到）。
> 刻意**不加外键**：`ALTER TABLE ADD COLUMN` 加不了，归属人账号消失后记录不再属于任何人。

> `important_files` 的 `visibility` / `owner_id` 是 D-55 加的（迁移 018，同一套回填规则）：
> `visibility` 缺省与老数据一律按 `org` 处理（`NULL` 也当 `org`），所以升级后行为零变化；
> `private` 只给**创建人**与**本组织的全局管理员**看，且**归属不可转让**。
> 详见 [`ACCOUNTS_AND_ORGS.md`](ACCOUNTS_AND_ORGS.md) §24。

> `important_files.file_path` 有两种取值，**没有加列、没有迁移**（D-41）：
> 本机绝对路径 / 共享盘路径（`C:\work\x.xlsx`、`\\server\share\...`）原样存；
> 从 WebDAV 选进来的存 `webdav:<相对「浏览根目录」的路径>`（例如 `webdav:报价/2026报价单.xlsx`）。
> 页面按前缀区分两类条目并展示不同的「文件情况」（远端条目会实时探测大小/修改时间/是否还在），
> 详见 [`WEBDAV.md`](WEBDAV.md)。

### 周报（2）

| 表               | 关键字段                                                                                         | 说明                                   |
| ---------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------- |
| `weekly_reports` | `org_id`, `owner_id`, `period_start/end`, `doc_type`, `status`, `current_version`, `review_note` | 周报主体（经 `report_id` 归属组织）    |
| `report_files`   | `report_id`, `version`, `original_name`, `stored_name`, `size_bytes`, `ext`, `mime_type`         | 文件版本，`UNIQUE(report_id, version)` |

> `report_files.stored_name` 自 **D-46** 起换了值域（**表结构没动**，只换值的含义）：
> 新记录存 `webdav:<相对 WebDAV 服务根的路径>`（含**本组织**的上传根目录，例如
> `webdav:/阿尔法/zhangsan/2026-09-01_2026-09-07/第八周周报.docx`；组织没配目录时就是
> `webdav:/zhangsan/2026-09-01_2026-09-07/第八周周报.docx`，即连接的浏览根，D-53）；
> **没有前缀的值是迁移脚本还没搬到的老记录**，仍指向本机 `data/uploads/reports/<reportId>/v<N>.<ext>`。
> 下载路由按前缀分派（远端流式代理 / 本地文件），见 [`REPORTS_WEBDAV.md`](REPORTS_WEBDAV.md) §3.4 与 §6.3。

### 系统（2）

| 表                  | 关键字段                                         | 说明                                                   |
| ------------------- | ------------------------------------------------ | ------------------------------------------------------ |
| `schema_migrations` | `version`（迁移文件名去掉 `.sql`）, `applied_at` | 迁移记账                                               |
| `migration_runs`    | `source_sha256`, `status`, `statistics_json`     | ⚠️ 仅一次性 JSON 迁移使用，现已无生产调用（`DEBT-05`） |

### WebDAV（2）

| 表                       | 关键字段                                                                        | 说明                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webdav_settings`        | `user_id` PK（→ `users` CASCADE）, `username`, `password`, `root`, `timeout_ms` | 每个账号一份远端连接凭据（「重要文件」用；D-43；地址已按 D-44 上收到环境变量 `WEBDAV_URL`，`011` 建表、`012` 删掉 `url` 列）；`password` 明文，页面只读 `hasPassword`                                                                                                       |
| `report_upload_settings` | `org_id` PK（→ `organizations` CASCADE）, `root`, `updated_by`, `updated_at`    | 每个组织一行：周报正文的**上传根目录**（D-46 建表、D-52 缩表、D-53 改成按组织）。连接不存在这里——它取 `webdav_settings` 里**管理员**那一行；`root` 空串 = 用那份连接的浏览根目录。**没有这一行 = 用默认目录**，照样能交周报；周报上传/下载 503 的唯一条件是「没有可用连接」 |

### 组织隔离落在哪张表

| 方式                        | 表                                                                                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 直接有 `org_id`（NOT NULL） | `tasks`、`todos`、`notes`、`important_files`、`weekly_reports`、`sales_orders`、`collaboration_receivers`                                                                                                                                               |
| 经父级关联（无 `org_id`）   | `task_progress_logs`/`task_comments`/`task_events` → `tasks`；`report_files` → `weekly_reports`；`notifications` → `recipient_id` / `order_id`；`order_nodes`/`order_node_events`/`order_access_grants`/`order_collaboration_requests` → `sales_orders` |

**归属与可见性不是一回事**（D-54 / D-55）：`org_id` 决定「这条数据属于哪个组织」，
而**谁能看见**还要看另一层判据——`tasks.is_private`（私密任务三个可见方）、
`todos.owner_id` / `notes.owner_id`（本人数据）、`important_files.visibility`（**每条自己选**：
组织公开或个人文件）。三者的差别见 `ACCOUNTS_AND_ORGS.md` §4 权限矩阵、§23 与 §24。
两类失败的响应也刻意不同：**跨组织 404、同组织但没权限 403**。

## 状态机与枚举

| 字段                                | 取值                                                                                                                                                                        | 约束位置                                                                                                                                                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks.status`                      | `todo` → `in_progress` → `pending_review` → `completed`                                                                                                                     | CHECK 约束；**不能通过 `PATCH` 直接改**，必须走 `progress`/`submit-review`/`approve`/`return` 接口。组织管理者发布给成员的任务在 100% 时进入 `pending_review`，由发布人验收；自己发布并自己执行时可直接完成（D-58，见 `ACCOUNTS_AND_ORGS.md` §26） |
| `tasks.priority`                    | `P0` / `P1` / `P2`                                                                                                                                                          | CHECK                                                                                                                                                                                                                                              |
| `tasks.progress`                    | 0–100 整数                                                                                                                                                                  | CHECK                                                                                                                                                                                                                                              |
| `tasks.source`                      | `manual` / `wecom` / `api` / `assistant`                                                                                                                                    | CHECK                                                                                                                                                                                                                                              |
| `tasks.is_private`                  | 0/1；为 1 时只有**发布人（`created_by`）、负责人（`owner_id`）、全局管理员**可见                                                                                            | 应用层校验；写操作与读操作共用同一个 `canView`（D-54，见 `ACCOUNTS_AND_ORGS.md` §23.1）                                                                                                                                                            |
| `tasks.archived_at`                 | 非空表示已归档（归档任务不可 `PATCH`，需先 `restore`）                                                                                                                      | 应用层                                                                                                                                                                                                                                             |
| `task_events.event_type`            | `task_created` / `task_reassigned` / `task_submitted` / `task_approved` / `task_returned` / `task_archived` / `task_restored` / `task_moved`                                | CHECK（`task_moved` 由迁移 013 放开，D-47）                                                                                                                                                                                                        |
| `notifications.event_type`          | 共 19 种：11 种任务/周报事件 + 4 种组织事件 + `order_collaboration_request` / `order_collaboration_result` / `order_collaboration_assigned` / `order_collaboration_updated` | CHECK（008、009、029 重建后生效）                                                                                                                                                                                                                  |
| `weekly_reports.status`             | `submitted` / `approved` / `returned`                                                                                                                                       | CHECK                                                                                                                                                                                                                                              |
| `weekly_reports.doc_type`           | `weekly_report` / `summary` / `other`                                                                                                                                       | CHECK                                                                                                                                                                                                                                              |
| `users.role`                        | `admin` / `manager` / `member`                                                                                                                                              | CHECK；另有两条：`CHECK (role<>'manager' OR org_id IS NOT NULL)`（管理者必须有组织）与 `CHECK (role<>'admin' OR org_id IS NULL)`（管理员不得隶属组织）。**普通成员允许没有组织**（注册后、被解散/移出/退出后都是这个状态）                         |
| `organizations.status`              | `active` / `archived`（解散 = archived，成员退回未加入，数据保留）                                                                                                          | CHECK                                                                                                                                                                                                                                              |
| `organization_join_requests.kind`   | `join`（申请加入）/ `leave`（申请退出或被移出）/ `invite`（管理者直接拉人）                                                                                                 | CHECK                                                                                                                                                                                                                                              |
| `organization_join_requests.status` | `pending` / `approved` / `rejected` / `cancelled`                                                                                                                           | CHECK + 部分唯一索引：同一用户同时只能有一个 `pending`                                                                                                                                                                                             |

## 外键与删除策略

| 策略                 | 关系                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ON DELETE CASCADE`  | 用户 → 会话；任务 → 进度日志/评论/事件/通知；周报 → 文件；用户 → 通知（收件人）；用户/组织 → 入组申请                                                                                |
| `ON DELETE SET NULL` | 作者/操作人 → 日志/评论/事件/通知的 `author_id`/`actor_id`；`tasks.owner_id`（负责人被删则变为未分配）                                                                               |
| `ON DELETE RESTRICT` | `tasks.created_by`（创建人不可删除）；`tasks`/`todos`/`notes`/`important_files`/`weekly_reports` → `organizations`（有数据的组织删不掉，只能归档）；`users.org_id` → `organizations` |

迁移期间 `PRAGMA foreign_keys = OFF`（004/008/009 采用「建新表→拷贝→换名」重建表），事务结束恢复为 `ON`。

## 迁移机制

1. `db/client.ts` 打开数据库后先比对 `schema_migrations`，若有未应用迁移，先在数据库同目录生成 `.before-migration-<ISO>.bak` 快照。
2. `db/migration-runner.ts` 按文件名排序，逐个执行未应用的 `*.sql`；`version` = 文件名去掉 `.sql`。
3. 整体包在 `BEGIN IMMEDIATE` 事务中；先 `PRAGMA foreign_keys = OFF`，提交后再打开。
4. 失败则 `ROLLBACK` 并恢复 `foreign_keys = ON`，服务启动失败（生产环境直接抛错）。

**硬规则**：迁移一旦被应用就**不允许修改文件内容**；只能新增迁移（见 `DEBT-09`：当前没有内容校验和）。

已有迁移：`001_initial_schema`、`002_indexes`、`003_sessions`、`004_collaboration_workflow`、`005_file_metadata`、`006_task_events`、`007_weekly_reports`、`008_report_notifications`、`009_accounts_and_organizations`（账号密码 + 多组织）、`010_drop_access_tokens`（令牌表退役）、`011_webdav_settings`（WebDAV 配置落库）、`012_webdav_url_from_env`（WebDAV 地址改由 `WEBDAV_URL` 提供，删掉 `webdav_settings.url`）、`013_task_moved_event`（重建 `task_events` 放开 `task_moved`，D-47）、`014_report_upload_settings`（周报正文改存 NAS 的全局单行配置，D-46）、`015_report_upload_shared_connection`（周报上传改为共用管理员那份连接，这张表只剩 `root`，D-52）、`016_report_upload_settings_per_org`（上传目录改为按组织，主键 `org_id`，D-53）、
`017_personal_records`～`024_order_factory`（个人记录、文件可见性、个人维度、评论编辑、订单节点导入的 4 次扩展）、
`025_sales_order_tracking`（销售跟单 6 张新表，见 §销售跟单）、`026_order_reminder_reads`（跟单提醒已读）、
`027_order_node_skip_events`（事件动作加入 skip / restore）、`028_order_collaboration`（组织 kind + 3 张协作表）、
`029_order_collaboration_notifications`（通知增加 order_id 与协作事件）、`030_order_collaboration_settings`（协作全局开关）、
`031_order_business_key_nullif`（订单业务键把空工厂合同号视为缺失）、`032_order_reminder_policies`（提醒策略 + 推送去重 +
时效新锚点 + 通知加 order_due / order_overdue）。

> `009` 里有一个必须记住的坑：初始组织只在「已存在主人账号」的库上创建（`WHERE u.role='owner' ... LIMIT 1`）。
> 早期写法用子查询取 owner id，在**全新空库**上会得到 NULL 而违反 `created_by NOT NULL`，导致每一次全新初始化都失败。

**全新空库的由谁补组织**：迁移层依旧保持「空库 = 0 账号 0 组织」（不写进迁移，否则会给每个测试/夹具空库插一个 `admin` 账号）。
开箱即用由 `server/src/db/bootstrap.ts` 的自举负责，它在**应用启动、迁移之后**执行，见 `ACCOUNTS_AND_ORGS.md` §16（D-39）：
有管理员没组织就补「默认组织」，两者都没有就建默认管理员 `admin` + 「默认组织」。自举幂等，已有数据的库不会被改动。

## 备份与恢复

| 操作         | 命令                              | 行为                                                                 |
| ------------ | --------------------------------- | -------------------------------------------------------------------- |
| 手动备份     | `npm run db:backup`               | 复制到 `data/backups/workbench-<时间戳>.sqlite.bak`，裁剪到最近 5 份 |
| 重置账号密码 | `npm run user:passwd -- <用户名>` | 本机 CLI 直接改 `password_hash`（**唯一**的重置途径）                |
| 恢复         | 手动                              | 停止服务 → 把目标 `.bak` 覆盖为 `data/workbench.sqlite` → 启动服务   |

`pruneBackups` 只裁剪 `data/backups/` 下的 `*.sqlite.bak`，`data/uploads/` 与 `data/` 根目录下的 `.before-migration-*.bak` 都不受管理（`DEBT-08`）。

## 敏感数据

- 会话**只存 sha256 哈希**（`session_hash`），明文 cookie 值只在创建时下发一次。
- 密码**只存 scrypt 哈希**（格式 `scrypt$N$r$p$salt$hash`），盐与参数都在串里；`locked$` 前缀表示「尚未设置密码」，任何输入都校验失败。
- `webdav_settings.password` 是**例外**：WebDAV 走 Basic 认证需要原文，因此明文存储；它只进 `Authorization` 头，页面与 API 响应只读 `hasPassword`。
- `.env` 会被自动加载（`loadDotEnv`），但**进程环境变量优先**；`.env` 已被 gitignore，不要把密钥提交上去。
- 备份文件、`data/` 目录、上传文件都不应提交到公开仓库（见 `TODO-01` 的 `.gitignore`）。

## 039 列表读取性能

新增 `idx_tasks_active_updated` 和 `idx_notes_owner_updated`，支持按归档状态或笔记归属人筛选后按更新时间读取。仅增加索引，不更改记录、可见范围或已有迁移。

## 042–044 产品员权限

042 建立 `work_visibility(org_id, viewer_id, subject_id)`，将同组织的产品员或经理与助理关联。043 为早期 033 缺少 `ended_at` 的成员表补列。044 添加 `organization_memberships.is_product`，原有查看人按组织转为产品员。产品员的基础角色可为 `member` 或兼任的 `manager`，可暂时没有助理。退组或切换角色时清理关联，停用账号时解除助理关系。
