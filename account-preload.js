'use strict';

/**
 * 账号窗口注入脚本 v0.2（按真实页面校准：conversation-item--xxx / TEXTAREA / Enter 发送）
 *
 * 已确认结构（2026-11-24 从真实登录态 dump）：
 *   会话列表项：div[class*="conversation-item"]，innerText = "昵称\n最后一条消息\n时间"
 *   列表容器：  [class*="conv-list-container"]
 *   聊天主区：  [class*="chat-container"] 的第二个子节点
 *   输入框：    TEXTAREA[placeholder*="请输入消息"]
 *   发送：      Enter，或页面上文本为「发送」的按钮
 *   未读：      没有数字角标 → 用「最后一条消息 / 时间」变化判断新消息
 */

const { ipcRenderer } = require('electron');

const ACC_ID = ((process.argv.find(a => a.startsWith('--acc-id=')) || '--acc-id=acc_000').split('=')[1] || 'acc_000');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const txt = (el) => ((el && (el.innerText || el.textContent)) || '').trim();

const SKIP_NICKS = ['通知消息', '系统消息', '闲鱼通知'];
const STORE_KEY = `desk_conv_state_${ACC_ID}`;

let lastSig = '';
let lastOnline = null;
let convState = loadState();

function loadState() {
  try {
    return JSON.parse(sessionStorage.getItem(STORE_KEY) || '{}');
  } catch (_) { return {}; }
}

function saveState() {
  try { sessionStorage.setItem(STORE_KEY, JSON.stringify(convState)); } catch (_) { /* ignore */ }
}

/* ---------------- 登录态 ---------------- */

function isLoggedOut() {
  if (/login|passport/.test(location.href)) return true;
  const labels = ['登录', '立即登录', '扫码登录', '请登录'];
  const els = [...document.querySelectorAll('a, button, div, span')].filter(el => {
    if (!el.offsetParent) return false;
    const t = txt(el);
    return t && t.length <= 6 && labels.includes(t);
  });
  const hasConvList = !!document.querySelector('[class*="conversation-item"]')
    || !!document.querySelector('.rc-virtual-list-holder-inner');
  // 有会话列表 = 已登录；只有登录按钮且无列表 = 掉线
  return els.length > 0 && !hasConvList;
}

/* ---------------- 会话列表 ---------------- */

function convItems() {
  const all = [...document.querySelectorAll('[class*="conversation-item"]')]
    .filter(el => el.offsetParent !== null)
    // 注：列表懒加载时会出现昵称为空的占位项，交给 snapshot 里的脏数据规则过滤
  // 只保留最内层（避免父容器 class 也带 conversation-item 造成重复）
  const inner = all.filter(el => !all.some(other => other !== el && el.contains(other)));
  const dedupe = (arr) => {
    const seen = new Set();
    return arr.filter(el => {
      const nick = txt(el).split('\n')[0].trim();
      if (!nick || seen.has(nick)) return false;
      seen.add(nick);
      return true;
    });
  };
  if (inner.length >= 2) return dedupe(inner);
  // 新版 goofish：列表用 rc-virtual-list，行 div 没有 className（class*=conversation-item 只剩“当前选中”那一条）
  const holder = document.querySelector('[class*="conv-list-container"] .rc-virtual-list-holder-inner')
    || document.querySelector('.rc-virtual-list-holder-inner');
  if (holder) {
    const rows = [...holder.children].filter(el => el.offsetParent !== null && txt(el).trim());
    if (rows.length) return dedupe(rows);
  }
  return dedupe(inner);
}

function hasUnreadDot(el) {
  const dots = [...el.querySelectorAll('*')].filter(x => {
    if (!x.offsetParent) return false;
    const cls = String(x.className || '');
    if (/unread|badge|red-dot|dot/i.test(cls)) return true;
    return /^\d{1,2}$/.test(txt(x));
  });
  return dots.length > 0;
}

const TIME_RE = /(前|刚刚|昨天|今天|星期|\d{1,2}:\d{2}|\d{1,2}[-/月]\d{1,2})/;

