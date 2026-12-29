# DSH 启动加速插件（dsh-startup-tuner）

> 持续记录 DSH 每次冷启动的真实耗时，**自动关闭拖慢启动的内置搜索索引“启动期后台全量预热”**，定位 MCP / 胖插件目录，并自动清理上一代 DSH 遗留的孤儿 Node 服务。

- **是什么**：DeepSeek Harness（DSH）的一个零侵入观察、自动调优与自愈插件。
- **适合谁**：DSH 启动变慢、重启越来越卡、任务管理器里堆着很多 `node.exe` 的用户。
- **解决什么问题**：把“启动慢”从模糊体感变成可对比的时间线、历史统计和回退告警；清理冷启动时抢磁盘/CPU 的旧会话孤儿服务。

## 目录

- [零基础入门](#零基础入门)
- [它到底做了什么](#它到底做了什么)
- [配置项详解](#配置项详解)
- [完整操作示例](#完整操作示例)
- [输出文件与字段详解](#输出文件与字段详解)
- [工作原理](#工作原理)
- [排错手册](#排错手册)
- [FAQ](#faq)
- [版本更新简介](#版本更新简介)
- [已知限制与安全说明](#已知限制与安全说明)
- [目录结构与开发](#目录结构与开发)
- [贡献与许可](#贡献与许可)

## 零基础入门

### 这是什么

DSH 每次启动会加载几十个插件、拉起 MCP 连接，还会启动 `billion-context` 这类后台 Node 服务。启动久了，常见两种慢法：

1. 每次启动本身要花很久，但不知道时间花在哪一段；
2. 旧会话退出后，后台的 `node.exe` 没跟着退出，越积越多，下一次启动更慢。

本插件在 DSH 启动后 **等 5 秒** 再做一次很轻的巡检：记录本次启动各段时间、列出启用的 MCP 连接、找出体积过大的插件目录、按严格条件识别孤儿 Node 服务。与此同时，`autoTune: true`（1.1.0 起默认开启）会自动把当前 profile 补丁里的 `session-search-sqlite.config.warmup` 设为 `false`：DSH 启动时不再后台全量预热历史会话搜索索引，**首次真正搜索时才按需建索引**，搜索功能不受影响；写前会备份原补丁。孤儿回收默认只报告；把 `orphanPolicy` 改成 `reap` 后，只回收确认是“上一代 DSH 遗留”的孤儿进程，不碰当前 DSH 及其子进程。

> 1.1.0 的优化在**下一次冷启动**生效：插件本身只能在 DSH 启动到它之后运行，无法缩短它所在的这一次进程启动；写入优化补丁后，下次重启即可跳过长达数十秒的搜索预热卡顿。

### 装在哪

插件目录：

```text
%USERPROFILE%\.dsh\plugins\dsh-startup-tuner
```

数据目录（插件自动创建，不需要手动建）：

```text
%USERPROFILE%\.dsh\startup-tuner
```

### 怎么装

1. 打开 DSH，在插件管理里安装本地目录 `%USERPROFILE%\.dsh\plugins\dsh-startup-tuner`（或执行 `plugin_manager action=install_bundle target=...`）。
2. 确认插件列表里出现 `@duma520/dsh-startup-tuner`，并处于启用状态。
3. 重启 DSH；不重启也可以先看热重载报告。

详细三步安装和快速上手见 [INSTALL.md](INSTALL.md)。

### 第一次用要点哪几下

1. 重启 DSH，等 10 秒左右。
2. 打开 `%USERPROFILE%\.dsh\startup-tuner\report-latest.md`，这就是本次启动的中文报告。
3. 先看第二节“历史统计”：冷启动样本会从 1 条开始累积；每次重启只增加真实冷启动，热重载不会污染样本。
4. 再看第五节“孤儿进程巡检”：`action=reported` 表示只报告；确认列出的 PID 都是旧会话遗留后，把 `orphanPolicy` 改成 `reap`。
5. 看第六节“启动优化（自动应用）”：首次运行通常显示“本次已写入优化补丁（下次冷启动生效）”，之后每次显示“优化已生效（补丁已存在）”。
6. 下次重启 DSH，等 10 秒再看报告：第一节“进程创建 → 插件 apply”和第六节状态应明显变好，历史样本多一条冷启动。
7. 以后每次启动自动出报告、自动巡检、自动保持优化，不需要再点任何按钮。

## 它到底做了什么

| 能力 | 说明 | 是否自动 |
|---|---|---|
| 启动计时 | 记录宿主进程启动 → 插件 apply → 首次延后任务执行的时间；计算定时器漂移（越大说明启动期主线程越忙） | 自动 |
| 历史统计 | 每次真实冷启动追加一条到 `history.jsonl`，计算 P50/P95/最小/最大；热重载与不可用时间不计入 | 自动 |
| 回退检测 | 历史样本 ≥ 3 条后，本次比历史中位数慢 25% 且多 5 秒以上时标“疑似回退” | 自动 |
| MCP 只读扫描 | 读取 `~/.dsh/storages/mcp_connector.json`，列出启用的连接，标记疑似 `npx`/`npx -y`/`@scope` 冷启动 | 自动，只读 |
| 胖插件目录扫描 | 扫描 `~/.dsh/plugins` 一级/二级子目录总体积，超过 `fatDirMB` 才列出，按体积排序取前 5 | 自动，只读 |
| 孤儿进程巡检 | 启动后一次，之后每 `orphanIntervalMin` 分钟一次；默认只报告，`reap` 才回收 | 自动 |
| 启动自动优化 | 幂等地把 profile 补丁里的 `session-search-sqlite.config.warmup` 写为 `false`（启动期不再后台全量预热搜索索引，首次搜索按需建索引）；写前备份原补丁到 `~/.dsh/startup-tuner/backups/`，内容已正确时不重复写 | 自动（`autoTune: true` 时） |
| 持续建议 | 根据本次数据生成中文建议（热重载、回退、MCP npx、大目录、孤儿报告/回收结果） | 自动 |

## 配置项详解

配置文件优先级（后者覆盖前者）：

1. 插件包自带的 `cordis.patch.yml`（安装默认值，`orphanPolicy: report`）
2. 当前 profile 的 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 中同 `id` 的配置块

全部配置项都会在运行期热生效（标记为 volatile），改完不用重启 DSH。

| 字段 | 类型 | 默认值 | 取值范围 | 作用 | 建议 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | `true` / `false` | 插件总开关；`false` 时不生成报告、不做任何巡检 | 平时保持 `true` |
| `delayMs` | number | `5000` | `0` ～ 任意毫秒 | 插件 apply 后延迟多久做首次巡检，避免和 DSH 启动主流程抢资源 | 保持 `5000`；机器很慢可调 `8000` |
| `keepHistory` | number | `30` | `1` ～ 任意整数 | `history.jsonl` 最多保留多少条冷启动记录 | 默认 30 够看趋势 |
| `keepReports` | number | `10` | `1` ～ 任意整数 | `report-*.md` 最多保留多少份历史报告 | 默认 10 |
| `orphanPolicy` | string | `report` | `report` / `reap` | 发现孤儿进程时只报告还是真正回收 | 首次先用 `report`；确认无误后改 `reap` |
| `orphanIntervalMin` | number | `30` | `0` 或 ≥1 分钟（小于 1 按 1 处理） | 周期巡检间隔；`0` 表示只在启动后巡检一次 | 默认 30 |
| `fatDirMB` | number | `200` | 任意正数（MB） | 插件目录体积超过该值才列入报告 | 默认 200；磁盘小可调 `100` |
| `autoTune` | boolean | `true` | `true` / `false` | 是否自动应用已验证的启动优化（关闭 `session-search-sqlite` 启动期后台全量预热）。`false` 时完全不改 profile 补丁，只在报告里说明 | 建议保持 `true`；不想让插件改配置就设 `false` |
| `profileDir` | string | `""` | 任意绝对目录或空 | 要优化的 DSH profile 目录。留空时优先使用宿主注入的 `DSH_PROFILE_DIR`，否则用 `~/.dsh/profiles/<DSH_PROFILE 或 desktop>` | 一般留空；只有要定向优化别的 profile 才填 |

在 profile 配置中覆盖默认值的写法（放在文件顶层数组里，与其它条目同级）：

```yaml
- id: startup-tuner
  name: "@duma520/dsh-startup-tuner"
  config:
    orphanPolicy: reap
```

完整默认配置示例：

```yaml
- id: startup-tuner
  name: "@duma520/dsh-startup-tuner"
  config:
    enabled: true
    delayMs: 5000
    keepHistory: 30
    keepReports: 10
    orphanPolicy: report
    orphanIntervalMin: 30
    fatDirMB: 200
    autoTune: true
    profileDir: ""
```

> 改错 YAML 缩进会导致整个 profile 配置解析失败，改前先备份 `cordis.patch.yml`。插件自动优化写入前会把原文件备份到 `~/.dsh/startup-tuner/backups/cordis.patch.yml.<时间戳>.bak`。

插件自动写入的优化块（位于 profile 的 `cordis.patch.yml` 顶层数组末尾，与其它条目同级）：

```yaml
# startup-tuner：关闭启动期后台全量预热（首次搜索时按需建索引；如需恢复，把 warmup 改回 true）
- id: session-search-sqlite
  name: "@deepseek-ai/dsh-session-search-sqlite"
  config:
    warmup: false
```

恢复默认（重新开启后台预热）：把上面 `warmup: false` 改为 `true`（或删掉整个优化块），然后重启 DSH；不想让插件以后再加回来，请同时把 `autoTune` 设为 `false`。

## 完整操作示例

### 场景 1：第一次安装，只想看看启动为什么慢（最简单）

1. 安装并重启 DSH。
2. 等 10 秒，打开 `%USERPROFILE%\.dsh\startup-tuner\report-latest.md`。
3. 看“一、启动计时”：`进程创建 → 插件 apply` 是这段进程启动到插件接入的时间；`apply → 首个延后任务实际执行` 约 6 秒是正常的（含计划延迟 5 秒）。
4. 看“三、MCP 连接”：如果某条连接的命令是 `npx -y something`，说明它每次可能走网络解析，建议改成已安装的本地入口（例如本机已有的 `node C:\...\cli.cjs`）。

### 场景 2：发现一堆旧 node.exe，开启自动回收（常见组合）

1. 第一次报告第五节 `策略: report；结果: reported`，表格列出 3 个旧 PID，判定依据均为 `parent-dead`（父进程已经不在了）。
2. 核对当前 DSH 的 PID 不在列表里（报告会明确写“扫描进程 N 个，其中 DSH 服务候选 M 个”，只列孤儿）。
3. 备份 profile 配置，把 `orphanPolicy` 改为 `reap`，保存。
4. 热重载插件或在下次启动后查看报告：`策略: reap；结果: reaped`，孤儿表列出被回收的 PID，`verifiedRemoved` 为实际确认消失的个数；当前 DSH 及其子进程仍然存活。
5. 以后每 30 分钟自动巡检一次，新产生的旧孤儿会被自动回收。

### 场景 3：持续追踪是否回退（进阶玩法）

1. 至少正常重启 3 次，积累 3 条冷启动样本。
2. 每次重启对比报告第二节的中位数和 P95。
3. 某次突然变慢：如果慢于中位数 25% 且多 5 秒以上，回退检测会给出“疑似回退”；看建议里是否出现新 MCP、胖目录或孤儿，再对症处理。
4. 历史文件位置：`%USERPROFILE%\.dsh\startup-tuner\history.jsonl`，每行一条 JSON；单次异常样本（如系统更新卡顿）可手工删掉该行。

### 场景 4：自动关闭搜索预热，让下次启动不再卡几十秒（1.1.0 推荐）

1. 确认配置里 `autoTune: true`（默认即开启），正常使用 DSH，等 10 秒后打开 `%USERPROFILE%\.dsh\startup-tuner\report-latest.md`。
2. 首次运行看第六节：应显示“本次已写入优化补丁（下次冷启动生效）”，并列出目标补丁 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 与修改前备份路径 `%USERPROFILE%\.dsh\startup-tuner\backups\cordis.patch.yml.<时间戳>.bak`。
3. 确认 profile 补丁末尾出现 `session-search-sqlite` 块且 `warmup: false`；原文件没有被覆盖丢失，备份文件完整可还原。
4. 完全退出并重新启动 DSH，等 10 秒看报告：第六节变为“优化已生效（补丁已存在）”；第一节的耗时与历史统计开始记录关闭预热后的冷启动。旧会话越多、单会话文件越大，改善越明显。
5. 搜索功能验证：重启后第一次在 DSH 里搜索历史会话，会按需建立/更新索引，首次可能略慢（只做增量或按需），之后正常；若从不搜索，则启动时不再为它付出成本。
6. 想回退：按上一节“恢复默认”把 `warmup: false` 改回 `true`，或直接用备份文件覆盖 profile 补丁，然后重启 DSH。

## 输出文件与字段详解

所有输出在 `%USERPROFILE%\.dsh\startup-tuner\`：

| 文件 | 何时写 | 内容 |
|---|---|---|
| `report-latest.md` | 每次首检完成 | 最新中文报告（Markdown） |
| `report-YYYYMMDD-HHMMSS.md` | 每次首检完成 | 带时间戳的历史报告，保留最近 `keepReports` 份 |
| `latest.json` | 每次首检完成 | 完整结构化结果：`record`、`stats`、`regression`、`mcp`、`fatDirs`、`orphanGuard`、`optimization`、`advice`、`generatedAt` |
| `backups/cordis.patch.yml.<时间戳>.bak` | 自动优化首次改动 profile 补丁前 | profile 补丁的原始完整备份（与改前逐字节一致）；已有 `warmup: false` 时不会重复写也不会重复备份 |
| `history.jsonl` | 仅真实冷启动 | 每行一条精简历史记录（bootId、hostPid、各段耗时、时间、版本） |
| `guard-latest.json` | 每次巡检 | 最近一次孤儿巡检的完整结果 |
| `state.json` | 每次首检/巡检 | `lastBoot`、`lastGuard` 状态快照 |
| `last-error.json` | 首检抛异常时 | 错误信息和堆栈（前 2000 字符） |
| `last-abort.json` | 首检完成前插件被卸载/热重载时 | 中止说明；不会写入半成品报告或历史 |

`latest.json` 的 `record` 关键字段：

| 字段 | 含义 |
|---|---|
| `hostPid` | 宿主进程 PID |
| `processStartAt` / `startSource` | 进程启动时间与来源（`process.getCreationTime`、`process.uptime` 或 `unavailable`） |
| `moduleEvalAt` / `applyAt` | 模块求值时间 / 插件 apply 时间 |
| `processToApplyMs` | 进程创建 → apply 耗时；热重载或拿不到启动时间时为 `null` |
| `moduleLoadToApplyMs` | 本插件模块求值 → apply 耗时；热重载复用缓存超过 60 秒时为 `null` |
| `applyToFirstCheckMs` | apply → 首个延后任务实际执行耗时（含计划延迟） |
| `timerDriftMs` | 定时器漂移 = 实际执行 − 计划延迟；越大说明启动期主线程越忙 |
| `hotReload` | 是否判为热重载（apply 时进程已运行超过 20 分钟，或插件文件 mtime 晚于宿主启动 2 秒以上） |
| `bootRecord` | 是否作为冷启动样本计入历史 |

`guard-latest.json` 的 `orphans[]` 每项含 `pid`、`ppid`、`name`、`cmd`、`startMs`、`reason`（`parent-dead` / `pid-reused`）、`ageMs`；`killed[]` 为已发终止信号的进程，`failed[]` 为失败及原因，`verifiedRemoved` 为复核确认已消失的个数，`remaining` 为仍存活的 PID。

`latest.json` 的 `optimization` 字段：

| 字段 | 含义 |
|---|---|
| `status` | `applied`（本次写入，下次冷启动生效）/ `already-applied`（补丁已存在且正确）/ `disabled`（`autoTune=false`）/ `error`（未能自动生效，原因见 `detail`） |
| `file` | 目标 profile 补丁路径（写入或读取失败时也会给出尝试路径） |
| `backup` | 本次写入前的备份路径；`already-applied` / `disabled` / 读取失败时为 `null` |
| `action` | `appended`（末尾追加优化块）/ `updated`（已有同名条目改为 `warmup: false` 或补行）/ `already`（无需修改） |
| `detail` | 中文结果说明 |

## 工作原理

1. **接入**：DSH 加载本插件时调用 `apply(ctx, config)`，`startTuner` 同步返回，只登记定时器，不做重活；用 `ctx.effect(() => () => runtime.dispose())` 保证卸载时清掉全部定时器。
2. **延迟首检**：`delayMs` 后执行：读取宿主启动时间（优先 `process.getCreationTime()`；本机 Electron 宿主没有该函数时改用 `process.uptime()` 反推）；读 `~/.dsh/storages/mcp_connector.json`；扫描 `~/.dsh/plugins` 两级目录体积；执行一次孤儿巡检；执行自动启动优化。全部异步完成后才写盘。
3. **自动优化**：`autoTune !== false` 时读取当前 profile 的 `cordis.patch.yml`，按顶层 YAML 条目定位 `session-search-sqlite`：没有就追加一个 `warmup: false` 覆盖块；有 `warmup: true` 就地改 `false`；已有 `warmup: false` 则跳过；条目结构无法安全修改时报错并保留原样。需要改动时先把原文件复制到 `~/.dsh/startup-tuner/backups/`，再用临时文件 + rename 原子替换。**只改用户 profile 补丁，不改 DSH 的 `app.asar`/安装目录，不读凭据、不联网。** 修改在下次冷启动生效；插件被热重载时只写补丁，不重启当前进程。
4. **为什么关预热能加速（实测原理）**：内置 `session-search-sqlite` 在 `warmup: true` 时，插件 apply 后约 5 秒的定时器一旦得到事件循环机会，就调用 `persistence.list()` 读取所有历史会话首行（`readFirstZstdLine` 以 8KB 分块并 `Buffer.concat` 整段重拷），随后在 SQLite 事务里逐会话解码、哈希并写 FTS 索引；历史会话多、文件大时在主线程连续阻塞数十秒，其它插件的 apply 与首检都被推迟。`warmup: false` 时 `background()` 直接跳过，首次搜索/活跃会话更新时 `ready()` 再按需建索引。
   2026-12-29 本机 DSH 0.4.0-rc.1 实测（CPU profile 采样会带来额外开销，仅作同条件对比）：`warmup: true` 下 5 秒后的预热热点 `readFirstZstdLine/concat` 与 SQLite `transaction/readListed` 连续占用主线程到约 105 秒；改为 `warmup: false` 后这两类热点完全消失，主线程约 44～48 秒已空闲可响应，仅剩约 17.5 秒内置原生加载器 `requireBuiltin`、约 8 秒 MCP 子进程拉起、YAML/ESM 解析等固定成本。
5. **历史与统计**：只有 `hotReload=false` 且启动时间可用才写入 `history.jsonl`；同 `bootId` 去重；最近秩法算 P50/P95；历史 ≥ 3 条才做回退判断。
6. **孤儿判定**：用 PowerShell 5.1 兼容的 `Get-CimInstance Win32_Process` 取全量进程快照（含命令行、父 PID、启动时间）；只考虑 `node.exe` 且命令行同时包含 `\.dsh\profiles\` 与 `\node_modules\` 的 DSH 服务；排除当前宿主 PID 及其子进程；要求进程启动时间早于当前宿主至少 1 秒；父链丢失或父进程启动晚于子进程 2 秒以上（PID 复用）才判孤儿。**仅 Windows 支持**，其它平台返回 `unsupported`。
7. **回收安全**：`reap` 时先对候选做第二次快照，按 PID + 启动时间复核仍一致才 `process.kill(pid)`；杀后等待 800ms 再扫描一次给出 `verifiedRemoved` / `remaining`；失败如实记录，不无限重试。默认 `report` 不杀任何进程。
8. **周期巡检**：每 `orphanIntervalMin` 分钟一次，递归 `setTimeout` + `unref`，巡检失败不会影响 DSH 主流程；`patrolBusy` 防止重叠。
9. **性能**：首检在延迟后执行，不阻塞启动主线程；真实首检总耗时约 6 秒（含 5 秒计划延迟和约 4～6 秒 PowerShell 进程枚举），周期巡检只在后台低频运行。自动优化只做一次小文件读写（约 80KB），可忽略。

## 排错手册

| 症状 | 原因 | 解决 |
|---|---|---|
| 插件列表里没有 `startup-tuner` | 尚未安装或 profile 未加载 | 重新执行 `plugin_manager action=install_bundle target=<插件目录>`，确认 `package.json` 的 `dsh.bundle.patch` 指向的 `cordis.patch.yml` 存在 |
| `set_plugin` 报 `unknown-plugin` | 用了包名而不是 entryId | 用 `include:startup-tuner` |
| 等了几秒还没有 `report-latest.md` | 首检延迟 5 秒加 PowerShell 枚举约 4～6 秒 | 等 10～15 秒；仍没有则看 `last-error.json` |
| 报告里 `进程创建 → 插件 apply` 显示 `—` | 热重载、或平台拿不到启动时间 | 看 `startSource`；正常冷启动一般为 `process.uptime` 或 `process.getCreationTime` |
| 报告判定“热重载”但明明刚重启 | 宿主进程年龄被 `uptime` 判断超过 20 分钟，或插件源码文件比宿主新 | 只在真正重启后看冷启动样本；热重载不会污染历史 |
| 孤儿巡检 `action=error`：“无法获得宿主进程创建时间” | 平台既没有 `getCreationTime` 也没有 `uptime` | 查看 `startSource`；当前 Windows 应显示 `process.uptime`，若仍报错请提供 `latest.json` 的 `record.startSource` |
| 孤儿列表里出现了一个“看起来还在用”的进程 | 它可能是当前 DSH 的子进程，或父 PID 已被复用 | 插件已排除当前子进程；对 `pid-reused` 先人工核对命令行，首次请保持 `report` |
| `action=unsupported` | 在非 Windows 上巡检 | 孤儿回收仅支持 Windows，其它分析功能不受影响 |
| `action=reap-failed` | 权限不足或进程拒绝终止 | 看 `failed[].error`；不要用管理员权限盲杀，先核对命令行归属 |
| 改配置没生效 | 改错了文件或 YAML 缩进 | 改 profile 的 `cordis.patch.yml` 顶层数组同 `id` 块；保存后热重载插件，或重启 |
| 历史样本一直是 0 | 一直没有真实冷启动 | 完全退出 DSH 再启动，不要只看热重载报告 |
| 报告里“没有超过阈值的插件目录” | 所有插件目录都小于 `fatDirMB` | 正常；想看更多可把 `fatDirMB` 调低到 50 再看 |
| 第六节显示“自动启动优化未生效：读取 profile 补丁失败” | 当前 profile 目录不存在或 `cordis.patch.yml` 缺失，或 `profileDir` 填错 | 确认 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 存在；本插件不会凭空创建 profile 补丁 |
| 第六节显示“已有 session-search-sqlite 补丁条目但找不到可安全插入 warmup 的 config 映射” | 用户自己写了非标准结构的同名条目 | 手动在该条目 `config:` 下加一行 `warmup: false`，或删掉手写条目让插件追加；插件不会破坏原条目 |
| 首次运行显示“本次已写入优化补丁（下次冷启动生效）”，但这次启动没变快 | 优化写进配置只对下一次启动生效，且当前进程热重载不会重新加载搜索插件 | 完全退出并重新启动 DSH，再看第六节是否“优化已生效”与新的冷启动样本 |
| 改了 `warmup` 但下次仍预热 | 写到了别的 profile，或文件里有多个同名条目后一个把 `warmup` 覆盖回 `true`，或 DSH 升级把补丁格式改坏 | 看 `latest.json.optimization.file` 是否就是当前 `DSH_PROFILE_DIR` 的补丁；`grep -n session-search-sqlite` 检查同文件重复条目；看 `latest.json.optimization.status/detail` |
| 关闭预热后第一次搜索很慢 | `warmup: false` 是按需建索引：首次搜索才读取会话并建索引；后续增量更新 | 正常现象；等首次搜索完成即可。若希望启动时就预热，把 `warmup: false` 改回 `true` 并设 `autoTune: false` |
| 读报告乱码 | 编辑器用了 ANSI 打开 UTF-8 | 用支持 UTF-8 的编辑器打开 |

日志/输出位置统一为 `%USERPROFILE%\.dsh\startup-tuner\`；插件本身不额外写 console 日志。

## FAQ

1. **它会让 DSH 启动变快吗？** 会（1.1.0 起）。`autoTune: true` 时插件会把当前 profile 补丁的 `session-search-sqlite.config.warmup` 设为 `false`，下次冷启动不再在主线程后台全量预热搜索索引。2026-12-29 本机实测关闭预热后阻塞启动的 `readFirstZstdLine/concat` 与 SQLite 事务热点完全消失，主线程提前约 40 秒以上恢复空闲。本插件代码本身仍然不修改 DSH 安装目录、不延迟或禁用任何其它插件；优化只在下次冷启动生效。
2. **默认会不会误杀我的 Node 程序？** 不会。默认 `report` 只报告不杀。即使 `reap`，也只杀同时满足“node.exe + 命令行带 `.dsh\profiles\` 和 `node_modules\` + 启动早于当前宿主 + 父进程已死/复用”的进程，并在杀前二次复核。
3. **为什么 `billion-context` 会变成孤儿？** 旧 DSH 退出时子 Node 服务没有跟着退出，父 PID 消失。本插件把这类“父进程已死”的旧服务识别为孤儿。
4. **会杀当前正在用的 `billion-context` 吗？** 不会：当前活跃服务的父进程是当前宿主 PID，属于当前子进程，被明确排除。
5. **为什么第一次报告显示“热重载”？** 安装/启用插件时 DSH 没有重启，进程年龄超过 20 分钟；热重载只出报告，不写历史。
6. **历史为什么没有增加？** 见上条；完全退出并重新启动 DSH 后会产生第一条冷启动样本。
7. **`process.getCreationTime` 是什么？** Node 的进程创建时间接口；本机 Electron 宿主没有暴露它，插件自动退回 `process.uptime()` 反推，并在报告里标注来源。
8. **我可以只在启动时巡检一次吗？** 可以，设 `orphanIntervalMin: 0`。
9. **配置文件在哪？** 默认值在插件自己的 `cordis.patch.yml`；覆盖值写在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 顶层数组里同 `id` 的 `config` 块。
10. **支持 macOS / Linux 吗？** 计时、MCP、胖目录扫描可用；孤儿进程巡检明确只支持 Windows，其它平台返回 `unsupported`，不会假装成功。
11. **会不会上传我的数据？** 不会。插件零网络请求，所有报告只写本地 `~/.dsh/startup-tuner/`。
12. **MCP 扫描会修改配置吗？** 不会，只读 `mcp_connector.json`；报告里仅列启用的连接和是否疑似 npx 冷启动。
13. **`warmup: false` 会不会让历史会话搜索失效？** 不会。内置 `session-search-sqlite` 的 `stream()` / `searchSession()` 查询前都会 `await this.ready()`；关闭的只是启动期后台全量预热，首次搜索时按需读取并建立索引，活跃会话更新时也会正常同步索引。
14. **自动改 profile 配置安全吗？会不会乱改别的插件？** 插件只定位顶层 `id: session-search-sqlite` 条目并处理 `warmup` 一行，其它条目、注释、顺序保持原样；写前先备份原文件，写时先写临时文件再原子替换；已有 `warmup: false` 时不做任何写入。不确定的结构会报错并保留原样，不会猜测。不想让插件碰配置就把 `autoTune` 设为 `false`。
15. **DSH 升级后优化还在吗？** 在用户 profile 的 `cordis.patch.yml` 里，不在安装目录；升级 DSH 不会主动清掉用户补丁。若未来内置插件改了配置项名字，本插件的 `optimization.status/detail` 会如实显示写入或结构异常，可手动核对。
16. **怎么关掉自动优化？** 在 profile 的 `startup-tuner` 覆盖块里设 `autoTune: false` 并保存，插件热重载后生效；已写入的 `session-search-sqlite` 块不会自动删除，按“恢复默认”手动改回 `true` 或删掉即可。
17. **备份文件在哪、怎么还原？** 在 `%USERPROFILE%\.dsh\startup-tuner\backups\cordis.patch.yml.<时间戳>.bak`，是改动前的逐字节副本。还原：完全退出 DSH，用该 `.bak` 覆盖 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`（或只把 `warmup` 改回 `true`），再启动 DSH。
18. **为什么第六节写“本次已写入优化补丁”但本次启动没有变快？** 插件只能在 DSH 启动并加载到它之后才运行，它写的配置由内置搜索插件在下次启动读取；所以必须再冷启动一次才生效。

## 版本更新简介

| 版本 | 日期 | 一句话变更 |
|---|---|---|
| 1.0.0 | 2026-12-25 | 首个版本：启动计时、历史统计与回退检测、MCP/胖目录扫描、Windows 孤儿进程巡检与可配置回收 |
| 1.1.0 | 2026-12-29 | 自动关闭 `session-search-sqlite` 启动期后台全量预热（`warmup: false`，写前备份、幂等、可回退）；报告新增“启动优化”章节；修复根因：历史会话预热曾阻塞主线程数十秒 |

## 已知限制与安全说明

- **优化在下次冷启动生效**：插件运行在启动之后，无法缩短它所在的那一次进程启动；首次运行写补丁后需再重启一次。其余约 17.5 秒内置原生加载器 `requireBuiltin`、MCP 子进程拉起、YAML/ESM 解析等不在本插件处理范围。
- **关闭搜索预热后首次搜索更慢**：`warmup: false` 是按需建索引，第一次搜索历史会话时才会读取并建索引；不损害搜索结果，只把成本从每次启动挪到首次搜索。
- **自动优化只处理一种已知根因**：只改 profile 补丁的 `session-search-sqlite.config.warmup`，不自动禁用用户插件、不杀当前活进程、不更改 MCP 命令。
- **冷启动计时依赖宿主进程年龄**：Windows 下进程内核对象可能被复用，插件用 20 分钟阈值排除热重载；拿不到时间时写 `null`，绝不编造。
- **孤儿巡检仅 Windows**：依赖 PowerShell `Get-CimInstance Win32_Process`；非 Windows 返回 `unsupported`。
- **只处理 DSH 服务型 node 进程**：命令行不同时匹配 `.dsh\profiles\` 与 `node_modules\` 的 node 进程不会被列为候选。
- **回收不可撤销**：`reap` 会终止孤儿进程，请先以 `report` 观察；插件已做二次复核与失败记录，但不对误配负责。
- **本地隐私**：报告含进程 PID、命令行（可能带本机路径）与插件目录名，只存本地；分享报告前请自行检查路径信息。
- **零凭据**：插件不读取 `.env`、不访问网络、不写注册表、不修改 DSH 安装目录。

## 目录结构与开发

```text
dsh-startup-tuner/
├─ lib/
│  ├─ core.js       纯函数：计时统计、回退、孤儿分类、MCP 分析、建议生成
│  ├─ optimize.js   自动启动优化：幂等写 warmup:false、写前备份、原子替换
│  ├─ winproc.js    Windows 进程枚举与安全回收
│  ├─ scan.js       MCP 配置只读读取、插件目录体积扫描
│  ├─ report.js     Markdown 报告渲染
│  └─ index.js      插件入口、配置 Schema、调度与落盘
├─ tests/           core / winproc / runtime / optimize 四组测试
├─ cordis.patch.yml DSH bundle 默认配置
├─ package.json
├─ INSTALL.md
├─ 软件升级迭代记录.md
├─ LICENSE
└─ version/         每次交付的备份
```

开发/回归测试命令（在插件目录执行）：

```powershell
node --test tests/core.test.mjs tests/winproc.test.mjs tests/runtime.test.mjs tests/optimize.test.mjs
```

> 注意：Node v24 下 `node --test tests/` 传目录会报 `MODULE_NOT_FOUND`，请按上面显式列文件。

## 贡献与许可

- 作者：duma520
- 许可：MIT，见 [LICENSE](LICENSE)
- 提交改动请保持纯函数在 `core.js`、IO 在入口/`winproc.js`/`scan.js`/`optimize.js`，并同步更新 `软件升级迭代记录.md` 与 `version/` 备份。
