'use strict';

const { app, BrowserWindow, WebContentsView, Menu, ipcMain, session, powerSaveBlocker, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const store = require('./src/store');
const zeroStreak = new Map(); // accId -> 连续 0 条会话快照次数（判断掉登录）
const ai = require('./src/ai');
const memory = require('./src/memory');
const market = require('./src/market');
const bridge = require('./bridge');
let bridgeHandle = null;

/* 所有数据放在 ~/XianyuDesk，便于整目录备份 / 迁移 */
const ROOT = process.env.DESK_DATA_ROOT ? path.resolve(process.env.DESK_DATA_ROOT) : path.join(os.homedir(), 'XianyuDesk');
app.setPath('userData', path.join(ROOT, 'app-data'));

app.setName('闲鱼客服台');
if (process.platform === 'win32') app.setAppUserModelId('com.xianyu.desk');

/* Windows 下没有控制台，异常写到 data/main.log 方便排查 */
process.on('uncaughtException', (err) => {
  try {
    fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
    fs.appendFileSync(path.join(ROOT, 'data', 'main.log'),
      `[${new Date().toISOString()}] ${err && err.stack || err}\n`);
  } catch (e) {}
});
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let panelWin = null;
let psbId = null;
const views = new Map();         // accId -> WebContentsView（同一窗口内的隔离视图）

// 兜底巡检：页面卡住 / 掉登录时 preload 的 acc:state 会停发，
// 超过 2 分钟没有快照就主动探一次 DOM，没会话就清掉该号的幽灵未读。
setInterval(async () => {
  for (const [accId, v] of views) {
    try {
      if (!v || v.webContents.isDestroyed()) continue;
      const acc = store.getAccount(accId) || {};
      if (acc.lastOnlineAt && Date.now() - acc.lastOnlineAt < 120000) continue;
      const n = await v.webContents.executeJavaScript(
        '(() => { const h = document.querySelector(".rc-virtual-list-holder-inner"); if (h && h.children.length) return h.children.length; return document.querySelectorAll(\'[class*="conversation-item"]\').length; })()',
        true
      );
      if (n === 0) {
        store.clearInbox(accId);
        store.updateAccount(accId, { loginLostAt: Date.now() });
        broadcast();
      }
    } catch (e) {}
  }
}, 120000);
let activeAccId = null;
let chatRect = { x: 280, y: 56, width: 1000, height: 780 };
const runtime = new Map();       // accId -> { online, unread, convCount, ts, url, lastSeenOnline }
let broadcastTimer = null;

const OK_URL = /(^|\.)goofish\.com$|(^|\.)taobao\.com$|(^|\.)alicdn\.com$|(^|\.)alibaba\.com$/;

function broadcast(force) {
  if (force) { flush(); return; }
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => { broadcastTimer = null; flush(); }, 700);
}

function flush() {
  if (!panelWin || panelWin.isDestroyed()) return;
  const payload = {
    accounts: store.listAccounts(),
    runtime: Object.fromEntries(runtime),
    inbox: store.listInbox().slice(0, 200),
    ai: store.getAIConfig(),
    pricing: store.listPricing(),
    open: [...views.keys()],
    active: activeAccId
  };
  panelWin.webContents.send('ui:state', payload);
}

function createPanel() {
  panelWin = new BrowserWindow({
    width: 1280, height: 860, minWidth: 980, minHeight: 640,
    title: '闲鱼客服台',
    icon: path.join(__dirname, 'assets', 'app-icon.png'),
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'panel-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  panelWin.loadFile(path.join(__dirname, 'renderer', 'panel.html'), { search: process.env.DESK_TAB ? 'tab=' + process.env.DESK_TAB : '' });

  /* 测试：验证侧栏折叠按钮真的生效，并被还原（不污染 localStorage） */
  if (process.env.DESK_SIDES_TEST) {
    panelWin.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const after = await panelWin.webContents.executeJavaScript(
            `(()=>{const L=document.querySelector('.acc-side'),R=document.querySelector('#qrPanel');` +
            `const before=L.className+' | '+R.className;` +
            `document.querySelector('#sideLeftToggle').click();document.querySelector('#sideRightToggle').click();` +
            `const imm=L.className+' | '+R.className;` +
            `const ls=localStorage.getItem('desk.sideCollapsed');` +
            `return JSON.stringify({before,imm,ls,rw:R.getBoundingClientRect().width,lw:L.getBoundingClientRect().width});})()`);
          fs.writeFileSync(path.join(ROOT, 'data', 'sides.json'), JSON.stringify({ after, chatRect }, null, 2));
          setTimeout(async () => {
            const back = await panelWin.webContents.executeJavaScript(
              `(()=>{document.querySelector('#sideLeftToggle').click();document.querySelector('#sideRightToggle').click();localStorage.removeItem('desk.sideCollapsed');` +
              `return document.querySelector('.acc-side').className+' || '+document.querySelector('#qrPanel').className;})()`);
            fs.appendFileSync(path.join(ROOT, 'data', 'sides.json'), '\n' + JSON.stringify({ back }));
          }, 2000);
        } catch (e) { console.error('[sides]', e.message); }
      }, 6000);
    });
  }

  /* 测试：只做视觉收起，用于截图 */
  if (process.env.DESK_SIDES_COLLAPSE) {
    panelWin.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        panelWin.webContents.executeJavaScript(
          "document.querySelector('.acc-side').classList.add('collapsed');document.querySelector('#qrPanel').classList.add('collapsed');"
        ).catch(() => {});
      }, 9000);
    });
  }
  devShot(panelWin, 'panel');
  panelWin.on('closed', () => { panelWin = null; });
  panelWin.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