function parseConv(el) {
  // 昵称优先取 innerText 首行（实测 goofish 会话列表首行即昵称）；
  // textContent 会带入隐藏节点（角标 / 图片 alt），只在 innerText 为空时兜底。
  const byInner = txt(el).split('\n').map(s => s.trim()).filter(Boolean);
  const byText = (el.textContent || '').split('\n').map(s => s.trim()).filter(Boolean);
  const lines = byInner.length ? byInner : byText;

  // 头像 alt / title 只作最后兜底，且忽略通用占位（reminder 等图标名）
  const GENERIC_ALT = /^(reminder|avatar|img|image|icon|头像|默认头像|icon_reminder)$/i;
  const alt = [...el.querySelectorAll('[alt], [title]')]
    .map(x => (x.getAttribute('alt') || x.getAttribute('title') || '').trim())
    .filter(t => t && t.length <= 24 && !TIME_RE.test(t) && !GENERIC_ALT.test(t))[0] || '';

  let nick = lines[0] || '';
  let body = lines.slice(1);
  // 仅当昵称确实缺失（空 / 纯数字 / 纯时间）时才用 alt 兜底
  if (alt && (/^\d+$/.test(nick) || TIME_RE.test(nick) || !nick)) {
    if (nick !== alt) body = lines.slice(0);
    nick = alt;
  }

  let time = '';
  let preview = '';
  if (body.length) {
    const last = body[body.length - 1];
    if (TIME_RE.test(last) && body.length >= 2) {
      time = last;
      preview = body.slice(0, -1).join(' ');
    } else {
      preview = body.join(' ');
    }
  }

  return {
    key: nick, nick, preview, time,
    unreadDot: hasUnreadDot(el),
    active: /conversation-item-active/.test(String(el.className))
  };
}

function snapshot() {
  const online = !isLoggedOut();
  const conversations = [];

  for (const el of convItems().slice(0, 60)) {
    const c = parseConv(el);
    if (!c.nick || SKIP_NICKS.some(s => c.nick.includes(s))) continue;
    if (!c.preview || /^\d+$/.test(c.nick)) continue;
    // 预览本身是时间文案 = 占位项（昵称未渲染），跳过
    if (/^(刚刚|\d+分钟前|\d+小时前|昨天|前天|\d{1,2}:\d{2})$/.test(c.preview)) continue;

    const prev = convState[c.key];
    const firstSeen = !prev;
    let unread = 0;
    if (!prev) {
      convState[c.key] = { preview: c.preview, unread: 0 };
    } else if (c.active) {
      unread = 0;
      convState[c.key] = { preview: c.preview, unread: 0 };
    } else {
      // 只用「最后一条消息」判断新消息，时间文案每分钟都在变，不能作为信号
      const changed = c.preview !== prev.preview;
      unread = changed ? Math.min((prev.unread || 0) + 1, 9) : (prev.unread || 0);
      if (changed) convState[c.key] = { preview: c.preview, unread };
    }

    conversations.push({
      convKey: c.key,
      nick: c.nick,
      preview: c.preview,
      time: c.time,
      timeLabel: c.time,
      unread,
      firstSeen,
      dot: c.unreadDot,
      ts: Date.now()
    });
  }
  saveState();

  const sig = conversations.map(c => `${c.nick}#${c.preview}#${c.unread}`).join('|') + `#${online}`;
  if (sig !== lastSig || online !== lastOnline) {
    lastSig = sig;
    lastOnline = online;
    ipcRenderer.send('acc:state', {
      accId: ACC_ID,
      online,
      unread: conversations.reduce((n, c) => n + (c.unread || 0), 0),
      conversations,
      url: location.href,
      title: document.title,
      ts: Date.now()
    });
  }
}

/* ---------------- 打开会话 / 读取对话 ---------------- */

// 找到会话列表真正的可滚动容器（虚拟列表只渲染可视区内的条目）
function convScroller() {
  // 虚拟列表的滚动者是 conv-list-container 内部的 .rc-virtual-list-holder
  const inner = document.querySelector('[class*="conv-list-container"] .rc-virtual-list-holder')
    || document.querySelector('.rc-virtual-list-holder');
  if (inner && inner.scrollHeight > inner.clientHeight + 10) return inner;
  const list = document.querySelector('[class*="conv-list-container"]');
  let el = list;
  while (el && el !== document.body) {
    if (el.scrollHeight > el.clientHeight + 10) return el;
    el = el.parentElement;
  }
  return inner || null;
}

// 会话右侧面板头部显示的当前联系人昵称（用于确认真的切过去了）
function paneNick() {
  const pane = rightPane();
  if (!pane) return '';
  const lines = txt(pane).split('\n').map(s => s.trim()).filter(Boolean);
  return lines[0] || '';
}

// React 列表项吃 pointer/mouse 全套事件，单个 click() 不一定触发路由切换
function hardClick(el) {
  try {
    el.scrollIntoView({ block: 'center' });
  } catch (e) {}
  const r = el.getBoundingClientRect();
  const opt = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: r.left + Math.max(1, Math.min(24, r.width / 2)),
    clientY: r.top + r.height / 2,
    button: 0
  };
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    const Ev = /^pointer/.test(t) && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ev(t, opt));
  }
}

