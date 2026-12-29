window.__ModuleLoader__.load({
  id: 'dsh-opencode-mobile-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const PACKAGE_NAME = 'dsh-opencode-mobile-bridge'
    const ROW_ID = 'opencode-mobile-bridge'
    const NS = 'opencodeMobileBridge'
    const UI_HEADER = 'dsh-opencode-mobile-bridge-ui'

    const EN = {
      sectionTitle: 'Phone pairing',
      intro: 'Scan this code with the official OpenCode Mobile app to control this computer’s DeepSeek Harness from your phone.',
      loading: 'Creating a pairing code…',
      waiting: 'Waiting for the phone to scan',
      paired: 'Paired · the phone can connect',
      expired: 'This pairing code has expired',
      used: 'Used',
      expiredShort: 'Expired',
      refresh: 'Refresh code',
      copyLink: 'Copy pairing link',
      copied: 'Copied',
      revoke: 'Disconnect all phones',
      confirmRevoke: 'Disconnect every paired phone and invalidate this QR code?',
      confirm: 'Disconnect',
      cancel: 'Cancel',
      noAddress: 'No phone-reachable address is available. Check the bridge’s host/publicUrl setting, then refresh.',
      error: 'Pairing is unavailable',
      retry: 'Retry',
      expiresIn: 'Code expires in',
      activeCredentials: 'Active phone credentials:',
      none: 'No phone is paired yet.',
      security: 'The code works once. While the phone app’s live connection is active, tool approvals and questions are sent to the phone instead of the desktop view; when no phone is online, the desktop handles them. Disconnecting here also revokes every phone credential.',
      qrLabel: 'OpenCode Mobile pairing QR code',
    }

    const ZH = {
      sectionTitle: '手机配对',
      intro: '用官方 OpenCode Mobile 扫描二维码，从手机查看和操控这台电脑上的 DeepSeek Harness。',
      loading: '正在生成配对码…',
      waiting: '等待手机扫码',
      paired: '已配对 · 手机可以连接',
      expired: '配对码已过期',
      used: '已使用',
      expiredShort: '已过期',
      refresh: '刷新二维码',
      copyLink: '复制配对链接',
      copied: '已复制',
      revoke: '断开所有手机',
      confirmRevoke: '断开所有已配对的手机，并让当前二维码失效？',
      confirm: '确认断开',
      cancel: '取消',
      noAddress: '当前没有手机可达的地址。请检查桥接的 host / publicUrl 配置后刷新。',
      error: '无法显示配对二维码',
      retry: '重试',
      expiresIn: '配对码剩余时间',
      activeCredentials: '有效手机凭据：',
      none: '尚未有手机配对。',
      security: '配对码只能使用一次。手机 App 的实时连接在线期间，工具审批和提问会发到手机端，而不是桌面视图；手机不在线时由桌面端处理。在此断开还会吊销所有已配对的手机凭据。',
      qrLabel: 'OpenCode Mobile 配对二维码',
    }

    const CSS = `
      .omb-section {
        margin-top: 28px;
        padding-top: 24px;
        border-top: 1px solid var(--dsw-alias-border-l1);
        color: var(--dsw-alias-label-primary);
      }
      .omb-title { margin: 0 0 6px; font-size: 16px; line-height: 24px; font-weight: 600; }
      .omb-desc { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; max-width: 72ch; }
      .omb-grid { display: grid; grid-template-columns: minmax(0, 236px) minmax(0, 1fr); gap: 24px; align-items: center; margin-top: 18px; }
      .omb-qr-wrap { width: 236px; max-width: 100%; }
      .omb-qr {
        position: relative;
        width: 100%;
        aspect-ratio: 1;
        box-sizing: border-box;
        padding: 10px;
        background: #fff;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 14px;
        overflow: hidden;
        display: grid;
        place-items: center;
      }
      .omb-qr svg { display: block; width: 100%; height: 100%; }
      .omb-qr-empty { padding: 24px; color: #4d5a55; font-size: 13px; line-height: 19px; text-align: center; }
      .omb-overlay {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        font-size: 16px;
        font-weight: 600;
      }
      .omb-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 5px 10px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-layer-2);
        font-size: 12px;
        line-height: 18px;
        font-weight: 600;
      }
      .omb-pill-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: none; }
      .omb-pill.idle { color: var(--dsw-alias-label-secondary); }
      .omb-pill.ok { color: var(--dsw-alias-state-success-primary); }
      .omb-pill.bad { color: var(--dsw-alias-state-error-primary); }
      .omb-countdown { margin-top: 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
      .omb-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
      .omb-btn {
        font: inherit;
        font-size: 13px;
        line-height: 20px;
        padding: 7px 12px;
        border-radius: 8px;
        border: 1px solid var(--dsw-alias-border-l2);
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        cursor: pointer;
      }
      .omb-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
      .omb-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .omb-btn:disabled { opacity: 0.55; cursor: default; }
      .omb-btn.primary { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .omb-btn.danger { color: var(--dsw-alias-state-error-primary); }
      .omb-confirm {
        margin-top: 14px;
        padding: 10px 12px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px;
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-primary);
        font-size: 12px;
        line-height: 18px;
      }
      .omb-confirm-actions { display: flex; gap: 8px; margin-top: 8px; }
      .omb-meta { margin-top: 12px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      .omb-note { margin-top: 16px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; max-width: 82ch; }
      .omb-error { margin-top: 12px; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
      .omb-warn { margin-top: 12px; color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 18px; }
      .omb-link {
        margin-top: 10px;
        padding: 7px 9px;
        border-radius: 8px;
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-secondary);
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        line-height: 16px;
        overflow-wrap: anywhere;
      }
      @media (max-width: 640px) {
        .omb-grid { grid-template-columns: 1fr; gap: 16px; }
        .omb-qr-wrap { width: 220px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .omb-btn { transition: none; }
      }
    `

    function isOurSubject(subject) {
      if (!subject) return false
      if (subject.kind === 'bundle') return subject.pkg?.name === PACKAGE_NAME
      if (subject.kind === 'row') return subject.pkg?.name === PACKAGE_NAME && subject.row?.rowId === ROW_ID
      return false
    }

    function PairingPanel(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => EN[key] || key
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [status, setStatus] = useState({ devices: 0, paired: false })
      const [now, setNow] = useState(Date.now())
      const [confirming, setConfirming] = useState(false)
      const [copied, setCopied] = useState(false)
      const startedRef = useRef(false)
      const requestRef = useRef(0)
      const copyTimerRef = useRef(undefined)

      const generate = useCallback(async (replaceCode) => {
        if (typeof replaceCode !== 'string') replaceCode = undefined
        const requestId = ++requestRef.current
        setBusy(true)
        setError('')
        try {
          const query = replaceCode ? '?replace=' + encodeURIComponent(replaceCode) : ''
          const response = await fetch('/opencode-mobile-bridge/pairing/new' + query, {
            method: 'POST',
            headers: { 'X-Requested-With': UI_HEADER },
            credentials: 'same-origin',
            cache: 'no-store',
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(payload?.data?.message || payload?.error || ('HTTP ' + response.status))
          if (requestId !== requestRef.current) return
          setData(payload)
          setStatus({ devices: 0, paired: false })
          setConfirming(false)
        } catch (cause) {
          if (requestId === requestRef.current) setError(cause?.message || String(cause))
        } finally {
          if (requestId === requestRef.current) setBusy(false)
        }
      }, [])

      useEffect(() => {
        if (startedRef.current) return
        startedRef.current = true
        void generate()
      }, [generate])

      useEffect(() => {
        return () => {
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        }
      }, [])

      useEffect(() => {
        if (!data) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [data])

      const code = data?.code
      useEffect(() => {
        if (!code) return undefined
        let cancelled = false
        const poll = async () => {
          try {
            const response = await fetch('/opencode-mobile-bridge/pairing/status?code=' + encodeURIComponent(code), {
              credentials: 'same-origin',
              cache: 'no-store',
            })
            if (!response.ok) return
            const payload = await response.json()
            if (!cancelled) setStatus({ devices: Number(payload.devices) || 0, paired: Boolean(payload.paired) })
          } catch {}
        }
        void poll()
        const timer = setInterval(poll, 3000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [code])

      const refresh = () => {
        if (busy) return
        void generate(data?.code)
      }

      const revoke = async () => {
        if (busy) return
        const requestId = ++requestRef.current
        setBusy(true)
        setError('')
        try {
          const response = await fetch('/opencode-mobile-bridge/pairing/revoke', {
            method: 'POST',
            headers: { 'X-Requested-With': UI_HEADER },
            credentials: 'same-origin',
            cache: 'no-store',
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(payload?.data?.message || payload?.error || ('HTTP ' + response.status))
          if (requestId !== requestRef.current) return
          setConfirming(false)
          setStatus({ devices: 0, paired: false })
          setBusy(false)
          void generate()
        } catch (cause) {
          if (requestId === requestRef.current) {
            setError(cause?.message || String(cause))
            setBusy(false)
          }
        }
      }

      const copyLink = async () => {
        const link = data?.links?.[0]
        if (!link) return
        try {
          await navigator.clipboard.writeText(link)
          setCopied(true)
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
          copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
        } catch {}
      }

      const used = Boolean(status.paired)
      const expired = Boolean(data && !used && data.expiresAt <= now)
      let stateText = t('loading')
      let stateTone = 'idle'
      if (data) {
        if (used) { stateText = t('paired'); stateTone = 'ok' }
        else if (expired) { stateText = t('expired'); stateTone = 'bad' }
        else { stateText = t('waiting'); stateTone = 'idle' }
      } else if (error) {
        stateText = t('error'); stateTone = 'bad'
      }
      let remaining = ''
      if (data && !used) {
        const seconds = Math.max(0, Math.ceil((data.expiresAt - now) / 1000))
        const minutes = Math.floor(seconds / 60)
        remaining = t('expiresIn') + ' ' + minutes + ':' + String(seconds % 60).padStart(2, '0')
      }
      const qr = data?.qrSvg
      const showLink = data && !used && !expired && Array.isArray(data.links) && data.links.length > 0

      return h('section', { className: 'omb-section', 'aria-label': t('sectionTitle') },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('h2', { className: 'omb-title' }, t('sectionTitle')),
        h('p', { className: 'omb-desc' }, t('intro')),
        error && !data
          ? h('div', null,
            h('div', { className: 'omb-error', role: 'alert' }, error),
            h('div', { className: 'omb-actions' },
              h('button', { type: 'button', className: 'omb-btn', disabled: busy, onClick: () => void generate() }, t('retry')),
            ),
          )
          : h('div', { className: 'omb-grid' },
            h('div', { className: 'omb-qr-wrap' },
              h('div', { className: 'omb-qr', role: 'img', 'aria-label': t('qrLabel') },
                qr
                  ? h('div', { style: { width: '100%', height: '100%' }, dangerouslySetInnerHTML: { __html: qr } })
                  : h('div', { className: 'omb-qr-empty' }, data ? t('noAddress') : t('loading')),
                used ? h('div', { className: 'omb-overlay' }, t('used')) : null,
                expired ? h('div', { className: 'omb-overlay' }, t('expiredShort')) : null,
              ),
            ),
            h('div', null,
              h('div', { className: 'omb-pill ' + stateTone, role: 'status', 'aria-live': 'polite' },
                h('span', { className: 'omb-pill-dot' }),
                stateText,
              ),
              remaining ? h('div', { className: 'omb-countdown' }, remaining) : null,
              showLink
                ? h('div', { className: 'omb-link', title: data.links[0] }, data.links[0])
                : null,
              h('div', { className: 'omb-actions' },
                h('button', { type: 'button', className: 'omb-btn primary', disabled: busy || !data, onClick: refresh }, t('refresh')),
                showLink
                  ? h('button', { type: 'button', className: 'omb-btn', onClick: () => void copyLink() }, copied ? t('copied') : t('copyLink'))
                  : null,
                data && !confirming
                  ? h('button', { type: 'button', className: 'omb-btn danger', disabled: busy, onClick: () => setConfirming(true) }, t('revoke'))
                  : null,
              ),
              confirming
                ? h('div', { className: 'omb-confirm' },
                  h('div', null, t('confirmRevoke')),
                  h('div', { className: 'omb-confirm-actions' },
                    h('button', { type: 'button', className: 'omb-btn danger', disabled: busy, onClick: () => void revoke() }, t('confirm')),
                    h('button', { type: 'button', className: 'omb-btn', disabled: busy, onClick: () => setConfirming(false) }, t('cancel')),
                  ),
                )
                : null,
              data
                ? h('div', { className: 'omb-meta' },
                  status.devices > 0 ? t('activeCredentials') + ' ' + status.devices : t('none'),
                )
                : null,
              data && !data.qrSvg ? h('div', { className: 'omb-warn' }, t('noAddress')) : null,
              error && data ? h('div', { className: 'omb-error', role: 'alert' }, error) : null,
            ),
          ),
        h('p', { className: 'omb-note' }, t('security')),
      )
    }

    function PairingSection(props) {
      if (!isOurSubject(props.subject)) return null
      return h(PairingPanel, { t: props.t })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'opencode-mobile-bridge: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.slots.register({
          name: 'plugins.detail.section',
          id: 'opencode-mobile-bridge-pairing',
          order: 80,
          label: () => t('sectionTitle'),
          locale: NS,
        }, PairingSection), 'opencode-mobile-bridge: pairing section')
      },
    }
  },
})