/** 开发期截图（仅当设置 DESK_SHOT 时），用于验证界面渲染 */
function devShot(win, name) {
  if (!process.env.DESK_SHOT) return;
  devShotWC(win.webContents, name);
}

function devShotWC(wc, name) {
  if (!process.env.DESK_SHOT) return;
  wc.once('did-finish-load', () => {
    setTimeout(async () => {
      try {
        const img = await wc.capturePage();
        fs.writeFileSync(path.join(process.env.DESK_SHOT, `${name}.png`), img.toPNG());
      } catch (e) { console.error('[shot]', e.message); }
      if (name !== 'panel') wc.send('ui:debug');
    }, 12000);
  });
}

function cleanUA(ua) {
  return String(ua || '')
    .replace(/\sElectron\/[\d.]+/i, '')
    .replace(/\sxianyu-desk\/[\d.]+/i, '')
    .replace(/\sapp\/[\d.]+/i, '');
}

function applyVisibility(accId, view) {
  const active = accId === activeAccId;
  try { if (typeof view.setVisible === 'function') view.setVisible(active); } catch (e) {}
  if (active) {
    view.setBounds(chatRect);
  } else {
    // 移出可视区但保持挂载：让页面继续跑，避免切走后心跳和轮询停掉
    view.setBounds({ x: -4000, y: -4000, width: chatRect.width, height: chatRect.height });
  }
}

function activateAccount(id) {
  activeAccId = id || null;
  for (const [accId, v] of views) applyVisibility(accId, v);
  if (panelWin && !panelWin.isDestroyed()) {
    panelWin.webContents.send('ui:active', activeAccId);
  }
}

function attachContextMenu(wc) {
  wc.on('context-menu', (_e, params) => {
    const tpl = [];
    if (params.isEditable) {
      tpl.push({ label: '剪切', click: () => wc.cut() });
      tpl.push({ label: '复制', click: () => wc.copy() });
      tpl.push({ label: '粘贴', click: () => wc.paste() });
      tpl.push({ type: 'separator' });
      tpl.push({ label: '全选', click: () => wc.selectAll() });
    } else if (params.selectionText && params.selectionText.trim()) {
      tpl.push({ label: `复制（${params.selectionText.trim().slice(0, 12)}…）`, click: () => wc.copy() });
      tpl.push({ label: '全选', click: () => wc.selectAll() });
    } else {
      tpl.push({ label: '刷新页面', click: () => wc.reload() });
    }
    if (!tpl.length) return;
    Menu.buildFromTemplate(tpl).popup({ window: panelWin });
  });
}

