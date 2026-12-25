/**
 * Web 客户端半：在设置页注册「图像与视频生成」分区。
 *
 * 设置页只做两件事（全部是静态逻辑，不调用 LLM）：
 *   - 显示 ComfyUI 运行状态，启动/关闭本插件拉起或接管的服务，在线时打开网页
 *   - 为文生图、图生图、文生视频、图生视频四类能力各选一个模型
 * 模型检索、安装与工作流导入都在会话里由助手完成，设置页不提供这些入口。
 *
 * 样式使用 host 的 DSH 主题变量；UI 规范见 docs/ui-standard.md。
 * 这个文件是 DSH 的客户端 bundle 格式（window.__ModuleLoader__.load + factory），
 * 不经过打包器；只 require 平台内置的 react。
 */
window.__ModuleLoader__.load({
  id: '@kittensleepwalk/dsh-vision-generation',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var API = '/dsh-vision-generation/api'
    var SETTINGS_SECTION_ID = 'ks-image-generation'

    function call(path, body) {
      var options = { headers: { Accept: 'application/json' }, cache: 'no-store' }
      if (body !== undefined) {
        options.method = 'POST'
        options.headers['Content-Type'] = 'application/json'
        options.body = JSON.stringify(body)
      }
      return fetch(API + path, options).then(function (response) {
        return response.text().then(function (raw) {
          var json = null
          if (raw) {
            try { json = JSON.parse(raw) } catch (parseError) { json = null }
          }
          if (!json || typeof json !== 'object') {
            var hint = response.status === 404
              ? '插件接口不可用（HTTP 404）：当前运行的插件可能尚未激活或版本过旧，请重启 DSH 后生效'
              : '接口返回了非 JSON 内容（HTTP ' + response.status + '）' + (raw ? '：' + raw.slice(0, 120) : '')
            throw new Error(hint)
          }
          if (json.ok === false) throw new Error(json.error || json.message || ('HTTP ' + response.status))
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return json
        })
      })
    }

    /**
     * 跨插件「释放显存」总线（协议 v1）：放在 window 上，各插件注册自己的卸载 handler。
     * 任何一方的「释放显存」按钮调用 release() 时都会并发触发全部 handler；
     * 单个 handler 抛错或超时只记为失败，不影响其他插件。
     * 与 dsh-local-llm/lib/client.js 内联的是同一份协议；若已有不兼容版本则不覆盖。
     */
    var VRAM_BUS_KEY = '__DSH_VRAM_RELEASE__'
    var VRAM_BUS_VERSION = 1
    var VRAM_RELEASE_TIMEOUT_MS = 12000

    function getVramBus() {
      if (typeof window === 'undefined') return null
      var existing = window[VRAM_BUS_KEY]
      if (existing) return existing.version === VRAM_BUS_VERSION ? existing : null
      var handlers = {}
      var bus = {
        version: VRAM_BUS_VERSION,
        handlers: handlers,
        register: function (id, fn) {
          if (!id || typeof fn !== 'function') return function () {}
          handlers[id] = fn
          return function () {
            if (handlers[id] === fn) delete handlers[id]
          }
        },
        release: function (timeoutMs) {
          var ids = Object.keys(handlers)
          if (!ids.length) return Promise.resolve({ ok: false, results: [] })
          var limit = timeoutMs || VRAM_RELEASE_TIMEOUT_MS
          var tasks = ids.map(function (id) {
            var fn = handlers[id]
            return new Promise(function (resolve) {
              var settled = false
              var timer = setTimeout(function () {
                if (settled) return
                settled = true
                resolve({ id: id, ok: false, message: '', error: '释放超时' })
              }, limit)
              Promise.resolve()
                .then(function () { return fn() })
                .then(function (value) {
                  var ok = value === true || (value && value.ok === true)
                  var message = value && typeof value === 'object' && typeof value.message === 'string' ? value.message : ''
                  return { id: id, ok: ok, message: message }
                }, function (error) {
                  return { id: id, ok: false, message: '', error: String((error && error.message) || error || '释放失败') }
                })
                .then(function (result) {
                  if (settled) return
                  settled = true
                  clearTimeout(timer)
                  resolve(result)
                })
            })
          })
          return Promise.all(tasks).then(function (results) {
            return {
              ok: results.length > 0 && results.every(function (item) { return item.ok }),
              results: results
            }
          })
        }
      }
      window[VRAM_BUS_KEY] = bus
      return bus
    }

    /** 调用宿主接口释放 vision 已登记的全部 ComfyUI 引擎（生图/视频同引擎）。 */
    function releaseVisionVram() {
      return call('/vram/release', {}).then(function (json) {
        var failed = Array.isArray(json.failed) ? json.failed : []
        return { ok: failed.length === 0, message: json.text || '' }
      })
    }

    var SETTINGS_CSS = `
.ksv-frame{--ksv-line:var(--dsw-alias-border-l2,rgba(127,127,127,.24));--ksv-fill:var(--dsw-alias-fill-subtle,rgba(127,127,127,.055));--ksv-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.11));--ksv-text:var(--dsw-alias-label-primary,var(--dsh-text-primary,inherit));--ksv-muted:var(--dsw-alias-label-secondary,var(--dsh-text-secondary,#6b7280));--ksv-ok:var(--dsw-alias-state-success-primary,#16a34a);--ksv-danger:var(--dsw-alias-danger,#dc2626);--ksv-menu:var(--dsw-alias-bg-elevated,var(--dsh-bg-elevated,Canvas));position:relative;box-sizing:border-box;width:100%;max-width:960px;margin:0 auto;padding:0 24px 48px;color:var(--ksv-text);font-size:13px;line-height:1.55;text-align:left;font-variant-numeric:tabular-nums;}
.ksv-frame *,.ksv-frame *::before,.ksv-frame *::after{box-sizing:border-box}
.ksv-masthead{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;padding:8px 0 18px;border-bottom:1px solid var(--ksv-line)}
.ksv-title{margin:0 0 6px;font-size:24px;line-height:1.25;font-weight:600;letter-spacing:.01em}
.ksv-lede{margin:0;max-width:60ch;color:var(--ksv-muted);font-size:13px}
.ksv-seal{flex:0 0 auto;width:66px;height:66px;border-radius:50%;display:block;object-fit:cover;filter:drop-shadow(0 2px 6px rgba(0,0,0,.2));user-select:none}
.ksv-section-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin:26px 0 10px}
.ksv-h2{margin:0;font-size:14px;font-weight:600;letter-spacing:.02em}
.ksv-count{color:var(--ksv-muted);font-size:12px;white-space:nowrap}
.ksv-panel{border:1px solid var(--ksv-line);border-radius:14px;background:var(--ksv-fill)}
.ksv-service-bay{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px 24px;padding:16px 18px}
.ksv-service-main{display:flex;align-items:flex-start;gap:10px;min-width:220px;flex:1 1 300px}
.ksv-status-dot{width:8px;height:8px;border-radius:50%;margin-top:6px;background:var(--ksv-muted);flex:0 0 auto}
.ksv-status-dot[data-tone=ok]{background:var(--ksv-ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ksv-ok) 13%,transparent)}
.ksv-status-dot[data-tone=error]{background:var(--ksv-danger)}
.ksv-service-label{font-size:14px;font-weight:600;line-height:1.4}
.ksv-service-detail{color:var(--ksv-muted);font-size:12px;line-height:1.5;margin-top:2px;overflow-wrap:anywhere}
.ksv-service-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ksv-switch{display:inline-flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--ksv-line);border-radius:999px;background:var(--ksv-fill)}
.ksv-switch-btn{appearance:none;-webkit-appearance:none;border:0;border-radius:999px;background:transparent;color:var(--ksv-muted);font:inherit;font-size:12px;line-height:1;padding:8px 12px;cursor:pointer;white-space:nowrap;transition:background 140ms ease,color 140ms ease}
.ksv-switch-btn:hover:not(:disabled){color:var(--ksv-text);background:var(--ksv-hover)}
.ksv-switch-btn[data-active=true]{background:color-mix(in srgb,var(--ksv-ok) 12%,transparent);color:var(--ksv-ok);font-weight:600}
.ksv-switch-btn:disabled{opacity:.52;cursor:default}
.ksv-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 13px;border:1px solid var(--ksv-line);border-radius:8px;background:transparent;color:var(--ksv-text);font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:background 140ms ease,border-color 140ms ease}
.ksv-btn:hover:not(:disabled){background:var(--ksv-hover)}
.ksv-btn[data-primary=true]{border-color:color-mix(in srgb,var(--ksv-ok) 40%,var(--ksv-line));background:color-mix(in srgb,var(--ksv-ok) 8%,transparent);color:var(--ksv-ok)}
.ksv-btn[data-primary=true]:hover:not(:disabled){background:color-mix(in srgb,var(--ksv-ok) 14%,transparent)}
.ksv-btn:disabled{opacity:.48;cursor:default}
.ksv-btn:focus-visible,.ksv-switch-btn:focus-visible,.ksv-select:focus-visible,.ksv-fold-head:focus-visible{outline:2px solid color-mix(in srgb,var(--ksv-ok) 65%,var(--ksv-text));outline-offset:2px}
.ksv-cap-list{padding:2px 18px 4px}
.ksv-cap-row{display:grid;grid-template-columns:minmax(180px,1fr) minmax(220px,1.1fr);gap:10px 24px;align-items:center;padding:14px 0;border-bottom:1px solid var(--ksv-line)}
.ksv-cap-row:last-child{border-bottom:0}
.ksv-cap-name{font-size:13px;font-weight:600}
.ksv-cap-desc{font-size:12px;color:var(--ksv-muted);margin-top:2px;line-height:1.5}
.ksv-cap-control{display:flex;flex-direction:column;gap:5px;min-width:0}
.ksv-select-wrap{position:relative;min-width:0;width:100%}
.ksv-select{appearance:none;-webkit-appearance:none;display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;min-width:0;height:36px;padding:0 11px;border:1px solid var(--ksv-line);border-radius:9px;background:var(--ksv-menu);color:var(--ksv-text);font:inherit;font-size:12px;line-height:1;cursor:pointer;text-align:left;transition:background 140ms ease,border-color 140ms ease}
.ksv-select:hover:not(:disabled){background:var(--ksv-hover)}
.ksv-select[aria-expanded=true]{border-color:color-mix(in srgb,var(--ksv-ok) 48%,var(--ksv-line));background:var(--ksv-hover)}
.ksv-select:disabled{opacity:.48;cursor:default}
.ksv-select-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ksv-select-value[data-placeholder=true]{color:var(--ksv-muted)}
.ksv-chevron{flex:0 0 auto;width:6px;height:6px;margin:0 2px 3px 0;border-right:1.5px solid var(--ksv-muted);border-bottom:1.5px solid var(--ksv-muted);transform:rotate(45deg);transition:transform 120ms ease,margin 120ms ease}
.ksv-select[aria-expanded=true] .ksv-chevron,.ksv-fold[data-open=true] .ksv-chevron{transform:rotate(225deg);margin-bottom:-2px}
.ksv-select-menu{position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:30;padding:4px;border:1px solid var(--ksv-line);border-radius:11px;background:var(--ksv-menu);box-shadow:0 10px 28px rgba(0,0,0,.16);max-height:240px;overflow:auto}
.ksv-select-option{appearance:none;-webkit-appearance:none;display:flex;width:100%;align-items:center;justify-content:space-between;gap:12px;padding:8px 9px;border:0;border-radius:8px;background:transparent;color:var(--ksv-text);font:inherit;font-size:12px;line-height:1.3;text-align:left;cursor:pointer}
.ksv-select-option:hover,.ksv-select-option:focus-visible{background:var(--ksv-hover);outline:none}
.ksv-select-option[data-selected=true]{color:var(--ksv-ok)}
.ksv-option-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.ksv-option-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.ksv-select-option[data-selected=true] .ksv-option-name{font-weight:600}
.ksv-option-meta{font-size:11px;color:var(--ksv-muted);font-weight:400}
.ksv-option-check{flex:0 0 auto;font-size:11px}
.ksv-hint{font-size:11px;line-height:1.45;color:var(--ksv-muted)}
.ksv-hint[data-tone=error]{color:var(--ksv-danger)}
.ksv-notice{margin-top:12px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--ksv-danger) 35%,var(--ksv-line));border-radius:10px;color:var(--ksv-danger);background:color-mix(in srgb,var(--ksv-danger) 7%,transparent);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.ksv-notice[data-tone=info]{border-color:var(--ksv-line);color:var(--ksv-muted);background:var(--ksv-fill)}
.ksv-empty{display:flex;align-items:center;gap:10px;padding:18px;color:var(--ksv-muted);font-size:12px}
.ksv-mark{display:block;flex:0 0 auto;object-fit:contain;opacity:.85}
.ksv-mark-cloud{width:22px;height:22px}
.ksv-fold{margin-top:16px;border:1px solid var(--ksv-line);border-radius:14px;background:var(--ksv-fill)}
.ksv-fold-head{appearance:none;-webkit-appearance:none;display:flex;align-items:center;gap:10px;width:100%;padding:12px 16px;border:0;border-radius:14px;background:transparent;color:var(--ksv-text);font:inherit;text-align:left;cursor:pointer}
.ksv-fold-head:hover{background:var(--ksv-hover)}
.ksv-fold-title{font-size:12px;font-weight:600}
.ksv-fold-summary{margin-left:auto;color:var(--ksv-muted);font-size:11px;white-space:nowrap}
.ksv-fold-body{padding:0 16px 14px 48px}
.ksv-note-mark{width:22px;height:22px}
.ksv-note-text{margin:0;max-width:74ch;color:var(--ksv-muted);font-size:12px;line-height:1.65}
@media (max-width:720px){
.ksv-frame{padding:0 16px 40px}
.ksv-masthead{gap:16px}
.ksv-title{font-size:20px}
.ksv-seal{width:54px;height:54px}
.ksv-service-controls{width:100%}
.ksv-cap-row{grid-template-columns:1fr;gap:8px;padding:13px 0}
.ksv-fold-body{padding-left:16px}
}
@media (prefers-reduced-motion:reduce){
.ksv-switch-btn,.ksv-btn,.ksv-select,.ksv-chevron{transition:none}
}
`

    function mountVisionSettingsStyle() {
      if (typeof document === 'undefined') return null
      var id = 'dsh-vision-settings-css'
      var existing = document.getElementById(id)
      if (existing) {
        if (existing.textContent !== SETTINGS_CSS) existing.textContent = SETTINGS_CSS
        return existing
      }
      var style = document.createElement('style')
      style.id = id
      style.textContent = SETTINGS_CSS
      ;(document.head || document.documentElement).appendChild(style)
      return style
    }

    var ASSET_VERSIONS = { 'sigil-mark': 3, 'sigil-mark-line': 3, 'sigil-mark-flame': 3 }

    function assetUrl(name) {
      var version = ASSET_VERSIONS[name] || 1
      return API + '/asset?name=' + encodeURIComponent(name) + '&v=' + version
    }

    /**
     * 简徽（SigilMark）：设置导航左侧的图标，取自用户提供的「小型logo (2).png」。
     * 双层 CSS mask：线稿层承接 currentColor，随导航文字在浅/深色主题下变化；
     * 火焰层保留原图的橙色 #F47910。只出现于设置导航，不与守夜框右上角的月印互换。
     */
    function SigilMark(props) {
      var size = props && Number(props.size) > 0 ? Number(props.size) : 16
      var lineMask = 'url("' + assetUrl('sigil-mark-line') + '")'
      var flameMask = 'url("' + assetUrl('sigil-mark-flame') + '")'
      function layer(mask, color) {
        return h('span', {
          'aria-hidden': 'true',
          style: {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            backgroundColor: color,
            WebkitMaskImage: mask,
            maskImage: mask,
            WebkitMaskRepeat: 'no-repeat',
            maskRepeat: 'no-repeat',
            WebkitMaskPosition: 'center',
            maskPosition: 'center',
            WebkitMaskSize: 'contain',
            maskSize: 'contain'
          }
        })
      }
      return h('span', {
        'aria-hidden': 'true',
        style: {
          position: 'relative',
          display: 'inline-block',
          width: size,
          height: size,
          flex: '0 0 auto',
          verticalAlign: 'middle'
        }
      }, layer(lineMask, 'currentColor'), layer(flameMask, '#F47910'))
    }

    function errorText(err) {
      return String((err && err.message) || err || '未知错误')
    }

    function hideBrokenImage(event) {
      if (event && event.currentTarget) event.currentTarget.style.display = 'none'
    }

    function Notice(props) {
      if (!props.message) return null
      var tone = props.tone || 'error'
      return h(
        'div',
        {
          className: 'ksv-notice',
          'data-tone': tone,
          role: tone === 'error' ? 'alert' : 'status'
        },
        props.message
      )
    }

    function TideSwitch(props) {
      return h(
        'span',
        { className: 'ksv-switch', role: 'group', 'aria-label': props.label },
        h(
          'button',
          {
            type: 'button',
            className: 'ksv-switch-btn',
            'data-active': props.leftActive ? 'true' : 'false',
            'aria-pressed': props.leftActive,
            disabled: props.leftDisabled,
            title: props.leftTitle,
            onClick: props.onLeft
          },
          props.leftLabel
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'ksv-switch-btn',
            'data-active': props.rightActive ? 'true' : 'false',
            'aria-pressed': props.rightActive,
            disabled: props.rightDisabled,
            title: props.rightTitle,
            onClick: props.onRight
          },
          props.rightLabel
        )
      )
    }

    function StreamSelect(props) {
      var openHook = useState(false)
      var open = openHook[0]
      var setOpen = openHook[1]
      var rootRef = useRef(null)
      var triggerRef = useRef(null)
      var optionRefs = useRef([])
      var options = Array.isArray(props.options) ? props.options : []
      var selected = null
      for (var i = 0; i < options.length; i++) {
        if (options[i].id === props.value) {
          selected = options[i]
          break
        }
      }

      useEffect(function () {
        if (!open) return undefined
        function onPointerDown(event) {
          var node = rootRef.current
          if (node && !node.contains(event.target)) setOpen(false)
        }
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            setOpen(false)
            if (triggerRef.current) triggerRef.current.focus()
          }
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return function () {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      useEffect(function () {
        if (!open) return
        var nodes = optionRefs.current.filter(Boolean)
        if (!nodes.length) return
        var chosen = null
        for (var n = 0; n < nodes.length; n++) {
          if (nodes[n].getAttribute('aria-selected') === 'true') { chosen = nodes[n]; break }
        }
        ;(chosen || nodes[0]).focus()
      }, [open])

      function onMenuKeyDown(event) {
        var nodes = optionRefs.current.filter(Boolean)
        if (!nodes.length) return
        var current = nodes.indexOf(document.activeElement)
        var next = current
        if (event.key === 'ArrowDown') next = (current + 1) % nodes.length
        else if (event.key === 'ArrowUp') next = (current - 1 + nodes.length) % nodes.length
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = nodes.length - 1
        else return
        event.preventDefault()
        nodes[next].focus()
      }

      var showPlaceholder = !selected
      var label = selected ? selected.name : (options.length ? (props.placeholder || '选择模型') : '当前没有可用模型')
      var disabled = !!props.disabled || options.length === 0
      return h(
        'div',
        { className: 'ksv-select-wrap', ref: rootRef },
        h(
          'button',
          {
            type: 'button',
            className: 'ksv-select',
            ref: triggerRef,
            disabled: disabled,
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            'aria-label': props.ariaLabel || '选择模型',
            title: '为这一类能力选择模型',
            onClick: function () { setOpen(function (value) { return !value }) }
          },
          h('span', { className: 'ksv-select-value', 'data-placeholder': showPlaceholder ? 'true' : 'false' }, label),
          h('span', { className: 'ksv-chevron', 'aria-hidden': 'true' })
        ),
        open && options.length
          ? h(
              'div',
              {
                className: 'ksv-select-menu',
                role: 'listbox',
                'aria-label': props.ariaLabel || '选择模型',
                onKeyDown: onMenuKeyDown
              },
              options.map(function (option, index) {
                var active = option.id === props.value
                return h(
                  'button',
                  {
                    key: option.id,
                    type: 'button',
                    role: 'option',
                    className: 'ksv-select-option',
                    'aria-selected': active,
                    'data-selected': active ? 'true' : 'false',
                    ref: function (node) { optionRefs.current[index] = node },
                    title: option.workflowCount ? '支持的工作流：' + option.workflowCount + ' 套' : '选择这个模型',
                    onClick: function () {
                      setOpen(false)
                      if (triggerRef.current) triggerRef.current.focus()
                      if (!active && props.onChange) props.onChange(option.id)
                    }
                  },
                  h(
                    'span',
                    { className: 'ksv-option-main' },
                    h('span', { className: 'ksv-option-name' }, option.name),
                    option.workflowCount
                      ? h('span', { className: 'ksv-option-meta' }, '支持 ' + option.workflowCount + ' 套工作流')
                      : null
                  ),
                  active ? h('span', { className: 'ksv-option-check', 'aria-hidden': 'true' }, '✓') : null
                )
              })
            )
          : null
      )
    }

    function CapabilityRow(props) {
      var group = props.group
      var options = Array.isArray(group.options) ? group.options : []
      var value = group.selectedValid ? group.selectedModelId : ''
      var placeholder = options.length ? '选择模型' : '暂无可用模型'
      var hint = ''
      var hintTone = 'muted'
      if (group.selectedValid) {
        hint = ''
      } else if (group.selectedModelId) {
        hint = options.length
          ? '原选择已不可用，请重新选择（' + options.length + ' 个可用模型）'
          : '原选择已不可用，当前没有支持此类的工作流。'
        hintTone = 'error'
      } else if (options.length) {
        hint = '尚未选择 · ' + options.length + ' 个可用模型'
      } else {
        hint = '当前模型没有支持此类的工作流。'
      }
      return h(
        'div',
        { className: 'ksv-cap-row' },
        h(
          'div',
          { className: 'ksv-cap-main' },
          h('div', { className: 'ksv-cap-name' }, group.label),
          h('div', { className: 'ksv-cap-desc' }, group.description)
        ),
        h(
          'div',
          { className: 'ksv-cap-control' },
          h(StreamSelect, {
            value: value,
            options: options,
            placeholder: placeholder,
            disabled: props.saving === group.id,
            ariaLabel: group.label + '模型',
            onChange: function (modelId) { props.onSelect(group.id, modelId) }
          }),
          hint ? h('div', { className: 'ksv-hint', 'data-tone': hintTone }, hint) : null
        )
      )
    }

    function CloudMark() {
      return h('img', {
        className: 'ksv-mark ksv-mark-cloud',
        src: assetUrl('cloud-mark'),
        alt: '',
        'aria-hidden': 'true',
        onError: hideBrokenImage
      })
    }

    function CapabilityBook(props) {
      if (props.loading) return h('div', { className: 'ksv-panel' }, h('div', { className: 'ksv-empty' }, '正在读取引擎与模型…'))
      if (props.error) {
        return h('div', { className: 'ksv-panel' }, h('div', { className: 'ksv-empty' }, h(CloudMark), h('span', null, '设置读取失败：' + props.error)))
      }
      var capabilities = props.capabilities
      if (!capabilities || !capabilities.engineId) {
        return h(
          'div',
          { className: 'ksv-panel' },
          h(
            'div',
            { className: 'ksv-empty' },
            h(CloudMark),
            h('span', null, '还没有登记引擎。在会话里让助手安装并登记 ComfyUI 后，这里才会出现模型。')
          )
        )
      }
      var groups = Array.isArray(capabilities.groups) ? capabilities.groups : []
      return h(
        'div',
        { className: 'ksv-panel ksv-cap-list' },
        groups.map(function (group) {
          return h(CapabilityRow, {
            key: group.id,
            group: group,
            saving: props.saving,
            onSelect: props.onSelect
          })
        })
      )
    }

    function WorkshopNote() {
      var openHook = useState(false)
      var open = openHook[0]
      var setOpen = openHook[1]
      return h(
        'section',
        { className: 'ksv-fold', 'data-open': open ? 'true' : 'false' },
        h(
          'button',
          {
            type: 'button',
            className: 'ksv-fold-head',
            'aria-expanded': open,
            onClick: function () { setOpen(function (value) { return !value }) }
          },
          h('img', {
            className: 'ksv-mark ksv-note-mark',
            src: assetUrl('feather-mark'),
            alt: '',
            'aria-hidden': 'true',
            onError: hideBrokenImage
          }),
          h('span', { className: 'ksv-fold-title' }, '需要更多模型？'),
          h('span', { className: 'ksv-fold-summary' }, '在会话里说'),
          h('span', { className: 'ksv-chevron', 'aria-hidden': 'true' })
        ),
        open
          ? h(
              'div',
              { className: 'ksv-fold-body' },
              h(
                'p',
                { className: 'ksv-note-text' },
                '在会话里告诉我你要生成什么，或需要什么模型和工作流，我会检索、安装并登记；设置页只负责启动 ComfyUI，并为四类能力选择模型。'
              )
            )
          : null
      )
    }

    function EngineSection() {
      var stateHook = useState(null)
      var state = stateHook[0]
      var setState = stateHook[1]
      var serviceHook = useState(null)
      var service = serviceHook[0]
      var setService = serviceHook[1]
      var busyHook = useState('')
      var busy = busyHook[0]
      var setBusy = busyHook[1]
      var savingHook = useState('')
      var saving = savingHook[0]
      var setSaving = savingHook[1]
      var noticeHook = useState(null)
      var notice = noticeHook[0]
      var setNotice = noticeHook[1]
      var stateErrorHook = useState('')
      var stateError = stateErrorHook[0]
      var setStateError = stateErrorHook[1]

      useEffect(function () {
        var alive = true
        function loadService(showError) {
          call('/service/state').then(
            function (json) {
              if (alive) setService(json.service || null)
            },
            function (err) {
              if (alive && showError) setNotice({ text: '读取 ComfyUI 服务状态失败：' + errorText(err), tone: 'error' })
            }
          )
        }
        call('/state').then(
          function (json) {
            if (!alive) return
            setState(json)
            setStateError('')
          },
          function (err) {
            if (alive) setStateError(errorText(err))
          }
        )
        loadService(false)
        var timer = setInterval(function () { loadService(false) }, 2000)
        return function () {
          alive = false
          clearInterval(timer)
        }
      }, [])

      var capabilities = state && state.capabilities ? state.capabilities : null
      var hasEngine = !!(capabilities && capabilities.engineId)
      var groups = capabilities && Array.isArray(capabilities.groups) ? capabilities.groups : []
      var total = capabilities && typeof capabilities.totalCount === 'number' ? capabilities.totalCount : groups.length
      var readyCount = capabilities && typeof capabilities.readyCount === 'number' ? capabilities.readyCount : 0
      var svc = service || { state: 'loading' }
      var svcState = svc.state || 'loading'
      var online = svc.online === true
      var owned = svc.owned === true
      var transition = svcState === 'starting' || svcState === 'stopping'
      var startDisabled = !hasEngine || busy !== '' || transition || online || svcState === 'loading'
      var stopDisabled = !online || !owned || busy !== '' || transition
      var openDisabled = !online || busy !== '' || transition || svcState === 'loading'
      var statusLabel = svcState === 'online'
        ? (owned ? 'ComfyUI 运行中' : 'ComfyUI 运行中（外部启动）')
        : svcState === 'starting'
          ? 'ComfyUI 启动中…'
          : svcState === 'stopping'
            ? 'ComfyUI 关闭中…'
            : svcState === 'error'
              ? 'ComfyUI 启动失败'
              : svcState === 'loading'
                ? '正在读取 ComfyUI 状态…'
                : 'ComfyUI 未运行'
      var statusDetail = svcState === 'online'
        ? (svc.url || '') + (owned ? '' : ' · 非本插件启动，不能在这里关闭')
        : svcState === 'error'
          ? '可以查看下方原因后重试。'
          : svcState === 'starting' || svcState === 'stopping'
            ? '状态会在切换完成后自动更新。'
            : '启动后才会出现可用的生成后端；关闭只影响本插件启动的 ComfyUI。'
      var statusTone = svcState === 'online' ? 'ok' : svcState === 'error' ? 'error' : 'idle'

      function handleStart() {
        if (startDisabled) return
        setBusy('start')
        setNotice(null)
        call('/service/start', {}).then(
          function (json) { if (json.service) setService(json.service) },
          function (err) { setNotice({ text: errorText(err), tone: 'error' }) }
        ).then(function () { setBusy('') })
      }

      function handleStop() {
        if (stopDisabled) return
        setBusy('stop')
        setNotice(null)
        call('/service/stop', {}).then(
          function (json) { if (json.service) setService(json.service) },
          function (err) { setNotice({ text: errorText(err), tone: 'error' }) }
        ).then(function () { setBusy('') })
      }

      function handleOpen() {
        if (openDisabled) return
        setBusy('open')
        setNotice(null)
        call('/open', {}).then(
          function (json) {
            if (json.opened === false) {
              setNotice({
                text: 'ComfyUI 已就绪，但没有自动打开浏览器。请手动打开：' + (json.url || svc.url || 'http://127.0.0.1:8188'),
                tone: 'info'
              })
            }
          },
          function (err) { setNotice({ text: errorText(err), tone: 'error' }) }
        ).then(function () { setBusy('') })
      }

      function handleSelect(groupId, modelId) {
        if (saving || !capabilities || !capabilities.engineId) return
        setSaving(groupId)
        setNotice(null)
        call('/capabilities/select', {
          engineId: capabilities.engineId,
          capability: groupId,
          modelId: modelId
        }).then(
          function (json) {
            if (!json.capabilities) {
              setNotice({ text: '接口没有返回模型选择结果。', tone: 'error' })
              return
            }
            setState(function (prev) {
              return Object.assign({}, prev, { capabilities: json.capabilities })
            })
          },
          function (err) { setNotice({ text: errorText(err), tone: 'error' }) }
        ).then(function () { setSaving('') })
      }

      var startTitle = !hasEngine
        ? '请先在会话中让助手登记引擎'
        : online
          ? 'ComfyUI 已运行'
          : transition
            ? '正在切换服务状态'
            : ''
      var stopTitle = online && !owned ? 'ComfyUI 是外部启动的，本插件不会关闭它' : ''
      var openTitle = online ? '' : '启动 ComfyUI 后才能打开网页'

      return h(
        'section',
        { className: 'ksv-frame', 'aria-labelledby': 'ksv-settings-title' },
        h(
          'header',
          { className: 'ksv-masthead' },
          h(
            'div',
            null,
            h('h2', { id: 'ksv-settings-title', className: 'ksv-title' }, '图像与视频生成'),
            h('p', { className: 'ksv-lede' }, '启动后端，并为四类生成能力选定要用的模型。')
          ),
          h('img', {
            className: 'ksv-seal',
            src: assetUrl('emblem'),
            alt: '',
            'aria-hidden': 'true',
            onError: hideBrokenImage
          })
        ),
        h('div', { className: 'ksv-section-head' }, h('h3', { className: 'ksv-h2' }, 'ComfyUI 服务')),
        h(
          'div',
          { className: 'ksv-panel ksv-service-bay' },
          h(
            'div',
            { className: 'ksv-service-main' },
            h('span', { className: 'ksv-status-dot', 'data-tone': statusTone, 'aria-hidden': 'true' }),
            h(
              'div',
              null,
              h('div', { className: 'ksv-service-label', role: 'status' }, statusLabel),
              h('div', { className: 'ksv-service-detail' }, statusDetail)
            )
          ),
          h(
            'div',
            { className: 'ksv-service-controls' },
            h(TideSwitch, {
              label: 'ComfyUI 服务开关',
              leftLabel: svcState === 'starting' ? '启动中…' : '启动服务',
              rightLabel: svcState === 'stopping' ? '关闭中…' : '关闭服务',
              leftActive: svcState === 'starting',
              rightActive: svcState === 'stopping' || online,
              leftDisabled: startDisabled,
              rightDisabled: stopDisabled,
              leftTitle: startTitle,
              rightTitle: stopTitle,
              onLeft: handleStart,
              onRight: handleStop
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'ksv-btn',
                'data-primary': !openDisabled ? 'true' : 'false',
                disabled: openDisabled,
                title: openTitle,
                onClick: handleOpen
              },
              '打开 ComfyUI 网页'
            )
          )
        ),
        service && service.error && !notice
          ? h(Notice, { message: service.error, tone: 'error' })
          : null,
        notice ? h(Notice, { message: notice.text, tone: notice.tone }) : null,
        h(
          'div',
          { className: 'ksv-section-head' },
          h('h3', { className: 'ksv-h2' }, '生成能力与模型'),
          h(
            'span',
            { className: 'ksv-count' },
            capabilities
              ? '已选 ' + readyCount + ' / ' + total + (capabilities.engineName ? ' · ' + capabilities.engineName : '')
              : ''
          )
        ),
        h(CapabilityBook, {
          capabilities: capabilities,
          loading: !state && !stateError,
          error: stateError,
          saving: saving,
          onSelect: handleSelect
        }),
        h(WorkshopNote)
      )
    }

    /**
     * 会话头部「释放显存」按钮：与 dsh-local-llm 复用同一个槽位条目
     * （conversation.session.header.actions / local-gpu-unload-ks）。
     * 已有任一插件挂上时不重复注册；原持有者被禁用/卸载后自动补挂。
     * 点击走共享总线，同时卸载本地语言模型与图像/视频模型；总线不可用时只释放本插件模型。
     */
    var HEADER_SLOT = 'conversation.session.header.actions'
    var HEADER_BUTTON_ID = 'local-gpu-unload-ks'
    var LEGACY_HEADER_BUTTON_IDS = ['local-llm-unload']
    var HEADER_BUTTON_ORDER = 60
    var HEADER_RECONCILE_MS = 2000

    var HEADER_BUTTON_CSS = [
      '.dll-header-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-fill-subtle,transparent);',
      'color:var(--dsw-alias-label-secondary,inherit);border-radius:999px;font:inherit;font-size:12px;font-weight:500;',
      'line-height:18px;white-space:nowrap;cursor:pointer}',
      '.dll-header-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));',
      'color:var(--dsw-alias-label-primary,inherit)}',
      '.dll-header-btn:disabled{opacity:.5;cursor:default}'
    ].join('')

    function mountVisionHeaderStyle() {
      if (typeof document === 'undefined' || !document.head) return null
      var existing = document.getElementById('dsh-vision-header-css')
      if (existing) return existing
      var style = document.createElement('style')
      style.id = 'dsh-vision-header-css'
      style.textContent = HEADER_BUTTON_CSS
      document.head.appendChild(style)
      return style
    }

    function VramHeaderAction() {
      var busyHook = useState(false)
      var busy = busyHook[0]
      var setBusy = busyHook[1]
      var noteHook = useState('')
      var note = noteHook[0]
      var setNote = noteHook[1]

      var unload = function () {
        if (busy) return
        setBusy(true)
        setNote('')
        var bus = getVramBus()
        var task
        if (bus) {
          task = bus.release().then(function (agg) {
            var hasVision = agg.results.some(function (item) { return item.id === 'vision-generation' })
            if (hasVision) return agg
            // 总线存在但本插件 handler 尚未注册（异常顺序）：补一次自身释放
            return releaseVisionVram().then(function (own) {
              return { ok: agg.ok && own.ok, results: agg.results }
            })
          })
        } else {
          task = releaseVisionVram()
        }
        task
          .then(function (result) {
            setNote(result && result.ok ? '已释放' : '释放失败')
          }, function () {
            setNote('释放失败')
          })
          .then(function () {
            setBusy(false)
            setTimeout(function () { setNote('') }, 2500)
          })
      }

      return h(
        'button',
        {
          type: 'button',
          className: 'dll-header-btn',
          title: '卸载已加载的模型（本地语言模型、图像/视频模型），释放显存',
          disabled: busy,
          onClick: unload
        },
        note || (busy ? '释放中…' : '释放显存')
      )
    }

    function mountVisionVramButton(ctx) {
      var slots = ctx && ctx.slots
      if (!slots || typeof slots.inject !== 'function') return function () {}

      return slots.inject(HEADER_SLOT, function () {
        var active = true
        var registered = false
        var registering = false
        var warned = false
        var disposeRegistration = null
        var unsubscribe = null
        var timer = null

        function warnOnce(message, error) {
          if (warned) return
          warned = true
          if (typeof console !== 'undefined') console.warn(message, error)
        }

        function hasHeaderButton() {
          var list = []
          try {
            if (typeof slots.entriesOfSlot === 'function') {
              list = slots.entriesOfSlot(HEADER_SLOT) || []
            } else if (typeof slots.entries === 'function') {
              list = slots.entries(HEADER_SLOT) || []
            }
          } catch (error) {
            warnOnce('[image-generation] 检测头部按钮失败', error)
            return false
          }
          for (var i = 0; i < list.length; i++) {
            var entry = list[i]
            if (!entry || !entry.options) continue
            if (entry.options.id === HEADER_BUTTON_ID) return true
            for (var j = 0; j < LEGACY_HEADER_BUTTON_IDS.length; j++) {
              if (entry.options.id === LEGACY_HEADER_BUTTON_IDS[j]) return true
            }
          }
          return false
        }

        function reconcile() {
          if (!active || registering) return
          if (hasHeaderButton()) return
          if (registered) return
          registering = true
          try {
            var dispose = slots.register(
              { name: HEADER_SLOT, id: HEADER_BUTTON_ID, order: HEADER_BUTTON_ORDER, locale: 'image-generation' },
              VramHeaderAction
            )
            registered = true
            disposeRegistration = typeof dispose === 'function' ? dispose : function () {}
          } catch (error) {
            registered = false
            disposeRegistration = null
            warnOnce('[image-generation] 注册头部按钮失败', error)
          } finally {
            registering = false
          }
        }

        function stop() {
          if (!active) return
          active = false
          if (unsubscribe) {
            try {
              unsubscribe()
            } catch (error) {
              warnOnce('[image-generation] 取消头部按钮监听失败', error)
            }
            unsubscribe = null
          }
          if (timer !== null && typeof clearInterval === 'function') {
            clearInterval(timer)
            timer = null
          }
          if (disposeRegistration) {
            try {
              disposeRegistration()
            } catch (error) {
              warnOnce('[image-generation] 移除头部按钮失败', error)
            }
            disposeRegistration = null
          }
          registered = false
        }

        if (typeof slots.subscribe === 'function') {
          try {
            var unsubscribeResult = slots.subscribe(HEADER_SLOT, reconcile)
            unsubscribe = typeof unsubscribeResult === 'function' ? unsubscribeResult : null
          } catch (error) {
            warnOnce('[image-generation] 订阅头部按钮变化失败', error)
          }
        }
        if (typeof setInterval === 'function') {
          try {
            timer = setInterval(reconcile, HEADER_RECONCILE_MS)
          } catch (error) {
            warnOnce('[image-generation] 启动头部按钮检测失败', error)
            timer = null
          }
        }
        reconcile()
        return stop
      })
    }

    function apply(ctx) {
      // 字典（和 @nanmicoder/dsh-agent-teams 一样：slot 注册时带 locale 命名空间）
      try {
        ctx.effect(function () {
          return ctx.locale.register('image-generation', {
            zh: { open: '画图', settings: '图像与视频生成', busy: '启动中…' },
            en: { open: 'Draw', settings: 'Image & Video Generation', busy: 'Starting…' }
          })
        }, 'image-generation: dictionaries')
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[image-generation] 注册字典失败', error)
      }

      // 注册到跨插件释放显存总线：头部按钮（无论由谁渲染）都会触发这里的释放逻辑
      try {
        var vramBus = getVramBus()
        if (vramBus) {
          var disposeVramHandler = vramBus.register('vision-generation', releaseVisionVram)
          if (typeof ctx.effect === 'function') {
            ctx.effect(function () { return disposeVramHandler })
          }
        }
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[image-generation] 注册释放显存 handler 失败', error)
      }

      // 设置页样式（独立 style id，作用域限定在 .ksv-frame 内）
      try {
        var settingsStyleEl = mountVisionSettingsStyle()
        if (settingsStyleEl && typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              if (settingsStyleEl.parentNode) settingsStyleEl.parentNode.removeChild(settingsStyleEl)
            }
          })
        }
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[image-generation] 挂载设置页样式失败', error)
      }

      // 头部按钮样式（与 local-llm 同款；独立 style id，互不依赖）
      try {
        var headerStyleEl = mountVisionHeaderStyle()
        if (headerStyleEl && typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              if (headerStyleEl.parentNode) headerStyleEl.parentNode.removeChild(headerStyleEl)
            }
          })
        }
        mountVisionVramButton(ctx)
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[image-generation] 挂载头部按钮失败', error)
      }

      ctx.slots.inject('settings.section', function () {
        try {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: SETTINGS_SECTION_ID,
              order: 120,
              locale: 'image-generation',
              label: function () {
                return '图像与视频生成'
              }
            },
            EngineSection
          )
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[image-generation] 注册设置页失败', error)
          return function () {}
        }
      })

      ctx.slots.inject('settings.section.icon', function () {
        try {
          return ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: SETTINGS_SECTION_ID,
              order: 120,
              label: function () {
                return '图像与视频生成'
              }
            },
            SigilMark
          )
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[image-generation] 注册设置页图标失败', error)
          return function () {}
        }
      })
    }

    var inject = ['slots', 'locale']

    exports.apply = apply
    exports.inject = inject
    return module.exports
  }
})
