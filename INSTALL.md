# DSH 启动加速插件 · 安装与快速上手

## 三步安装

1. 确认插件目录存在：`%USERPROFILE%\.dsh\plugins\dsh-startup-tuner`（包含 `package.json`、`cordis.patch.yml`、`lib/`）。
2. 在 DSH 中安装该本地目录：`plugin_manager action=install_bundle target="%USERPROFILE%\.dsh\plugins\dsh-startup-tuner"`，确认返回 `application: applied`。
3. 完全退出并重新启动 DSH（或先热重载插件），等待约 10 秒。

## 快速上手

1. 打开报告：`%USERPROFILE%\.dsh\startup-tuner\report-latest.md`。
2. 看第一节“启动计时”、第五节“孤儿进程巡检”和第六节“启动优化（自动应用）”。
   - 1.1.0 起默认 `autoTune: true`：自动把当前 profile 补丁里的 `session-search-sqlite.config.warmup` 设为 `false`（关闭启动期后台全量预热搜索索引，首次搜索按需建索引），写前备份原补丁到 `%USERPROFILE%\.dsh\startup-tuner\backups\`。第一次看到“本次已写入优化补丁（下次冷启动生效）”后，**再完全退出并重启一次 DSH**，第六节应变为“优化已生效（补丁已存在）”。
   - 恢复默认：把 profile 补丁里的 `warmup: false` 改回 `true`（或删掉整个 `session-search-sqlite` 块），并把 `startup-tuner` 配置的 `autoTune` 设为 `false`，保存后重启。也可用 `backups\` 下的 `.bak` 原样覆盖。
3. 首次默认 `orphanPolicy: report`，只报告不杀进程；确认无误后，在 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 顶层数组追加：

   ```yaml
   - id: startup-tuner
     name: "@duma520/dsh-startup-tuner"
     config:
       orphanPolicy: reap
   ```

4. 热重载插件或下次启动后，看报告第五节是否 `结果: reaped`、`verifiedRemoved` 是否等于被回收个数。

## 验证是否生效

- `%USERPROFILE%\.dsh\startup-tuner\report-latest.md` 存在且生成时间接近刚才。
- `latest.json` 的 `record.hostPid` 等于当前 DSH 宿主 PID。
- 孤儿巡检 `guard-latest.json`：`policy` 为当前策略，`action` 为 `reported` / `reaped` / `reap-failed` / `noop`。
- 启动优化：`latest.json` 的 `optimization.status` 为 `applied`（首次写入）或 `already-applied`（已生效）；`%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 末尾有 `session-search-sqlite.config.warmup: false`；`backups\` 中存在修改前 `.bak` 备份。

## 卸载 / 停用

- 临时停用：DSH 插件管理里禁用 `include:startup-tuner`，或在配置写 `enabled: false`。
- 彻底卸载：插件管理里卸载 `@duma520/dsh-startup-tuner`，并删除 profile 配置里本插件的覆盖块。
- 数据目录 `%USERPROFILE%\.dsh\startup-tuner` 可保留作历史，也可自行删除。
- 停止自动优化但保留插件：在 profile 的 `startup-tuner` 配置块里设 `autoTune: false`；已写入的 `warmup: false` 按“恢复默认”手动还原。
