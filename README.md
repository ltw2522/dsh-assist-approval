# 帮我审批（dsh-assist-approval）

在 DSH 的权限档位里加第四档 **「帮我审批」**：低风险动作由模型直接放行，中风险只在你的指令确实授权了该动作时才放行，高风险一律拒绝；模型拒绝、超时或不可用时，自动退回 DSH 原生的人工确认。

## 安装

```bash
dsh plugin add dsh-assist-approval@0.1.1
```

- 支持 DSH `0.2.0` – `0.3.x`（`engines.dsh: >=0.2.0-0 <0.4.0-0`）
- 升级 DSH 到 0.3 后，旧版本（0.1.0）不会自动升级，请在插件页点「可更新」或按上面命令重装

安装后重启 DSH，在输入框左下角的权限选择器里就能看到全新的第四档。

## 四档分别是什么

| 档位 | 沙箱 | 审批 | 说明 |
|---|---|---|---|
| 仅可查看 | read-only | 询问 | 只能读，任何写入都要你确认 |
| 工作区内修改 | workspace-write | 询问 | 项目内可写，越界与命令都要你确认 |
| 完全权限 | danger-full-access | 从不询问 | 全部放行，风险自负 |
| **帮我审批** | danger-full-access | 询问 | 沙箱全开，但每次工具调用先由模型审查，模型不管的才问你 |

## 判定口径

模型审查时看到的是一段固定策略，只允许输出四种组合：

- `low + allow`：项目内常规读写、构建、测试、只读查询 → 直接放行
- `medium + allow`：只有当本次会话的用户指令明确授权了这个具体动作、目标与范围时才放行
- `medium + deny` / `high + deny`：退回人工确认；凭据外泄类一律拒绝

另外两类动作**永远不交给模型判断**，直接走人工：

- 删除类命令（`rm -r`、`rmdir`、`Remove-Item`、`del /s`、`DROP TABLE` 等）
- 桌面操作类工具（`desktop_control`、`desktop_sequence`、`computer` 等）

审查用的模型就是当前会话自己的路由，审查超时上限 20 秒；超时按「模型不可用」处理，退回人工。

## 实现要点

- Host 半边挂 `tools/pre-execute` 监听（`prepend: true`，排在原生审批中间件之前），只在预设名为 `assist` 时接管
- `cordis.patch.yml` 用 Loader 补丁原地扩展宿主 `permission` 条目的 `presets`，把原有三档原样抄一遍再追加 `assist`，避免上游新增键被本层盖掉
- Client 半边注入 `conversation.input.permission` 槽位，提供带图标与说明面板的选择器，切换通过 `/permission assist` 命令完成

## 兼容性

- DSH 0.2.2-rc.5：已实测（权限选择器、说明面板、`/permission` 切换均正常）
- DSH 0.3.0-rc.1：已实测（同上，且 `--dump-config` 显示补丁层正确合并）
- 依赖的宿主接口在 0.2.2 与 0.3 之间完全一致：`permissionPresets.current(session)`、`approval`、`llm.stream`、`workingDirectory.ensure(agent, signal)`、`tools/pre-execute` 的 `waterfall` 契约、`conversation.input.permission` 槽位、`permission-presets/catalog-changed` 事件

## 许可证

MIT