async function openConversation(nick) {
  const target = String(nick || '').trim();
  if (!target) return false;
  const firstOf = (el) => (txt(el).split('\n')[0] || '').trim();
  const find = () => convItems().find(el => firstOf(el) === target)
    || convItems().find(el => firstOf(el).includes(target) || target.includes(firstOf(el)))
    || convItems().find(el => txt(el).includes(target));
  const matched = () => {
    const cur = paneNick();
    return !!cur && (cur === target || cur.includes(target) || target.includes(cur));
  };

  let hit = find();
  if (!hit) {
    // 虚拟列表：滚到底再找一次
    const sc = convScroller();
    if (sc) {
      sc.scrollTop = sc.scrollHeight;
      await sleep(600);
      hit = find();
      if (!hit) {
        sc.scrollTop = 0;
        await sleep(400);
        hit = find();
      }
    }
  }
  if (!hit) return false;

  for (let attempt = 0; attempt < 3; attempt++) {
    hardClick(hit);
    await sleep(1000 + attempt * 400);
    if (matched()) return true;
    // 二次尝试：点在昵称文字节点上
    const inner = [...hit.querySelectorAll('*')].find(x => (txt(x).trim() === target) && x.offsetParent !== null);
    if (inner) {
      hardClick(inner);
      await sleep(1000);
      if (matched()) return true;
    }
  }
  return false;
}

function rightPane() {
  const list = document.querySelector('[class*="conv-list-container"]');
  const container = list ? list.closest('[class*="chat-container"]') : document.querySelector('[class*="chat-container"]');
  if (!container) return null;
  const kids = [...container.children].filter(c => c.offsetParent !== null);
  return kids.length > 1 ? kids[kids.length - 1] : null;
}

function messageNodes() {
  const pane = rightPane();
  if (!pane) return [];
  const cands = [...pane.querySelectorAll('[class*="message"], [class*="bubble"], [class*="msg-item"]')]
    .filter(el => el.offsetParent !== null && txt(el).length > 0 && txt(el).length < 300);
  // 去掉层层包裹：只保留最内层有文本的节点
  return cands.filter(el => !cands.some(other => other !== el && el.contains(other)));
}

function dirOf(el) {
  const cls = String(el.className || '');
  if (/message-text-left/.test(cls)) return 'buyer';
  if (/message-text-right/.test(cls)) return 'seller';
  if (/left/.test(cls)) return 'buyer';
  if (/right/.test(cls)) return 'seller';
  return 'unknown';
}

function readThread(limit = 12) {
  // 实测 goofish IM：每条消息是 .message-row--xxx，行内文本 = [发送方昵称, 消息内容(, 未读)]
  const pane = rightPane();
  const headerNick = pane ? (txt(pane).split('\n').map(s => s.trim()).filter(Boolean)[0] || '') : '';
  let rows = [...document.querySelectorAll('[class*="message-row"]')].filter(el => el.offsetParent !== null);
  rows = rows.filter(el => !rows.some(other => other !== el && el.contains(other)));
  if (rows.length) {
    // 用“消息文字所在节点”的横向位置判定买卖双方：右侧=卖家(自己)，左侧=买家。
    const paneRect = pane ? pane.getBoundingClientRect() : null;
    const paneMid = paneRect ? paneRect.left + paneRect.width / 2 : null;
    const rectOfText = (row, text) => {
      const want = String(text || '').trim();
      if (!want) return null;
      const cands = [...row.querySelectorAll('*')]
        .filter(x => x.offsetParent !== null && (x.innerText || '').trim() === want);
      if (!cands.length) return null;
      let best = null, depth = -1;
      for (const c of cands) {
        let d = 0, p = c;
        while ((p = p.parentElement) && p !== row) d++;
        if (d > depth) { depth = d; best = c; }
      }
      return best ? best.getBoundingClientRect() : null;
    };
    return rows.slice(-limit).map((el, i) => {
      const lines = txt(el).split('\n').map(s => s.trim()).filter(Boolean).filter(t => !/^(未读|已读)$/.test(t));
      if (lines.length <= 1) return null; // 纯事件行（如“某某正在输入”），跳过
      const label = lines[0];
      const text = (lines.length > 1 ? lines.slice(1) : lines).join(' ').trim().slice(0, 300);
      let dir = dirOf(el);
      if (!dir || dir === 'unknown') {
        const r = rectOfText(el, text);
        if (r && r.width && paneMid !== null) {
          const mid = r.left + r.width / 2;
          dir = mid > paneMid ? 'seller' : 'buyer';
        } else if (!label) {
          dir = 'unknown';
        } else if (headerNick && label === headerNick) {
          dir = 'buyer';
        } else {
          dir = 'seller';
        }
      }
      return { i, dir, label, cls: String(el.className || '').slice(0, 60), text };
    }).filter(Boolean);
  }
  const nodes = messageNodes();
  if (nodes.length) {
    return nodes.slice(-limit).map((el, i) => ({
      i,
      dir: dirOf(el),
      cls: String(el.className || '').slice(0, 60),
      text: txt(el).slice(0, 200)
    }));
  }
  if (!pane) return [];
  const lines = txt(pane).split('\n').map(s => s.trim()).filter(Boolean);
  return lines.slice(-limit).map((t, i) => ({ i, dir: 'unknown', text: t }));
}