function openAccount(acc, opts = {}) {
  const existing = views.get(acc.id);
  if (existing) {
    if (!existing.webContents.isDestroyed()) {
      if (opts.activate !== false) activateAccount(acc.id);
      return existing;
    }
    views.delete(acc.id);
  }

  const partition = `persist:${acc.id}`;
  const ses = session.fromPartition(partition);
  ses.setUserAgent(cleanUA(ses.getUserAgent()));
  ses.setDownloadPath(path.join(ROOT, 'downloads', acc.id));
  // 复制/粘贴等剪贴板权限必须放行，否则网页里「复制」会报失败；其余一律拒绝
  ses.setPermissionRequestHandler((_wc, perm, cb) => {
    cb(['clipboard-read', 'clipboard-sanitized-write', 'clipboard-write'].includes(perm));
  });
  if (acc.proxy) {
    try { ses.setProxy({ proxyRules: acc.proxy }); } catch (e) { console.error('[proxy]', acc.id, e.message); }
  }

  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: path.join(__dirname, 'account-preload.js'),
      additionalArguments: [`--acc-id=${acc.id}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,        // 关键：非前台账号也保持心跳
      spellcheck: false
    }
  });
  view.setBackgroundColor('#ffffff');

  if (panelWin && !panelWin.isDestroyed()) panelWin.contentView.addChildView(view);

  view.webContents.loadURL(acc.msgUrl || 'https://www.goofish.com/im');
  attachContextMenu(view.webContents);
  devShotWC(view.webContents, acc.id);

  view.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (OK_URL.test(u.hostname)) { view.webContents.loadURL(url); return { action: 'deny' }; }
    } catch (_) { /* ignore */ }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 单个视图崩溃只重载它自己，不影响其他号
  view.webContents.on('render-process-gone', (_e, details) => {
    console.error('[crash]', acc.id, details.reason);
    setTimeout(() => {
      try { if (!view.webContents.isDestroyed()) view.webContents.reload(); } catch (e) {}
    }, 5000);
  });

  views.set(acc.id, view);
  if (opts.activate !== false) activateAccount(acc.id);
  else applyVisibility(acc.id, view);
  broadcast(true);
  return view;
}

/* ---------------- IPC：账号 ---------------- */

ipcMain.handle('app:accounts', () => ({
  accounts: store.listAccounts(),
  runtime: Object.fromEntries(runtime),
  inbox: store.listInbox().slice(0, 200),
  ai: store.getAIConfig(),
  pricing: store.listPricing(),
  open: [...views.keys()],
  active: activeAccId,
  root: ROOT,
  codeRoot: __dirname
}));

ipcMain.handle('acc:open', (_e, { id }) => {
  const acc = store.getAccount(id);
  if (!acc) return { ok: false, reason: 'not_found' };
  openAccount(acc, { activate: true });
  return { ok: true };
});

ipcMain.handle('acc:activate', (_e, { id }) => { activateAccount(id); return { ok: true }; });

if (process.env.DESK_LAYOUT_LOG) {
  setTimeout(() => {
    try {
      const v = activeAccId ? views.get(activeAccId) : null;
      fs.writeFileSync(path.join(ROOT, 'data', 'layout.json'), JSON.stringify({
        window: panelWin && panelWin.getContentBounds(),
        chatRect,
        activeAccId,
        viewBounds: v ? v.getBounds() : null
      }, null, 2));
    } catch (e) { console.error('[layout]', e.message); }
  }, 14000);
}

ipcMain.handle('layout:chat', (_e, rect) => {
  if (!rect || !rect.width || !rect.height) return { ok: false };
  chatRect = {
    x: Math.round(rect.x), y: Math.round(rect.y),
    width: Math.round(rect.width), height: Math.round(rect.height)
  };
  if (activeAccId) {
    const v = views.get(activeAccId);
    if (v) v.setBounds(chatRect);
  }
  return { ok: true, chatRect };
});


/* ---------------- 行情采样 / 热度报告 ---------------- */

const MARKET = { chain: Promise.resolve(), lastAt: new Map() };

/** 用某个已登录号的 session 打开搜索页，采一页搜索结果（只读，不发消息） */
async function collectSearch(q) {
  const cfg = market.getConfig();
  const accId = cfg.accountId || 'acc_001';
  // 直接复用该号的登录态（userData 已指向真实数据根）；另建分区会因为登录 cookie 域不完整变游客
  const ses = session.fromPartition('persist:' + accId);
  try { ses.setUserAgent(cleanUA(ses.getUserAgent())); } catch (e) {}

  const win = new BrowserWindow({
    show: false, width: 1280, height: 900,
    webPreferences: { session: ses, backgroundThrottling: false, images: true }
  });
  const ck = await ses.cookies.get({ name: 'unb' }).catch(() => []);
  let loadErr = '';
  try {
    await win.loadURL('https://www.goofish.com/search?q=' + encodeURIComponent(q)).catch((e) => { loadErr = String((e && e.message) || e); });
    // 页面会先出一个骨架再异步填结果，最多等 30 秒
    let cards = 0;
    for (let i = 0; i < 12; i++) {
      await sleep(2500);
      const st = await win.webContents.executeJavaScript(`({ c: document.querySelectorAll('a[href*="/item?id="]').length, empty: /没有找到你想要的宝贝/.test(document.body.innerText) })`).catch(() => ({ c: 0, empty: false }));
      if (st.c > 0 || st.empty) { cards = st.c; break; }
    }
    for (let i = 0; i < 3; i++) {
      await win.webContents.executeJavaScript('window.scrollBy(0, 900); true').catch(() => {});
      await sleep(1200);
    }
    const out = await win.webContents.executeJavaScript(`(() => {
      const items = []; const seen = new Set();
      const bodyText = document.body.innerText || '';
      const noResult = /没有找到你想要的宝贝/.test(bodyText);
      if (noResult) return { url: location.href, needLogin: false, empty: true, bodyLen: bodyText.length, items: [] };
      const cards = Array.from(document.querySelectorAll('a[href*="/item?id="]'));
      for (const a of cards) {
        const href = a.getAttribute('href') || '';
        const m = href.match(/id=(\\d+)/); if (!m) continue;
        const id = m[1]; if (seen.has(id)) continue; seen.add(id);
        // 商品卡本身就是这个 a.feeds-item-wrap，再往上爬会拿到整个列表容器的文本（所有商品变成同一条）
        const card = a.closest('[class*="feeds-item-wrap"]') || a;
        const text = (card.innerText || a.innerText || '').replace(/\\s+/g, ' ').trim();
        const priceM = text.match(/¥\\s*([\\d.,]+)/);
        const wantM = text.match(/([\\d,]+)\\s*人想要/);
        const titleAttr = card.querySelector('[title]') && card.querySelector('[title]').getAttribute('title');
        const title = (titleAttr || text.split('¥')[0] || '').replace(/^【[^】]*】/, '').trim().slice(0, 90);
        const areaM = text.match(/(江苏|浙江|上海|北京|广东|福建|山东|安徽|河南|河北|湖北|湖南|四川|重庆|江西|陕西|辽宁|天津|广西|云南|贵州|山西|黑龙江|吉林|甘肃|海南|新疆|西藏|宁夏|青海|内蒙古|香港|澳门|台湾)/);
        const tags = ['新发布','降价','包邮','验货宝','严选','转卖','超赞鱼小铺','全新','个人闲置'].filter(t => text.includes(t));
        items.push({
          id, title,
          price: priceM ? Number(priceM[1].replace(/,/g, '')) : null,
          want: wantM ? Number(wantM[1].replace(/,/g, '')) : 0,
          area: areaM ? areaM[1] : '', tags,
          url: 'https://www.goofish.com/item?id=' + id
        });
      }
      return {
        url: location.href,
        needLogin: items.length === 0 && /登录后可以更懂你|立即登录/.test(bodyText),
        empty: false,
        bodyLen: bodyText.length,
        head: bodyText.slice(0, 120),
        items
      };
    })()`);
    out.loadErr = loadErr;
    out.loggedIn = ck.length > 0;
    if ((out.items || []).length) {
      out.items = out.items.filter(i => i.price != null && i.price > 0);
    }
    if (!(out.items || []).length) {
      try {
        fs.writeFileSync(path.join(ROOT, 'data', 'market-debug.json'), JSON.stringify({ q, ...out }, null, 2));
      } catch (e) {}
    }
    return out;
  } finally {
    try { win.destroy(); } catch (e) {}
  }
}

function pricingForEvent(q) {
  const all = store.listPricing().filter(r => r.enabled !== false);
  const hit = all.filter(r => r.event && (q.includes(r.event) || r.event.includes(q) || (r.note || '').includes(q)));
  return hit.length ? hit : [];
}

async function scanMarket(q) {
  const cfg = market.getConfig();
  const last = MARKET.lastAt.get(q) || 0;
  if (Date.now() - last < 45e3) {
    return { ok: false, error: `刚刚采过，${Math.ceil((45e3 - (Date.now() - last)) / 1000)} 秒后再试` };
  }
  MARKET.lastAt.set(q, Date.now());

  const raw = await collectSearch(q);
  if (!raw.items.length) {
    if (raw.empty) return { ok: false, empty: true, error: `闲鱼上暂时搜不到「${q}」的在售商品（可能售罄/下架/词太长），换个更短的词试试` };
    const why = raw.needLogin || (!raw.loggedIn)
      ? `采集号 ${cfg.accountId} 没有登录态，先去账号页扫码登录再采`
      : (raw.loadErr ? '搜索页没加载出来：' + raw.loadErr : `没采到商品（页面 ${raw.bodyLen} 字）`);
    return { ok: false, error: why };
  }
  const stats = market.computeStats(raw.items, pricingForEvent(q));
  const sample = market.appendSample(q, raw.items, stats);
  return { ok: true, sample, count: raw.items.length, stats };
}

async function marketReport(q) {
  const cfg = store.getAIConfig();
  if (!cfg || !cfg.apiKey) return { ok: false, error: '先在设置里填 DeepSeek 的 API Key' };
  const latest = market.loadLatest(q);
  if (!latest) return { ok: false, error: '先采一次数据，再生成报告' };
  const prompt = market.reportPrompt(q, latest, pricingForEvent(q));
  const res = await fetch(cfg.baseURL.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model, temperature: 0.4, max_tokens: 700,
      messages: [
        { role: 'system', content: [
          '你是演唱会票务行情分析师，服务对象是闲鱼上的票务卖家。',
          '只依据给定数据说话，不要编造数据里没有的数字。',
          '用中文输出五段，每段以【】小标题开头：',
          '【竞争格局】在售数量与想要热度的关系，谁在抢占；',
          '【价格带】最低/中位/最高价说明，和面值比的溢价或折价；',
          '【建议挂牌】结合他的底价与目标区间，给一个具体挂牌价和一个可让到的下限；',
          '【补票优先级】哪一档更值得补货/加推；',
          '【风险提示】一句话，提醒假票、验货宝、面交或价格战风险。',
          '总字数 300~500 字，不要 markdown 表格。'
        ].join('\n') },
        { role: 'user', content: prompt }
      ]
    })
  });
  if (!res.ok) throw new Error('DeepSeek ' + res.status);
  const data = await res.json();
  const text = String(data.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('模型没返回内容');
  market.saveReport(q, text, cfg.model);
  return { ok: true, text, ts: Date.now() };
}

ipcMain.handle('market:list', () => ({ ok: true, list: market.listKeywords(), config: { accountId: market.getConfig().accountId } }));
ipcMain.handle('market:add', (_e, { q }) => {
  try { return { ok: true, list: market.addKeyword(q) }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('market:remove', (_e, { q }) => ({ ok: true, list: market.removeKeyword(q) }));
ipcMain.handle('market:detail', (_e, { q }) => {
  const latest = market.loadLatest(q);
  const history = market.loadHistory(q).slice(-12).map(s => ({ ts: s.ts, stats: s.stats }));
  const report = market.listKeywords().find(k => k.q === q)?.report || null;
  return { ok: true, latest, history, report };
});
ipcMain.handle('market:scan', async (_e, { q }) => {
  const run = MARKET.chain.then(() => scanMarket(q)).catch(e => ({ ok: false, error: e.message }));
  MARKET.chain = run.then(() => {});
  return run;
});
ipcMain.handle('market:report', async (_e, { q }) => {
  try { return await marketReport(q); } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('acc:openAll', (_e, { ids, staggerMs = 3500 }) => {
  const list = (ids && ids.length ? ids.map(id => store.getAccount(id)) : store.listAccounts())
    .filter(a => a && a.enabled);
  list.forEach((acc, i) => setTimeout(() => openAccount(acc, { activate: false }), i * staggerMs));
  return { ok: true, count: list.length, staggerMs };
});

ipcMain.handle('acc:close', (_e, { id }) => {
  const v = views.get(id);
  if (v) {
    try { if (panelWin) panelWin.contentView.removeChildView(v); } catch (e) {}
    try { v.webContents.close(); } catch (e) {}
    views.delete(id);
    runtime.delete(id);
    if (activeAccId === id) {
      const next = [...views.keys()].find(x => x !== id) || null;
      activateAccount(next);
    }
    broadcast(true);
  }
  return { ok: true };
});

ipcMain.handle('acc:reload', (_e, { id }) => {
  const v = views.get(id);
  if (v && !v.webContents.isDestroyed()) v.webContents.reload();
  return { ok: true };
});

ipcMain.handle('acc:focus', (_e, { id }) => {
  if (panelWin && !panelWin.isDestroyed()) { panelWin.show(); panelWin.focus(); }
  activateAccount(id);
  return { ok: true };
});

ipcMain.handle('acc:save', (_e, { id, patch }) => store.updateAccount(id, patch));

ipcMain.handle('acc:debug', (_e, { id }) => {
  const v = views.get(id);
  if (!v || v.webContents.isDestroyed()) return { ok: false, reason: 'not_open' };
  v.webContents.send('ui:debug');
  return { ok: true };
});

ipcMain.handle('msg:fill', (_e, { accountId, text }) => {
  const id = accountId || activeAccId;
  const v = id ? views.get(id) : null;
  if (!v || v.webContents.isDestroyed()) return { ok: false, reason: 'view_not_open' };
  v.webContents.send('ui:fill', { text });
  return { ok: true };
});

ipcMain.on('acc:filled', (_e, data) => {
  if (panelWin && !panelWin.isDestroyed()) panelWin.webContents.send('ui:filled', data || {});
});

ipcMain.handle('scripts:forAccount', (_e, { accountId }) => {
  const acc = store.getAccount(accountId) || {};
  return store.listScripts()
    .filter(s => s.scope === 'shared' || (s.scope === 'group' && s.group && s.group === acc.group)
      || (s.scope === 'account' && s.accountId === accountId))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0));
});

ipcMain.handle('app:openRoot', () => { shell.openPath(ROOT); return true; });

/* 读取某个会话的最近对话（用于 AI 上下文） */
const pendingThreads = new Map();

function readThread(accountId, nick) {
  const v = views.get(accountId);
  if (!v || v.webContents.isDestroyed()) return Promise.resolve({ ok: false, reason: 'window_not_open', thread: [] });
  const reqId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve) => {
    pendingThreads.set(reqId, resolve);
    v.webContents.send('ui:thread', { reqId, nick });
    setTimeout(() => {
      if (pendingThreads.has(reqId)) {
        pendingThreads.delete(reqId);
        resolve({ ok: false, reason: 'timeout', thread: [] });
      }
    }, 6000);
  });
}

ipcMain.handle('msg:thread', (_e, { accountId, nick }) => readThread(accountId, nick));

ipcMain.on('acc:thread', (_e, data) => {
  const resolve = pendingThreads.get(data && data.reqId);
  if (!resolve) return;
  pendingThreads.delete(data.reqId);
  const item = data.item || null;
  // 把“这个会话属于哪个商品链接”记到收件箱，后面报价直接按链接取资料
  try {
    if (item && item.itemId && data.nick) {
      const key = `${data.accId}|${data.nick}`;
      if (store.listInbox().some((x) => x.key === key)) {
        store.patchInbox(key, { itemId: item.itemId, itemText: item.text || '' });
      }
    }
  } catch (e) {}
  resolve({ ok: true, opened: data.opened !== false, thread: data.thread || [], item });
});

/* ---------------- IPC：收件箱管理 ---------------- */

function tellViews(cmd) {
  for (const v of views.values()) {
    try { if (!v.webContents.isDestroyed()) v.webContents.send('ui:command', cmd); } catch (e) {}
  }
}

ipcMain.handle('inbox:markRead', (_e, { accId }) => {
  store.markAllRead(accId || null);
  tellViews({ type: 'markRead' });
  broadcast(true);
  return { ok: true };
});

ipcMain.handle('inbox:clear', (_e, { accId }) => {
  store.clearInbox(accId || null);
  tellViews({ type: 'markRead' });
  broadcast(true);
  return { ok: true };
});

ipcMain.handle('inbox:refresh', () => {
  tellViews({ type: 'refresh' });
  broadcast(true);
  return { ok: true };
});

/* ---------------- IPC：话术 ---------------- */

ipcMain.handle('scripts:list', () => store.listScripts());
ipcMain.handle('pricing:list', () => store.listPricing());
ipcMain.handle('pricing:save', (_e, input) => store.savePricing(input));
ipcMain.handle('pricing:delete', (_e, id) => store.deletePricing(id));
ipcMain.handle('pricing:match', (_e, text) => store.matchPricing(text));
ipcMain.handle('scripts:save', (_e, input) => store.saveScript(input));
ipcMain.handle('scripts:delete', (_e, id) => store.deleteScript(id));
ipcMain.handle('scripts:match', (_e, { accountId, group, text }) => store.matchScripts({ accountId, group, text }));

/* ---------------- IPC：AI ---------------- */

ipcMain.handle('ai:get', () => store.getAIConfig());
ipcMain.handle('ai:set', (_e, patch) => store.setAIConfig(patch));

ipcMain.handle('style:get', () => ({
  style: memory.getStyle(),
  samples: memory.styleSamplesCount()
}));

ipcMain.handle('style:learn', async (_e, { recent } = {}) => {
  const cfg = store.getAIConfig();
  if (!cfg || !cfg.apiKey) return { ok: false, error: '先在设置里填 DeepSeek 的 API Key' };
  const list = memory.listSamples(Number(recent) || 80);
  if (list.length < 5) return { ok: false, error: `样本太少（现在 ${list.length} 条），让 AI 多回几轮或手动发几条再来` };
  const prompt = '下面是我（闲鱼票务卖家）真实发出去的客服回复，每条一行。请总结我的说话风格：'
    + '称呼习惯、句子长短、常用语气词、报价口径、催单方式、标点表情习惯。'
    + '输出一段 200 字以内的第三人称描述，直接给结论，不要评价好坏，不要分点。\n\n'
    + list.map(x => '- ' + x.text).join('\n');
  try {
    const res = await fetch(cfg.baseURL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify({
        model: cfg.model, temperature: 0.3, max_tokens: 300,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!res.ok) return { ok: false, error: 'LLM ' + res.status };
    const data = await res.json();
    const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '').trim();
    if (!text) return { ok: false, error: '模型没返回内容' };
    memory.saveStyle({ profile: text, samples: list.length });
    return { ok: true, profile: text, samples: list.length };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('ai:suggest', async (_e, { key, text, accountId, history }) => {
  const acc = store.getAccount(accountId) || {};
  const item = store.listInbox().find(x => x.key === key) || {};
  const msg = String(text || item.preview || '');
  const result = await ai.suggest({
    text: msg,
    accountId,
    group: acc.group,
    history: Array.isArray(history) ? history : [],
    ctx: { account: acc.name, owner: acc.owner, key }
  });
  const decision = ai.decide(result, store.getAIConfig(), 0);
  if (key) store.patchInbox(key, { suggestion: result, decision });
  broadcast(true);
  return { result, decision };
});

/* ---------------- IPC：发送 ---------------- */

ipcMain.handle('msg:send', async (_e, { accountId, nick, text, key, auto }) => {
  const v = views.get(accountId);
  if (!v || v.webContents.isDestroyed()) return { ok: false, reason: 'window_not_open' };
  v.webContents.send('ui:send', { nick, message: text, key });
  try { memory.addSample(text, { acc: accountId, nick, auto: !!auto }); } catch (e) {}
  return { ok: true, queued: true, auto: !!auto };
});

/* ---------------- 自动回复引擎 ---------------- */

const AUTO = {
  seen: new Map(),      // key -> { preview } 上次看到的最后一条
  lastSent: new Map(),  // key -> 我们自己刚发的内容（防止把自己消息当买家消息）
  lastAt: new Map(),    // key -> 上次自动回复时间（同会话冷却）
  count: new Map(),     // key -> 近 10 分钟自动条数
  accRate: new Map(),   // accId -> 近 1 小时自动条数时间戳
  queue: [],
  busy: false
};
const AUTO_LOG = path.join(ROOT, 'data', 'auto.log');
/** 启动后 90 秒内不自动回，留人工看一眼，也避免重启后把离线期间的消息一次性轰炸 */
const AUTO_ENABLE_AT = Date.now() + 90000;

function autoLog(obj) {
  try { fs.appendFileSync(AUTO_LOG, JSON.stringify(Object.assign({ t: new Date().toISOString() }, obj)) + '\n'); } catch (e) {}
}

function normText(s) { return String(s || '').replace(/\s+/g, ''); }
function within(arr, ms) { const now = Date.now(); return (arr || []).filter(t => now - t < ms); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 启动时把已有会话全部登记，避免把重启前的旧消息一次性自动回掉 */
function primeAuto() {
  for (const it of store.listInbox()) AUTO.seen.set(it.key, { preview: it.preview });
}

/** 每次账号回报会话列表时调用：只处理"预览变了且未读"的会话 */
function feedAuto(accId, convs) {
  if (process.env.DESK_NO_AUTO) return;
  /* 单写者锁：owner=ai8 时客服台自己的自动回复让位，避免双发 */
  if (bridgeHandle && bridgeHandle.suppressAuto()) return;
  const cfg = store.getAIConfig();
  if (!cfg.enabled || !cfg.autoSend || !cfg.apiKey) return;
  const acc = store.getAccount(accId) || {};
  if (!acc || acc.enabled === false) return;

  for (const c of convs || []) {
    if (!c || !c.nick || !c.preview) continue;
    const key = `${accId}|${c.key || c.nick}`;
    const prev = AUTO.seen.get(key);
    AUTO.seen.set(key, { preview: c.preview });

    if (prev && !c.unread) continue;                      // 有记录且没未读 → 不动
    if (prev && prev.preview === c.preview) continue;     // 内容没变 → 不动
    if (AUTO.queue.some(q => q.key === key)) continue;

    if (prev) {
      const sent = normText(AUTO.lastSent.get(key));
      // 预览开头就是我们刚发的话 → 是自己消息回显，不回
      if (sent && normText(c.preview).startsWith(sent.slice(0, 12))) continue;
      // 同会话 45 秒冷却
      if (Date.now() - (AUTO.lastAt.get(key) || 0) < 45000) continue;
    }

    AUTO.queue.push({ accId, nick: c.nick, preview: c.preview, key, at: Date.now() });
    pumpAuto();
  }
}

async function pumpAuto() {
  if (AUTO.busy) return;
  AUTO.busy = true;
  try {
    while (AUTO.queue.length) {
      const job = AUTO.queue.shift();
      try { await runAuto(job); } catch (e) { autoLog({ key: job.key, error: e.message }); }
    }
  } finally {
    AUTO.busy = false;
  }
}

async function runAuto(job) {
  if (Date.now() < AUTO_ENABLE_AT) return;
  const cfg = store.getAIConfig();
  const { accId, nick, preview, key } = job;
  const view = views.get(accId);
  const rt = runtime.get(accId) || {};
  if (!view || view.webContents.isDestroyed()) return autoLog({ key, skip: 'window_closed' });
  if (!rt.online) return autoLog({ key, skip: 'offline' });

  const acc = store.getAccount(accId) || {};
  const recentAcc = within(AUTO.accRate.get(accId), 3600e3);
  if (recentAcc.length >= 30) return autoLog({ key, skip: 'acc_hourly_cap' });
  if (recentAcc.length && Date.now() - recentAcc[recentAcc.length - 1] < 8000) return autoLog({ key, skip: 'acc_rate' });

  // 模拟人手动打字，别秒回
  await sleep(2500 + Math.random() * 4500);
  const cur = views.get(accId);
  if (!cur || cur.webContents.isDestroyed() || Date.now() - (AUTO.lastAt.get(key) || 0) < 45000) return;

  const th = await readThread(accId, nick);
  const history = (th.thread || []).filter(t => t.text).slice(-6)
    .map(t => ({ role: t.dir === 'buyer' ? 'buyer' : 'seller', text: t.text }));
  const hasBuyer = history.some(h => h.role === 'buyer');

  const result = await ai.suggest({
    text: hasBuyer ? history.filter(h => h.role === 'buyer').slice(-1)[0].text : preview,
    accountId: accId,
    group: acc.group,
    history,
    ctx: {
      account: acc.name,
      owner: acc.owner,
      key,
      nick,
      // 会话头部商品卡 → 这张单对应的链接，报价只认这个链接的资料
      itemId: (th && th.item && th.item.itemId) || (store.listInbox().find(x => x.key === key) || {}).itemId || ''
    }
  });

  const recent = within(AUTO.count.get(key), 600e3).length;
  const decision = ai.decide(result, cfg, recent);
  store.patchInbox(key, { suggestion: result, decision });
  broadcast(true);

  if (decision.action !== 'auto') {
    // 需要人接手：弹通知（同一会话 5 分钟内只提醒一次，别刷屏）
    try {
      const last = AUTO.lastAt.get('notify:' + key) || 0;
      if (decision.action === 'human' && Date.now() - last > 300e3) {
        AUTO.lastAt.set('notify:' + key, Date.now());
        if (global.__notifyHuman) global.__notifyHuman(`闲鱼 · 需要你接手（${nick}）`, `${preview}\n草稿：${result.reply || '—'}`);
      }
    } catch (e) {}
    return autoLog({ key, acc: accId, nick, buyer: preview, draft: result.reply, action: decision.action, reason: decision.reason });
  }

  const text = String(result.reply || '').trim();
  if (!text) return;

  AUTO.lastAt.set(key, Date.now());
  AUTO.lastSent.set(key, text);
  AUTO.count.set(key, within(AUTO.count.get(key), 600e3).concat(Date.now()));
  AUTO.accRate.set(accId, recentAcc.concat(Date.now()));
  cur.webContents.send('ui:send', { nick, message: text, key, auto: true });
  if (result.quote && result.quote.face != null && result.quote.price != null) {
    try { memory.recordQuote(key, result.quote); } catch (e) {}
  }
  try { memory.addSample(text, { acc: accId, nick, auto: true }); } catch (e) {}

  autoLog({
    key, acc: accId, nick, buyer: preview, reply: text,
    intent: result.intent, conf: result.confidence, action: 'auto'
  });
}

/* ---------------- 账号窗口回报 ---------------- */

ipcMain.on('acc:state', (_e, st) => {
  if (!st || !st.accId) return;
  const acc = store.getAccount(st.accId);
  if (!acc) return;
  const prev = runtime.get(st.accId) || {};
  const wasOnline = prev.online;
  runtime.set(st.accId, {
    online: st.online,
    unread: st.unread || 0,
    convCount: (st.conversations || []).length,
    ts: st.ts || Date.now(),
    url: st.url,
    conversations: (st.conversations || []).slice(0, 20)
  });

  if (st.online) {
    store.updateAccount(st.accId, { lastOnlineAt: Date.now() });
    if (!acc.cookieSince || wasOnline === false) store.updateAccount(st.accId, { cookieSince: Date.now() });
    const convCount = (st.conversations || []).length;
    if (convCount) {
      zeroStreak.set(st.accId, 0);
      if (acc.loginLostAt) store.updateAccount(st.accId, { loginLostAt: null });
      store.addInbox(st.conversations.map(c => Object.assign({}, c, { accId: st.accId })));
      feedAuto(st.accId, st.conversations);
    } else {
      // 连续两次快照都是 0 条会话 → 这个号多半掉登录了，清掉它的幽灵未读
      const streak = (zeroStreak.get(st.accId) || 0) + 1;
      zeroStreak.set(st.accId, streak);
      if (streak >= 2) {
        store.clearInbox(st.accId);
        store.updateAccount(st.accId, { loginLostAt: Date.now() });
      }
    }
  } else {
    // 离线快照（登录墙 / 页面没加载出来）：连续两次就认定掉登录，清掉幽灵未读
    const streak = (zeroStreak.get(st.accId) || 0) + 1;
    zeroStreak.set(st.accId, streak);
    if (streak >= 2) {
      store.clearInbox(st.accId);
      store.updateAccount(st.accId, { loginLostAt: Date.now() });
    }
  }
  broadcast();
});

ipcMain.on('acc:sent', (_e, payload) => {
  const { request, result, accId } = payload || {};
  if (request && request.key) {
    const patch = { sent: !!result.ok, sentAt: Date.now(), sendResult: result, auto: !!request.auto };
    if (result && result.ok) patch.unread = 0;
    store.patchInbox(request.key, patch);
    if (request.auto) autoLog({ key: request.key, acc: accId, action: 'sent', ok: !!result.ok, reason: result && result.reason });
  }
  if (panelWin && !panelWin.isDestroyed()) {
    panelWin.webContents.send('ui:sent', { accId, request, result });
  }
  try { if (bridgeHandle && bridgeHandle.onSent) bridgeHandle.onSent(accId, request, result); } catch (e) { console.error('[bridge] onSent', e.message); }
  broadcast(true);
});

ipcMain.on('acc:debug', (_e, data) => {
  if (process.env.DESK_SHOT) {
    try { fs.writeFileSync(path.join(process.env.DESK_SHOT, (data.accId || 'acc') + '.json'), JSON.stringify(data, null, 2)); } catch (e) { console.error('[dump]', e.message); }
  }
  if (panelWin && !panelWin.isDestroyed()) panelWin.webContents.send('ui:debug', data);
});

ipcMain.on('acc:log', (_e, data) => {
  console.log('[account]', JSON.stringify(data));
});

/* ---------------- 生命周期 ---------------- */

app.whenReady().then(() => {
  /* Dock 图标：开发启动器直接跑 Electron 时也能显示闲鱼图标 */
  if (process.platform === 'darwin' && app.dock) {
    try { app.dock.setIcon(path.join(__dirname, 'assets', 'app-icon.png')); } catch (e) {}
  }
  store.init();
  if (process.env.DESK_TEST_MARKREAD) {
    setTimeout(() => {
      store.markAllRead(null);
      tellViews({ type: 'markRead' });
      broadcast(true);
      console.log('[test] markAllRead done');
    }, 5000);
  }
  primeAuto();
  psbId = powerSaveBlocker.start('prevent-app-suspension');
  createPanel();

  /* 本地桥：给 AI8 Work 读取会话 / 发送 / 生成草稿（只监听 127.0.0.1 + token） */
  try {
    bridgeHandle = bridge.start({
      store,
      views,
      runtime,
      readThread,
      memory,
      ai,
      AUTO,
      configDir: path.join(ROOT, 'config'),
      dataDir: path.join(ROOT, 'data'),
      broadcast,
      // 自动发送开关（由资料库页面 / MCP / AI8 调用）
      autoControl: (patch) => {
        const body = patch || {};
        if (body.autoSend !== undefined) {
          store.setAIConfig({ autoSend: !!body.autoSend });
          // 自动发送用的是客服台自己的循环，单写者必须是 desk
          if (body.autoSend) {
            for (const a of store.listAccounts()) {
              if (a.owner !== 'desk') store.updateAccount(a.id, { owner: 'desk' });
            }
          }
        }
        if (body.autoBargain !== undefined) store.setAIConfig({ autoBargain: !!body.autoBargain });
        if (body.quoteMaxAgeHours !== undefined) store.setAIConfig({ quoteMaxAgeHours: Number(body.quoteMaxAgeHours) || 24 });
        const cfg = store.getAIConfig();
        broadcast();
        return { ok: true, autoSend: !!cfg.autoSend, autoBargain: !!cfg.autoBargain, quoteMaxAgeHours: cfg.quoteMaxAgeHours };
      },
    });
  } catch (e) {
    console.error('[bridge] start failed:', e && e.message);
  }

  // ---- CSV 一键导入：往 import/ 目录丢 csv 就生效 ----
  const importDir = path.join(ROOT, 'import');
  try {
    fs.mkdirSync(importDir, { recursive: true });
  } catch (e) {}
  const importedFiles = new Set();
  const importCsvFile = (file) => {
    try {
      if (!/\.csv$/i.test(file)) return;
      const full = path.join(importDir, file);
      const csv = fs.readFileSync(full, 'utf8');
      const out = store.importCatalogCsv(csv);
      if (out.ok) {
        importedFiles.add(file);
        fs.renameSync(full, path.join(importDir, 'done', `${Date.now()}-${file}`));
        console.log(`[catalog] imported ${file}: ${out.saved} rows`);
        broadcast();
      } else {
        console.error(`[catalog] import failed ${file}: ${out.error}`);
      }
    } catch (e) {
      console.error('[catalog] import error', file, e.message);
    }
  };
  try {
    fs.mkdirSync(path.join(importDir, 'done'), { recursive: true });
    for (const f of fs.readdirSync(importDir)) importCsvFile(f);
    fs.watch(importDir, (_evt, file) => {
      if (!file || importedFiles.has(file)) return;
      setTimeout(() => importCsvFile(file), 400);
    });
  } catch (e) {
    console.error('[catalog] watch failed', e.message);
  }

  // ---- 需要人工时提醒（转人工通知） ----
  const notifyHuman = (title, body) => {
    const safe = (s) => String(s || '').replace(/["\\]/g, '').replace(/\n/g, ' ').slice(0, 160);
    try {
      execFile('osascript', ['-e', `display notification "${safe(body)}" with title "${safe(title)}" sound name "Basso"`], () => {});
    } catch (e) {}
  };
  global.__notifyHuman = notifyHuman;

  // 启动时打开前 N 个账号（默认 1 个，方便快速扫码）；DESK_OPEN 可调，用于验证多 profile 隔离
  const bootN = process.env.DESK_OPEN != null ? Math.max(0, Number(process.env.DESK_OPEN) || 0) : 1;
  const bootList = store.listAccounts().filter(a => a.enabled).slice(0, bootN);
  bootList.forEach((acc, i) => setTimeout(() => openAccount(acc, { show: true }), 800 + i * 3000));


  /* 测试/离线跑一次行情采样：DESK_MARKET_SCAN=关键词 */
  if (process.env.DESK_MARKET_SCAN) {
    setTimeout(async () => {
      try {
        const q = process.env.DESK_MARKET_SCAN;
        const r = await scanMarket(q);
        fs.writeFileSync(path.join(ROOT, 'data', 'market-scan-result.json'), JSON.stringify(r, null, 2));
        console.log('[market]', r.ok ? `ok ${r.count} score ${r.stats.score}` : 'fail ' + r.error);
        if (r.ok && process.env.DESK_MARKET_REPORT) {
          const rep = await marketReport(q);
          console.log('[market-report]', rep.ok ? 'ok' : rep.error);
        }
        if (process.env.DESK_QUIT_AFTER_MARKET) setTimeout(() => app.quit(), 2500);
      } catch (e) { console.error('[market]', e.message); }
    }, 12000);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createPanel();
  });
});

app.on('window-all-closed', () => {
  if (psbId !== null && powerSaveBlocker.isStarted(psbId)) powerSaveBlocker.stop(psbId);
  app.quit();
});

app.on('before-quit', () => {
  if (psbId !== null && powerSaveBlocker.isStarted(psbId)) powerSaveBlocker.stop(psbId);
});

process.on('uncaughtException', (e) => console.error('[main crash]', e));
