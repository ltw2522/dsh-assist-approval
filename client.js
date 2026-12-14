/**
 * 帮我审批（dsh-assist-approval）—— 浏览器端。
 *
 * 宿主那边（index.js + cordis.patch.yml）已经做了两件事：往权限预设表里加了一档
 * `assist`（沙箱放开、审批仍是询问型），并挂上「模型代审」的 pre-execute 闸门。
 * 这一半只解决“看得见、说得清”：把输入框左下角那颗权限按钮换成自己的一份，
 * 让第四档出现时**带一块说明面板**（图中右侧那块深色卡片），并把每一档的能力
 * 边界写在旁边，用户不用点进去猜。
 *
 * 为什么不直接复用宿主的按钮：宿主那份把预设的 description 当“行内灰字”渲染，
 * 而且是把 detail 塞进同一行（flex:1 + ellipsis），长说明会被压成一条缝。要做成
 * 图上那种“左列表 + 右说明卡”的形态，只能自己接管 `conversation.input.permission`
 * 这个单占位槽（它是 replaceRisk: shadows-shipped-ui 的槽，本来就是给插件遮蔽用的）。
 *
 * 设计上的几条自我约束：
 *   1. 只读宿主给的投影 `permissions`，不缓存自己的“当前档位”；状态永远只有一份；
 *   2. 切换档位必须走会话命令 `/permission <name>`，和宿主原生入口同一条路径，
 *      这样宿主的事件流、持久化、客户端广播都不用我们操心；
 *   3. 危险档（完全访问、auto）保留一次确认，确认文案自己写，不依赖宿主词典；
 *   4. 注册失败就静默退出 —— 宿主那份按钮还在，界面不会因此少一块。
 */

