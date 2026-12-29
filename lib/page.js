/**
 * The pairing page is intentionally standalone: it is served by the bridge on
 * loopback, not inside the DSH Web shell, so it can also be opened when the
 * desktop window is closed. It never receives a pairing token; only the
 * one-time code needed to render the QR the phone scans.
 */
export const PAIRING_PAGE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenCode 手机端配对 · DeepSeek Harness</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #eef1ed;
    --card: #fffdf8;
    --ink: #1e2a27;
    --muted: #64716c;
    --line: #dbe2dc;
    --accent: #176e64;
    --accent-ink: #ffffff;
    --soft: #f1f5f2;
    --warn: #935818;
    --warn-bg: #fbf1e2;
    --ok: #1c7652;
    --bad: #ad3535;
    --qr: #ffffff;
    --shadow: 0 18px 55px rgba(28, 54, 48, 0.11);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1513;
      --card: #18211e;
      --ink: #edf3ef;
      --muted: #9eb0a8;
      --line: #2c3a34;
      --accent: #62bdb0;
      --accent-ink: #0b1b17;
      --soft: #202b26;
      --warn: #edbd80;
      --warn-bg: #2e2517;
      --ok: #75d4a7;
      --bad: #f09090;
      --qr: #ffffff;
      --shadow: 0 18px 55px rgba(0, 0, 0, 0.35);
    }
  }
  * { box-sizing: border-box; }
  html, body { min-height: 100%; }
  body {
    margin: 0;
    padding: 32px 18px;
    background:
      radial-gradient(1100px 500px at 85% -10%, rgba(88, 165, 148, 0.16), transparent 65%),
      var(--bg);
    color: var(--ink);
    font-family: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif;
    line-height: 1.55;
  }
  main {
    max-width: 880px;
    margin: 0 auto;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 26px;
    box-shadow: var(--shadow);
    padding: clamp(22px, 4.2vw, 42px);
  }
  header { display: flex; align-items: center; gap: 15px; }
  .mark {
    flex: none;
    width: 52px; height: 52px;
    display: grid; place-items: center;
    border-radius: 15px;
    background: var(--soft);
  }
  .mark svg { display: block; width: 34px; height: 34px; }
  .eyebrow { margin: 0 0 2px; font-size: 12px; letter-spacing: 0.12em; color: var(--muted); }
  h1 { margin: 0; font-size: clamp(23px, 3.2vw, 30px); line-height: 1.25; letter-spacing: -0.01em; }
  .lede { margin: 18px 0 0; color: var(--muted); font-size: 15px; max-width: 64ch; }
  .pair {
    display: grid;
    grid-template-columns: minmax(210px, 280px) minmax(0, 1fr);
    gap: clamp(22px, 4vw, 42px);
    align-items: center;
    margin-top: 26px;
  }
  .qr {
    position: relative;
    width: 100%;
    aspect-ratio: 1;
    background: var(--qr);
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 10px;
    display: grid;
    place-items: center;
    overflow: hidden;
  }
  .qr svg { display: block; width: 100%; height: 100%; }
  .qr.empty { color: #4d5a55; font-size: 14px; text-align: center; padding: 28px; }
  .qr.expired::after {
    content: "已过期";
    position: absolute; inset: 0;
    display: grid; place-items: center;
    background: rgba(255, 253, 248, 0.9);
    color: #2a3530;
    font-weight: 700; font-size: 22px;
  }
  .qr.used::after {
    content: "已使用";
    position: absolute; inset: 0;
    display: grid; place-items: center;
    background: rgba(255, 253, 248, 0.9);
    color: #2a3530;
    font-weight: 700; font-size: 22px;
  }
  .status {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 7px 12px;
    border-radius: 999px;
    background: var(--soft);
    color: var(--muted);
    font-size: 13px; font-weight: 600;
  }
  .status::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; opacity: 0.8; }
  .status.ok { color: var(--ok); }
  .status.bad { color: var(--bad); }
  .countdown { margin-top: 12px; color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
  button {
    font: inherit;
    cursor: pointer;
    border-radius: 11px;
    border: 1px solid var(--line);
    background: var(--soft);
    color: var(--ink);
    padding: 9px 13px;
    transition: transform 120ms ease, background 120ms ease, border-color 120ms ease;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:active:not(:disabled) { transform: translateY(1px); }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button:disabled { opacity: 0.55; cursor: default; }
  button.danger { color: var(--bad); }
  .primary { margin-top: 18px; background: var(--accent); color: var(--accent-ink); border-color: transparent; font-weight: 700; }
  .steps { margin: 20px 0 0; padding: 0; list-style: none; counter-reset: step; display: grid; gap: 9px; font-size: 14px; color: var(--muted); }
  .steps li { counter-increment: step; display: grid; grid-template-columns: 24px 1fr; gap: 8px; align-items: start; }
  .steps li::before {
    content: counter(step);
    width: 22px; height: 22px; border-radius: 50%;
    display: grid; place-items: center;
    background: var(--soft); color: var(--ink);
    font-size: 12px; font-weight: 700;
  }
  .section { margin-top: 28px; padding-top: 22px; border-top: 1px solid var(--line); }
  .section h2 { margin: 0 0 12px; font-size: 15px; letter-spacing: 0.01em; }
  .links { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .links li { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .links code {
    flex: 1; min-width: 0;
    overflow-wrap: anywhere;
    padding: 9px 12px;
    border-radius: 10px;
    background: var(--soft);
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: 12px;
    color: var(--ink);
  }
  .links button { flex: none; padding: 8px 11px; font-size: 12px; }
  .warn { margin: 12px 0 0; padding: 10px 13px; border-radius: 11px; background: var(--warn-bg); color: var(--warn); font-size: 13px; }
  .fine { margin: 16px 0 0; color: var(--muted); font-size: 12.5px; }
  .fine strong { color: var(--ink); }
  .devices { margin-top: 10px; color: var(--muted); font-size: 12.5px; }
  @media (max-width: 660px) {
    body { padding: 16px 10px; }
    main { border-radius: 20px; }
    .pair { grid-template-columns: 1fr; }
    .qr { max-width: 280px; margin: 0 auto; }
  }
  @media (prefers-reduced-motion: reduce) {
    button { transition: none; }
  }
</style>
</head>
<body>
<main>
  <header>
    <div class="mark" aria-hidden="true">
      <svg viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect x="9" y="4.5" width="16" height="27" rx="4" stroke="#176e64" stroke-width="2.2"/>
        <rect x="13" y="10" width="4.2" height="4.2" rx="0.9" fill="#176e64"/>
        <rect x="18.8" y="10" width="2.4" height="2.4" rx="0.5" fill="#176e64"/>
        <rect x="13" y="15.8" width="2.4" height="2.4" rx="0.5" fill="#176e64"/>
        <rect x="16.4" y="15" width="4.8" height="4.8" rx="1" fill="#176e64"/>
        <path d="M14 25h6" stroke="#176e64" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M26.5 12c1.7 1.2 1.7 4.3 0 5.5M29 9.7c3.5 2.8 3.5 9.3 0 12.1" stroke="#c1833e" stroke-width="1.8" stroke-linecap="round"/>
      </svg>
    </div>
    <div>
      <p class="eyebrow">DEEPSEEK HARNESS 插件</p>
      <h1>OpenCode 手机端配对</h1>
    </div>
  </header>
  <p class="lede">用官方 OpenCode Mobile 扫描下面的二维码，把手机连接到这台电脑上的 DeepSeek Harness。会话始终保存在电脑上，手机只是远程操作它。</p>

  <section class="pair" aria-label="配对二维码">
    <div id="qr" class="qr empty" aria-label="配对二维码" role="img">正在生成…</div>
    <div>
      <div id="state" class="status" role="status" aria-live="polite">正在生成配对码…</div>
      <div id="countdown" class="countdown"></div>
      <button id="refresh" class="primary" type="button">刷新二维码</button>
      <ol class="steps">
        <li>在电脑上打开本页，并保持 DeepSeek Harness 在运行。</li>
        <li>在手机上打开 OpenCode Mobile，选择扫码或粘贴配对链接。</li>
        <li>扫码后在手机端选择会话，即可发送指令、查看回答，或点停止中断。</li>
      </ol>
    </div>
  </section>

  <section class="section" aria-label="配对链接">
    <h2>也可以复制链接</h2>
    <ul id="links" class="links"></ul>
    <p id="warnings" class="warn" hidden></p>
    <p id="devices" class="devices"></p>
    <button id="revoke" class="danger" type="button">断开所有手机并作废当前二维码</button>
  </section>

  <p class="fine"><strong>安全提示：</strong>配对码只能使用一次，并在几分钟后失效。请只在可信的局域网中使用，或用你自己配置的 HTTPS 隧道地址。手机与电脑之间的会话凭据只保存在当前 DeepSeek Harness 进程内，重启后需要重新扫码。手机端暂不支持批准权限询问、显示图片附件和语音通话；遇到权限询问时请回到电脑上处理。</p>
</main>
<script>
(function () {
  'use strict'
  var qr = document.getElementById('qr')
  var stateEl = document.getElementById('state')
  var countdownEl = document.getElementById('countdown')
  var refresh = document.getElementById('refresh')
  var linksEl = document.getElementById('links')
  var warningsEl = document.getElementById('warnings')
  var devicesEl = document.getElementById('devices')
  var revokeEl = document.getElementById('revoke')
  var current = { expiresAt: 0, timer: null, busy: false, code: '', paired: false, devices: 0 }

  function setStatus(text, tone) {
    stateEl.textContent = text
    stateEl.className = 'status' + (tone ? ' ' + tone : '')
  }

  function clearTimer() {
    if (current.timer) { clearInterval(current.timer); current.timer = null }
  }

  function startCountdown(expiresAt) {
    clearTimer()
    function tick() {
      var left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
      var m = Math.floor(left / 60)
      var s = left % 60
      countdownEl.textContent = left > 0 ? '配对码有效期 ' + m + ':' + (s < 10 ? '0' : '') + s : ''
      if (left <= 0) {
        clearTimer()
        if (current.paired) return
        qr.classList.add('expired')
        setStatus('配对码已过期，请刷新二维码', 'bad')
      }
    }
    tick()
    current.timer = setInterval(tick, 500)
  }

  function copyText(text, button) {
    function done() {
      var previous = button.textContent
      button.textContent = '已复制'
      setTimeout(function () { button.textContent = previous }, 1400)
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallback() })
    } else { fallback() }
    function fallback() {
      var area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      try { document.execCommand('copy'); done() } catch (e) {}
      document.body.removeChild(area)
    }
  }

  function render(data) {
    current.code = data.code || ''
    current.expiresAt = data.expiresAt || 0
    current.paired = false
    qr.classList.remove('expired')
    qr.classList.remove('used')
    qr.replaceChildren()
    if (data.qrSvg) {
      qr.classList.remove('empty')
      qr.innerHTML = data.qrSvg
    } else {
      qr.classList.add('empty')
      qr.textContent = '没有手机可达的地址。请检查监听地址，或配置一个隧道地址。'
    }
    linksEl.replaceChildren()
    ;(data.links || []).forEach(function (link) {
      var li = document.createElement('li')
      var code = document.createElement('code')
      code.textContent = link
      var button = document.createElement('button')
      button.type = 'button'
      button.textContent = '复制'
      button.setAttribute('aria-label', '复制配对链接')
      button.addEventListener('click', function () { copyText(link, button) })
      li.appendChild(code)
      li.appendChild(button)
      linksEl.appendChild(li)
    })
    var warnings = data.warnings || []
    warningsEl.hidden = warnings.length === 0
    warningsEl.textContent = warnings.join(' ')
    if (data.qrSvg) setStatus('等待手机扫码', '')
    else setStatus('当前没有可用的手机地址', 'bad')
    startCountdown(data.expiresAt)
  }

  function generate() {
    if (current.busy) return
    current.busy = true
    refresh.disabled = true
    clearTimer()
    qr.classList.remove('expired')
    setStatus('正在生成配对码…', '')
    fetch('/pairing/new', {
      method: 'POST',
      headers: { 'X-Requested-With': 'dsh-opencode-mobile-bridge' },
      cache: 'no-store',
    }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response.json()
    }).then(function (data) {
      render(data)
    }).catch(function (error) {
      setStatus('生成失败：' + error.message, 'bad')
      countdownEl.textContent = ''
      qr.classList.add('empty')
      qr.textContent = '无法连接本地桥接服务'
    }).finally(function () {
      current.busy = false
      refresh.disabled = false
    })
  }

  function poll() {
    if (!current.code) return
    fetch('/pairing/status?code=' + encodeURIComponent(current.code), { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response.json()
    }).then(function (data) {
      current.devices = data.devices || 0
      devicesEl.textContent = current.devices > 0 ? '当前有效的手机凭据：' + current.devices + ' 个' : '尚未有已配对的手机'
      if (data.paired && !current.paired) {
        current.paired = true
        clearTimer()
        countdownEl.textContent = ''
        qr.classList.remove('expired')
        qr.classList.add('used')
        setStatus('配对成功 · 手机可开始使用', 'ok')
      }
    }).catch(function () {})
  }

  function revoke() {
    if (!window.confirm('断开所有已配对的手机，并让尚未使用的二维码失效？')) return
    revokeEl.disabled = true
    fetch('/pairing/revoke', {
      method: 'POST',
      headers: { 'X-Requested-With': 'dsh-opencode-mobile-bridge' },
      cache: 'no-store',
    }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response.json()
    }).then(function () {
      devicesEl.textContent = '尚未有已配对的手机'
      generate()
    }).catch(function (error) {
      setStatus('断开失败：' + error.message, 'bad')
    }).finally(function () {
      revokeEl.disabled = false
    })
  }

  refresh.addEventListener('click', generate)
  revokeEl.addEventListener('click', revoke)
  generate()
  setInterval(poll, 3000)
})()
</script>
</body>
</html>`