/* ---------------- 发送 ---------------- */

function findInput() {
  return [...document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"]')]
    .filter(el => el.offsetParent !== null && !el.disabled && !el.readOnly)
    .find(el => /消息|回复|发送/i.test(el.getAttribute('placeholder') || ''))
    || null;
}

function setValue(el, val) {
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand('insertText', false, val);
}

function findSendButton() {
  return [...document.querySelectorAll('button, div[role="button"], a, span')]
    .filter(el => el.offsetParent !== null)
    .find(el => /^发送$|发 送/.test(txt(el).trim()));
}

async function sendText({ nick, message, key }) {
  if (nick) {
    const ok = await openConversation(nick);
    if (!ok) return { ok: false, reason: 'conv_not_found' };
    await sleep(500);
  }
  const input = findInput();
  if (!input) return { ok: false, reason: 'no_input' };

  setValue(input, message);
  await sleep(260);

  const btn = findSendButton();
  if (btn) btn.click();
  else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));

  await sleep(800);
  const remain = String(input.value !== undefined ? input.value : txt(input)).trim();
  const cleared = remain.length === 0;
  // 二次确认：最近消息里能读到这段文本（避免 React 受控组件“看起来清空其实没发送”）
  const probeText = message.replace(/\s+/g, ' ').slice(0, Math.min(10, message.length));
  const seen = readThread(4).some(m => String(m.text || '').includes(probeText));
  if (cleared || seen) {
    // 发送成功后清掉本地未读
    if (nick) {
      const st = convState[nick];
      if (st) { st.unread = 0; saveState(); }
    }
    snapshot();
    return { ok: true, reason: 'ok', via: btn ? 'button' : 'enter', thread: readThread(6) };
  }
  return { ok: false, reason: 'input_still_has_text', remain: remain.slice(0, 60) };
}

/* ---------------- 采集调试 ---------------- */

function brief(el) {
  return {
    tag: el.tagName,
    cls: String(el.className || '').slice(0, 70),
    txt: txt(el).slice(0, 70),
    kids: el.children.length
  };
}

function dumpDebug() {
  return {
    accId: ACC_ID,
    url: location.href,
    title: document.title,
    online: !isLoggedOut(),
    accountName: (document.querySelector('[class*="user"], [class*="nick"]') ? txt(document.querySelector('[class*="nick"]')).slice(0, 30) : ''),
    convItems: convItems().slice(0, 12).map(el => {
      const c = parseConv(el);
      return { nick: c.nick, preview: c.preview, time: c.time, unreadDot: c.unreadDot, cls: String(el.className).slice(0, 80) };
    }),
    inputs: [...document.querySelectorAll('textarea, [contenteditable="true"]')]
      .filter(el => el.offsetParent)
      .slice(0, 5).map(el => ({ tag: el.tagName, placeholder: el.getAttribute('placeholder') || '', cls: String(el.className).slice(0, 60) })),
    buttons: [...document.querySelectorAll('button, div[role="button"], span')]
      .filter(el => el.offsetParent)
      .filter(el => ['发送', '发 送'].includes(txt(el).trim()))
      .slice(0, 6).map(brief),
    messageCls: messageNodes().slice(0, 8).map(brief),
    thread: readThread(12),
    problemItems: convItems().filter(el => {
      const c = parseConv(el);
      return /^\d+$/.test(c.nick) || !c.preview;
    }).slice(0, 2).map(el => ({ nick: parseConv(el).nick, preview: parseConv(el).preview, html: el.outerHTML.slice(0, 2600) })),
    listCls: document.querySelector('[class*="conv-list-container"]')
      ? String(document.querySelector('[class*="conv-list-container"]').className).slice(0, 80) : ''
  };
}

/* ---------------- 快捷话术：由主进程发来内容，填入输入框 ---------------- */