window.__ModuleLoader__.load({
  // 模块 id 必须与 package.json 的 name 完全一致，否则宿主取不到这个模块。
  id: 'dsh-assist-approval',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    /*
     * 浮层必须 portal 到 body：输入框那一条是 docked composer，自带 transform / overflow，
     * 直接在里面 position:fixed 会被裁掉或算到错误的坐标上。react-dom 取不到时退回原地渲染，
     * 至少不会整块消失（大不了位置偏一点）。
     */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      createPortal = null
    }

    /** 有 portal 就挂到 body，没有就原地渲染。 */
    function mountOverlay(node) {
      if (createPortal === null || typeof document === 'undefined') return node
      return createPortal(node, document.body)
    }

    /* ==================== 一、常量与文案 ==================== */

    // 插件自己的 i18n 命名空间；与宿主内置的 permission.access 分开，
    // 因为宿主那个命名空间注册过 zh 之后再注册会直接抛错。
    const NS = 'assist-approval'

    // 需要二次确认的档位：放开沙箱却不拦命令，代价最大，必须让用户显式点一下。
    const DANGER_PRESETS = new Set(['danger-full-access', 'auto'])

    // 行高与面板宽度都用常量，说明面板要按“鼠标在第几行”做纵向对齐，必须有确定值。
    const ROW_HEIGHT = 30
    const LIST_WIDTH = 208
    const DETAIL_WIDTH = 316

    const ZH = {
      'trigger.aria': '权限模式',
      'panel.description': '说明',
      'confirm.title': '切换到完全权限？',
      'confirm.description': '完全权限下模型可以直接读写任意路径、执行任意命令，不再有沙箱与审批拦截。请确认你信任当前会话的任务。',
      'confirm.acknowledge': '我了解上述风险',
      'confirm.enable': '启用',
      'confirm.cancel': '取消',
      'option.readOnly': '仅可查看',
      'option.workspaceWrite': '工作区内修改',
      'option.fullAccess': '完全权限',
      'option.auto': '自动审查',
      'option.assist': '帮我审批',
      'badge.auto': 'EXP',
      'desc.readOnly': '只能读取文件、回答与检索；任何写入、执行都要先经你同意。',
      'desc.workspaceWrite': '允许在项目工作区内改文件、跑命令；项目外访问与危险操作仍要你同意。',
      'desc.fullAccess': '不设沙箱：任意路径可读写、任意命令可执行，只有删除类动作还会确认。',
      'desc.auto': '无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型审查。',
      'desc.assist': '在本项目内创建、修改、删除文件无需确认；项目外文件访问、技能读取与常规命令直接放行；危险命令（提权、杀进程、改权限、对外发布等）由模型代为审批，模型拒绝或不可用时再请你确认；删除命令与桌面操作仍需你亲自确认。',
    }

    const EN = {
      'trigger.aria': 'Permission mode',
      'panel.description': 'What it does',
      'confirm.title': 'Switch to Full access?',
      'confirm.description': 'Full access lets the model read and write any path and run any command with no sandbox and no approval gate. Confirm only if you trust this session.',
      'confirm.acknowledge': 'I understand the risk',
      'confirm.enable': 'Enable',
      'confirm.cancel': 'Cancel',
      'option.readOnly': 'Read only',
      'option.workspaceWrite': 'Workspace write',
      'option.fullAccess': 'Full access',
      'option.auto': 'Auto review',
      'option.assist': 'Review for me',
      'badge.auto': 'EXP',
      'desc.readOnly': 'Read files and answer questions only; every write or command needs your approval.',
      'desc.workspaceWrite': 'Edit files and run commands inside the project workspace; outside access and dangerous actions still need you.',
      'desc.fullAccess': 'No sandbox: any path, any command; only deletions still ask.',
      'desc.auto': 'Runs without a sandbox; the same model reviews each native and inner PTC call before it runs.',
      'desc.assist': 'File create/edit/delete inside this project needs no confirmation; outside-file access, skill reads and routine commands pass through; dangerous commands (privilege escalation, killing processes, permission changes, publishing) are approved by the model, and you are asked only when the model refuses or is unavailable; deletions and desktop actions still need you.',
    }

    /* ==================== 二、样式 ==================== */

    // 样式一次性挂在 head 上，卸载时由 ctx.effect 收回。
    // 颜色全部走主题变量，深浅色主题不用分别处理；只有说明卡是刻意的深色浮层，
    // 因为它在图上就是一块“压在界面上面”的提示，不需要跟随主题。
    const CSS = `
.asst-trigger{border-radius:var(--dsw-radius-sm);min-width:0;max-width:220px;height:28px;color:var(--dsw-alias-label-secondary);cursor:pointer;background:0 0;border:none;outline:none;align-items:center;gap:4px;padding:0 4px 0 8px;font-size:13px;font-weight:500;line-height:20px;display:inline-flex}
.asst-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.asst-trigger:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}
.asst-trigger:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}
.asst-trigger-icon{flex:none;display:inline-flex}
.asst-trigger-icon svg,.asst-row-icon svg{width:14px;height:14px;display:block}
.asst-trigger-label{text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}
.asst-chevron{color:var(--dsw-alias-label-caption);flex:none;display:inline-flex;transition:transform .12s}
.asst-chevron[data-open="true"]{transform:rotate(180deg)}
.asst-popup{position:fixed;z-index:60;display:flex;align-items:flex-start;gap:8px}
.asst-list{width:${LIST_WIDTH}px;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-base,#fff);border:.5px solid var(--dsw-alias-line-regular,rgba(0,0,0,.1));box-shadow:0 8px 28px rgba(0,0,0,.16);display:flex;flex-direction:column}
.asst-row{display:flex;align-items:center;gap:8px;height:${ROW_HEIGHT - 4}px;padding:0 8px;border:none;background:0 0;border-radius:6px;cursor:pointer;text-align:left;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;font-family:inherit}
.asst-row:hover,.asst-row[data-hover="true"]{background:var(--dsw-alias-interactive-bg-hover)}
.asst-row-icon{flex:none;display:inline-flex;color:var(--dsw-alias-label-secondary)}
.asst-row-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asst-badge{flex:none;font-size:8px;font-weight:600;letter-spacing:.2px;color:var(--dsw-alias-label-tertiary);align-self:flex-start;margin-top:1px}
.asst-check{flex:none;display:inline-flex;color:var(--dsw-alias-label-primary)}
.asst-check svg{width:14px;height:14px;display:block}
.asst-detail{width:${DETAIL_WIDTH}px;padding:10px 12px;border-radius:10px;background:rgba(32,32,34,.96);color:rgba(255,255,255,.86);font-size:12px;line-height:1.72;box-shadow:0 8px 28px rgba(0,0,0,.24);white-space:pre-wrap}
.asst-detail-title{display:block;margin-bottom:4px;font-size:11px;letter-spacing:.3px;color:rgba(255,255,255,.5)}
.asst-confirm{width:${LIST_WIDTH + DETAIL_WIDTH + 8}px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-base,#fff);border:.5px solid var(--dsw-alias-line-regular,rgba(0,0,0,.1));box-shadow:0 8px 28px rgba(0,0,0,.16);color:var(--dsw-alias-label-primary);font-size:12px}
.asst-confirm-title{font-size:13px;font-weight:600;margin-bottom:6px}
.asst-confirm-desc{color:var(--dsw-alias-label-secondary);line-height:1.7;margin-bottom:10px}
.asst-confirm-ack{display:flex;align-items:center;gap:6px;margin-bottom:10px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.asst-confirm-actions{display:flex;justify-content:flex-end;gap:8px}
.asst-btn{height:26px;padding:0 12px;border-radius:6px;font-size:12px;font-family:inherit;cursor:pointer;border:.5px solid var(--dsw-alias-line-regular,rgba(0,0,0,.12));background:0 0;color:var(--dsw-alias-label-primary)}
.asst-btn:disabled{cursor:default;color:var(--dsw-alias-label-dimmed)}
.asst-btn-primary{border-color:transparent;background:var(--dsw-alias-state-business-primary,#2f6fed);color:#fff}
.asst-btn-primary:disabled{background:var(--dsw-alias-label-dimmed)}
`

    /** 往 head 里插一段插件自有样式，返回卸载函数交给 ctx.effect 托管。 */
    function injectStyles() {
      const id = `${NS}/client.css`
      const existing = document.querySelector(`style[data-plugin-css="${id}"]`)
      if (existing !== null) return () => {}
      const tag = document.createElement('style')
      tag.dataset.plugin = NS
      tag.dataset.pluginCss = id
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => { tag.remove() }
    }

    /* ==================== 三、图标 ==================== */

    // 统一是 16×16、1.3px 描边、currentColor：和宿主权限按钮的线条图标同一口径，
    // 换成别的粗细会在同一行里显得凸。
    const svgProps = {
      viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true,
    }

    /** 盾牌外框：所有权限档位的共同底座。 */
    function shieldFrame(children, mark) {
      return h('svg', svgProps, [
        h('path', {
          key: 'frame',
          d: 'M8 1.9 3.2 3.9v4.2c0 2.9 2 5.2 4.8 6 2.8-.8 4.8-3.1 4.8-6V3.9L8 1.9Z',
        }),
        mark === undefined ? null : h('path', { key: 'mark', d: mark }),
        ...children,
      ])
    }

    /** 按档位给图标：形状差异只靠盾牌里的符号区分，避免整排图标风格不齐。 */
    function PresetIcon({ preset }) {
      if (preset === 'workspace-write') return shieldFrame([], 'M6.1 8.1 7.5 9.5 10.1 6.4')
      if (preset === 'danger-full-access') {
        return h('svg', svgProps, [
          h('path', { key: 'f', d: 'M8 1.9 3.2 3.9v4.2c0 2.9 2 5.2 4.8 6 2.8-.8 4.8-3.1 4.8-6V3.9L8 1.9Z' }),
          h('path', { key: 'a', d: 'M8 6v2.4' }),
          h('path', { key: 'b', d: 'M8 10.6v.1' }),
        ])
      }
      if (preset === 'auto') return shieldFrame([], 'M8 5.4v5.2')
      if (preset === 'assist') {
        // 「帮我审批」：盾牌内一枚对勾 —— 代理人替你把关后给出放行的意思
        return shieldFrame([], 'M5.9 8 7.4 9.5 10.4 6')
      }
      // read-only：盾牌内一支放大镜
      return h('svg', svgProps, [
        h('path', { key: 'f', d: 'M8 1.9 3.2 3.9v4.2c0 2.9 2 5.2 4.8 6 2.8-.8 4.8-3.1 4.8-6V3.9L8 1.9Z' }),
        h('circle', { key: 'c', cx: 6.9, cy: 6.9, r: 1.5 }),
        h('path', { key: 'l', d: 'M8 8 9.6 9.6' }),
      ])
    }

    /** 行尾的对勾。 */
    function CheckIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M3.4 8.6 6.2 11.3 12.6 4.9' }))
    }

    /** 下拉开合的指示箭头。 */
    function ChevronIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4.5 6.4 8 9.9l3.5-3.5' }))
    }

    /* ==================== 四、目录（预设表） ==================== */

    /**
     * 预设表只在打开面板时才需要，但它变化不频繁，所以做成一个极简的可订阅快照：
     *   getSnapshot()  —— 当前值（null = 还没拿到）
     *   subscribe(fn)  —— 变更通知，返回退订函数
     *   refresh()      —— 重新向宿主要一次
     * 和宿主那套 PermissionCatalogDirectory 相比少了 generation 处理：
     * 我们的数据只在打开时读、失败就显示空，不需要跨连接代际的强一致。
     */
    function createCatalogStore(remote) {
      let value = null
      const listeners = new Set()
      const store = {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
      const publish = next => {
        value = next
        for (const listener of [...listeners]) listener()
      }
      store.refresh = async () => {
        try {
          const result = await remote.permissionPresets.catalog()
          publish(result?.ok === true ? result.value : null)
        } catch {
          publish(null)
        }
      }
      return store
    }

    /* ==================== 五、组件 ==================== */

    /** 一次读取：档位名 → 显示名 / 图标 / 说明 / 徽标。集中在这里，行与说明面板共用同一份。 */
    function describeOption(option, t) {
      const value = option.value
      const name = typeof option.name === 'string' && option.name.length > 0 ? option.name : value
      const label = value === 'auto' ? t('option.auto') : value === 'assist' ? t('option.assist') : name
      const description = value === 'auto'
        ? t('desc.auto')
        : typeof option.description === 'string' && option.description.length > 0
          ? option.description
          : t(`desc.${value === 'read-only' ? 'readOnly' : value === 'workspace-write' ? 'workspaceWrite' : value === 'danger-full-access' ? 'fullAccess' : 'assist'}`)
      return {
        value,
        label,
        description,
        badge: value === 'auto' ? t('badge.auto') : undefined,
      }
    }

    /**
     * 权限选择器本体。
     *
     * props 全部来自槽位：
     *   locked        —— 宿主给的锁（会话不可改时置灰）
     *   select        —— 我们自己在 inject 里封好的动作，内部是 /permission 命令
     *   useProjection —— 标准 hook，读宿主 permissions 投影的 currentValue
     */
    function PermissionSelect({ locked, select, useProjection, t, catalogStore }) {
      const selection = useProjection('permissions')
      const catalog = useSyncExternalStore(catalogStore.subscribe, catalogStore.getSnapshot)

      const [open, setOpen] = useState(false)
      const [hover, setHover] = useState(null)
      const [confirming, setConfirming] = useState(null)
      const [acknowledged, setAcknowledged] = useState(false)
      const [rect, setRect] = useState(null)
      const triggerRef = useRef(null)

      const currentValue = selection?.currentValue
      const options = catalog?.options ?? null

      // 目录还没拿到时顺手补一次请求：null 表示“未知”，不是“空”
      useEffect(() => {
        if (catalog === null) void catalogStore.refresh()
      }, [catalog, catalogStore])

      // 打开期间跟着触发器走：滚动、缩放、侧栏展开都要重算位置，
      // 否则面板会飘在旧坐标上（输入框是固定底栏，滚动消息区时它不动，但窗口会动）
      useEffect(() => {
        if (!open) { setRect(null); return }
        const measure = () => {
          const el = triggerRef.current
          if (el === null) return
          setRect(el.getBoundingClientRect())
        }
        measure()
        window.addEventListener('resize', measure)
        window.addEventListener('scroll', measure, true)
        return () => {
          window.removeEventListener('resize', measure)
          window.removeEventListener('scroll', measure, true)
        }
      }, [open])

      // 点外部关闭 / Esc 关闭：用捕获阶段，避免被中间的 stopPropagation 拦住
      useEffect(() => {
        if (!open) return
        const onDown = event => {
          const el = triggerRef.current
          if (el !== null && event.target instanceof Node && el.contains(event.target)) return
          if (event.target instanceof Node && event.target.closest?.('.asst-popup') !== null) return
          setOpen(false)
        }
        const onKey = event => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [open])

      // 档位被外部（另一个窗口、/permission 命令）改掉时，把本地面板状态清干净
      useEffect(() => {
        if (open) return
        setConfirming(null)
        setAcknowledged(false)
        setHover(null)
      }, [open, currentValue])

      const items = useMemo(() => (options ?? []).map(option => describeOption(option, t)), [options, t])

      const commit = useCallback(id => {
        setOpen(false)
        setConfirming(null)
        setAcknowledged(false)
        if (id === currentValue) return
        // 切换永远走宿主命令：它负责落事件、广播、持久化，我们自己不维护镜像状态
        void Promise.resolve(select(id)).catch(() => {})
      }, [currentValue, select])

      const choose = useCallback(id => {
        if (DANGER_PRESETS.has(id)) {
          setConfirming(id)
          setAcknowledged(false)
          return
        }
        commit(id)
      }, [commit])

      if (currentValue === undefined || catalog === null) return null

      const current = items.find(item => item.value === currentValue)
      const currentLabel = current?.label ?? currentValue
      const disabled = locked === true

      const trigger = h('button', {
        type: 'button',
        ref: triggerRef,
        className: 'asst-trigger',
        'aria-label': t('trigger.aria'),
        'aria-expanded': open,
        disabled,
        onClick: () => setOpen(value => !value),
      }, [
        h('span', { key: 'icon', className: 'asst-trigger-icon' }, h(PresetIcon, { preset: currentValue })),
        h('span', { key: 'label', className: 'asst-trigger-label' }, currentLabel),
        h('span', { key: 'chev', className: 'asst-chevron', 'data-open': String(open) }, h(ChevronIcon)),
      ])

      if (!open || rect === null) return trigger

      // 面板挂在触发器正上方，整体右对齐到列表宽度；说明卡再往右排，
      // 这样鼠标停在某一行时，说明卡正好落在它右边（就是图上那个位置）
      const popupStyle = {
        left: `${Math.max(8, Math.min(rect.left, window.innerWidth - LIST_WIDTH - DETAIL_WIDTH - 32))}px`,
        bottom: `${Math.max(8, window.innerHeight - rect.top + 6)}px`,
      }

      if (confirming !== null) {
        return h(React.Fragment, null, trigger, mountOverlay(h('div', { className: 'asst-popup', style: popupStyle },
          h('div', { className: 'asst-confirm', role: 'dialog', 'aria-modal': 'false' }, [
            h('div', { key: 't', className: 'asst-confirm-title' }, t('confirm.title')),
            h('div', { key: 'd', className: 'asst-confirm-desc' }, t('confirm.description')),
            h('label', { key: 'a', className: 'asst-confirm-ack' }, [
              h('input', {
                key: 'i', type: 'checkbox', checked: acknowledged,
                onChange: event => setAcknowledged(event.target.checked),
              }),
              h('span', { key: 's' }, t('confirm.acknowledge')),
            ]),
            h('div', { key: 'x', className: 'asst-confirm-actions' }, [
              h('button', {
                key: 'c', type: 'button', className: 'asst-btn',
                onClick: () => { setConfirming(null); setAcknowledged(false) },
              }, t('confirm.cancel')),
              h('button', {
                key: 'e', type: 'button', className: 'asst-btn asst-btn-primary',
                disabled: !acknowledged,
                onClick: () => commit(confirming),
              }, t('confirm.enable')),
            ]),
          ]))))
      }

      // 说明面板只在“当前指向的那一行”有说明时出现；行高固定，
      // 用 hover 下标乘行高就能让它和那一行顶部对齐
      const focusIndex = items.findIndex(item => item.value === (hover ?? currentValue))
      const focus = focusIndex >= 0 ? items[focusIndex] : undefined

      const rows = items.map((item, index) => h('button', {
        key: item.value,
        type: 'button',
        className: 'asst-row',
        'data-hover': String(index === focusIndex),
        onMouseEnter: () => setHover(item.value),
        onFocus: () => setHover(item.value),
        onClick: () => choose(item.value),
      }, [
        h('span', { key: 'i', className: 'asst-row-icon' }, h(PresetIcon, { preset: item.value })),
        h('span', { key: 'l', className: 'asst-row-label' }, item.label),
        item.badge === undefined ? null : h('span', { key: 'b', className: 'asst-badge' }, item.badge),
        item.value === currentValue ? h('span', { key: 'c', className: 'asst-check' }, h(CheckIcon)) : null,
      ]))

      const detail = focus === undefined ? null : h('div', {
        className: 'asst-detail',
        style: { marginTop: `${Math.max(0, focusIndex) * ROW_HEIGHT + 4}px` },
        role: 'note',
      }, [
        h('span', { key: 'h', className: 'asst-detail-title' }, t('panel.description')),
        focus.description,
      ])

      return h(React.Fragment, null, trigger, mountOverlay(h('div', { className: 'asst-popup', style: popupStyle }, [
        h('div', { key: 'list', className: 'asst-list', role: 'menu' }, rows),
        detail,
      ])))
    }

    /* ==================== 六、装配 ==================== */

    return {
      inject: ['slots', 'locale', 'sessions', 'remote'],
      apply(ctx) {
        // 词典：只放中英两套，其余语言回落中文（插件自身的说明文案，不跟着宿主语言变来变去）
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'assist-approval: locale')
        ctx.effect(injectStyles, 'assist-approval: styles')

        // 预设表：一个实例，所有会话共用
        const catalogStore = createCatalogStore(ctx.remote)
        void catalogStore.refresh()
        // 宿主在预设变化（比如另一个插件注册了 auto）时广播，这里跟着刷新
        ctx.effect(() => ctx.remote.$on('permission-presets/catalog-changed', () => {
          void catalogStore.refresh()
        }), 'assist-approval: catalog')

        /**
         * 单占位槽被遮蔽：priority 高于宿主那份（0），保证绘制的是我们。
         * 失败不抛 —— 宿主那份按钮还在，界面至少不会凭空少一块。
         */
        ctx.effect(() => {
          try {
            return ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({
              name: 'conversation.input.permission',
              id: 'assist-permission-select',
              priority: 10,
              locale: NS,
              inject: sessionId => ({
                // 会话命令是宿主唯一的写入口；它内部会 setSandboxMode / setApprovalPolicy
                select: preset => ctx.sessions.binding(sessionId).session.command(`/permission ${preset}`),
                catalogStore,
              }),
            }, PermissionSelect))
          } catch {
            return () => {}
          }
        }, 'assist-approval: permission select')
      },
    }
  },
})