function fillComposer(text) {
  const input = findInput();
  if (!input) return { ok: false, reason: 'no_input' };
  setValue(input, text);
  try { input.focus(); } catch (e) {}
  return { ok: true };
}

ipcRenderer.on('ui:fill', (_e, payload) => {
  const r = fillComposer(String((payload && payload.text) || ''));
  ipcRenderer.send('acc:filled', { accId: ACC_ID, ...r });
});

/* ---------------- IPC ---------------- */

ipcRenderer.on('ui:send', async (_e, payload) => {
  const result = await sendText(payload || {});
  ipcRenderer.send('acc:sent', { accId: ACC_ID, request: payload, result });
});

// 会话头部商品卡锚点 → 这个买家到底在问哪个链接（权威口径，不用猜）
function headerItem() {
  const scope = rightPane() || document;
  const anchors = [...scope.querySelectorAll('a[href*="/item?id="]')];
  for (const a of anchors) {
    const m = String(a.getAttribute('href') || '').match(/item\?id=(\d+)/);
    if (!m) continue;
    return {
      itemId: m[1],
      href: a.href,
      text: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    };
  }
  return null;
}

// ---------- 误点链接回不来：注入“返回会话”浮标 + 拦截新窗口 ----------
const IM_URL = 'https://www.goofish.com/im';

function injectBackButton() {
  if (!document.body) return;
  if (document.getElementById('ai8-back-btn')) return;
  const btn = document.createElement('div');
  btn.id = 'ai8-back-btn';
  btn.textContent = '← 返回会话';
  btn.setAttribute('style', [
    'position:fixed', 'right:16px', 'bottom:78px', 'z-index:2147483647',
    'padding:10px 14px', 'border-radius:999px', 'background:#2563eb', 'color:#fff',
    'font:600 13px/1 -apple-system,"PingFang SC",sans-serif', 'box-shadow:0 4px 14px rgba(0,0,0,.18)',
    'cursor:pointer', 'user-select:none', 'opacity:.92'
  ].join(';'));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (location.href.includes('/im')) {
      // 已经在消息页，只是切走了会话：刷新回列表
      location.reload();
    } else if (history.length > 1) {
      history.back();
      setTimeout(() => {
        if (!location.href.includes('/im')) location.href = IM_URL;
      }, 700);
    } else {
      location.href = IM_URL;
    }
  });
  document.body.appendChild(btn);
}

// 页面里 target=_blank 的链接：不新开窗口，直接在当前窗口打开（可再点浮标返回）
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
  if (a && a.href) {
    e.preventDefault();
    location.href = a.href;
  }
}, true);

function bootOverlay() {
  injectBackButton();
  // SPA 换页后按钮会被路由清掉，定时补一下
  setInterval(injectBackButton, 4000);
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootOverlay);
} else {
  bootOverlay();
}

ipcRenderer.on('ui:thread', async (_e, payload) => {
  const { reqId, nick } = payload || {};
  let thread = [];
  let opened = true;
  let item = null;
  if (nick) {
    opened = await openConversation(nick);
    await sleep(700);
    if (opened) {
      thread = readThread(12);
      item = headerItem();
    }
  }
  ipcRenderer.send('acc:thread', { accId: ACC_ID, reqId, nick, opened, thread, item });
});

ipcRenderer.on('ui:command', (_e, cmd) => {
  const type = cmd && cmd.type;
  if (type === 'markRead') {
    for (const k of Object.keys(convState)) {
      if (convState[k]) convState[k].unread = 0;
    }
    saveState();
    snapshot();
  } else if (type === 'refresh') {
    snapshot();
  }
});

ipcRenderer.on('ui:debug', () => {
  ipcRenderer.send('acc:debug', dumpDebug());
});

window.addEventListener('error', (e) => {
  ipcRenderer.send('acc:log', { accId: ACC_ID, level: 'error', msg: String(e.message || e) });
});

let loopStarted = false;
function loop() {
  if (!loopStarted) { loopStarted = true; }
  try { snapshot(); } catch (e) {
    ipcRenderer.send('acc:log', { accId: ACC_ID, level: 'warn', msg: 'snapshot fail: ' + e.message });
  }
  setTimeout(loop, 4000 + Math.random() * 5000);
}

window.addEventListener('DOMContentLoaded', () => setTimeout(loop, 1500));

/* 开发期探针：点开第一个会话并读取对话，用于校准 thread 解析（DESK_PROBE=1） */
if (process.env && process.env.DESK_PROBE) {
  setTimeout(async () => {
    const items = convItems();
    if (items[0]) items[0].click();
    await sleep(900);
    ipcRenderer.send('acc:debug', dumpDebug());
  }, 9000);
}
