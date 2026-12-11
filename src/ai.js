'use strict';

/**
 * AI 回复路由（含价目表与报价守卫）
 *  - 有 API Key：模型产出结构化 JSON（意图 / 回复 / 置信度 / 风险 / 报价）
 *  - 没有或失败：关键词话术 + 价目表兜底，永远有能用的草稿
 *  - 报价规则：底价 = 7 折；报价在「底价 + 20 ~ 底价 + 30」；绝不低于底价
 */

const store = require('./store');
const memory = require('./memory');

const INTENTS = ['greeting', 'stock', 'how_to_buy', 'ship_time', 'spec', 'bargain', 'aftersale', 'complaint', 'chitchat', 'unknown'];

const HIGH_RISK = [
  /退款/, /退货/, /赔偿/, /投诉/, /12315/, /举报/, /差评/,
  /微信|vx|VX|加个微信|私下|转账|支付宝转/, /保证|绝对|百分百|一定|包退|包换/
];
const PRICE_INTENT = /多少钱|什么价|价格|多少出|最低|便宜|少点|能少|怎么卖|票价|能出|出吗|卖不|卖吗|录信息|还有.*(吗|么)/;

function fmt(n) {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
}

function pickRisk(text, hits) {
  if (HIGH_RISK.some(re => re.test(text))) return 'high';
  if (hits.some(h => h.forbidAuto)) return 'medium';
  if (/最低|底价|便宜|少点|优惠|刀/.test(text)) return 'medium';
  return 'low';
}

function render(tpl) {
  return String(tpl);
}

function bestRow(text, rows) {
  const nums = (String(text).match(/\d{2,4}/g) || []).map(Number);
  return rows.find(r => nums.some(n => Math.abs(n - r.face) < 3)) || rows[0];
}

function ruleReply(hits, text, rowsIn) {
  const rows = rowsIn || store.matchPricing(text);
  if (rows.length && PRICE_INTENT.test(text)) {
    const row = bestRow(text, rows);
    const quote = row.targetMax;
    return {
      reply: `${row.face} 的 ${fmt(quote)} 可以出，今天能出票，您要几张？`,
      intent: 'bargain',
      confidence: 0.65,
      risk: 'medium',
      cite: [],
      source: 'rule',
      quote: { face: row.face, price: quote, floor: row.floor, date: row.date }
    };
  }

  const hit = hits[0];
  if (hit) {
    return {
      reply: render(hit.content),
      intent: guessIntent(hit.keywords),
      confidence: 0.7,
      risk: pickRisk(text, hits),
      cite: [hit.id],
      source: 'rule'
    };
  }
  return {
    reply: '在的，稍等我确认一下，马上回复您。',
    intent: 'unknown',
    confidence: 0.3,
    risk: pickRisk(text, hits),
    cite: [],
    source: 'rule'
  };
}

function guessIntent(keywords = []) {
  const kw = keywords.join('|');
  if (/在吗|在不在|有人吗/.test(kw)) return 'greeting';
  if (/货|库存/.test(kw)) return 'stock';
  if (/怎么拍|怎么买|下单/.test(kw)) return 'how_to_buy';
  if (/发货|几天|多久/.test(kw)) return 'ship_time';
  if (/成色|实物|细节/.test(kw)) return 'spec';
  if (/便宜|少点|优惠|刀|最低|底价/.test(kw)) return 'bargain';
  if (/售后|退货|退款|坏了/.test(kw)) return 'aftersale';
  return 'unknown';
}

async function callLLM(cfg, { text, hits, history, ctx, pricing }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  const style = memory.getStyle();
  const nego = (ctx && ctx.nego) || null;
  const cat = (pricing && pricing.find(p => p.session || p.event)) || (pricing && pricing[0]) || null;
  const sys = [
    '你是闲鱼卖家的客服助手，负责演唱会/音乐节门票接待。只输出 JSON，不要解释。',
    '字段：intent（' + INTENTS.join('/') + '）、reply（中文口语，50 字以内）、',
    'confidence（0~1）、risk（low/medium/high）、cite（命中的话术 id 数组，可为空）、',
    'quote（对象或 null：{face: 票档面值, price: 报给买家的单价}）。',
    '',
    '【报价规则，必须严格遵守】',
    '1) pricing 里 floor 是该票档能放的最低价（已含平台手续费），targetMin / targetMax 是报价区间下沿/上沿。',
    '2) 买家问价或议价：reply 里报 targetMax 附近的价；最多让到 floor；任何情况下不得报低于 floor 的价。',
    '3) 不要说"7 折/8 折/9 折"这种折扣口径，直接说金额。',
    cat && cat.session
      ? `4) 本链接对应的演出是「${cat.event}」，场次 ${cat.session}，场馆 ${cat.venue || ''}；买家没说票档时先问"要哪个价位"，绝对不要反问别的日期。`
      : '4) 资料里没有明确场次时，先问清"要哪个价位/哪一场"，不要瞎报价。',
    '5) 买家出价低于 floor 时，礼貌拒绝并给回 floor，不要承诺。',
    '6) 不承诺具体座位号、不引导站外交易、不承诺退款赔偿。',
    '7) 可以复用 matched_scripts 里的口径；语气自然，不要每条都一样。',
    '8) 若 pricing 为空（该链接没有价目资料），不要报任何具体价格，只回"我确认一下价格马上回您"。',
    cat && cat.stock !== null && cat.stock !== undefined ? `9) 该票档库存：${cat.stock} 张；为 0 时明确说没票了。` : '',
    '',
    '【议价记忆，必须遵守】',
    nego && nego.quoted
      ? `这个会话上一轮已经报过 ${Math.round(nego.quoted)}（票档 ${Math.round(nego.face)}），已经让价 ${nego.concessions || 0} 次。`
        + `最多只再让 ${Math.max(0, memory.MAX_CONCESSIONS - (nego.concessions || 0))} 次，每次不超过 ${memory.CONCESSION_STEP} 元；`
        + `本次最低只能报到 ${Math.round(Math.max(0, nego.quoted - memory.CONCESSION_STEP))}（且绝不低于 floor）。`
        + '如果买家还压价，就说明已经是实价，劝他先拍下锁票，不要无限让。'
      : '这是这个会话第一次报价：按 targetMax 报，不要一上来就给底价。',
    '',
    style && style.profile
      ? '【卖家本人的说话风格，尽量照着说】\n' + String(style.profile).slice(0, 600)
      : '',
  ].join('\n');

  const user = JSON.stringify({
    buyer_message: text,
    matched_scripts: hits.map(h => ({ id: h.id, scope: h.scope, content: h.content })),
    pricing: pricing.map(p => ({
      date: p.date, face: p.face, floor: p.floor, targetMin: p.targetMin, targetMax: p.targetMax, note: p.note
    })),
    context: ctx || {},
    recent: (history || []).slice(-6)
  });

  const res = await fetch(`${cfg.baseURL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.3,
      max_tokens: 350,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }]
    }),
    signal: ctrl.signal
  }).finally(() => clearTimeout(timer));

  if (!res.ok) throw new Error(`LLM ${res.status}`);
  const data = await res.json();
  const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  const out = JSON.parse(raw);

  const quote = out.quote && out.quote.face != null && out.quote.price != null
    ? { face: Number(out.quote.face), price: Number(out.quote.price) }
    : null;

  return {
    reply: String(out.reply || '').slice(0, 220),
    intent: INTENTS.includes(out.intent) ? out.intent : 'unknown',
    confidence: Math.max(0, Math.min(1, Number(out.confidence) || 0)),
    risk: ['low', 'medium', 'high'].includes(out.risk) ? out.risk : pickRisk(text, hits),
    cite: Array.isArray(out.cite) ? out.cite.slice(0, 3) : [],
    quote,
    source: 'llm'
  };
}

/** 报价是否破线（quote 或草稿文本任一命中） */
function checkPrice(reply, quote, rows, buyerText) {
  const echo = (String(buyerText || '').match(/\d{2,4}(\.\d+)?/g) || []).map(Number);
  const guard = store.priceGuard(reply, rows, echo);
  if (guard) return guard;
  if (quote) {
    const all = store.listPricing();
    const row = all.find(r => Math.abs(r.face - quote.face) < 3) || null;
    if (row && quote.price < row.floor - 1) {
      return { level: 'high', reason: `报价 ${fmt(quote.price)} 低于 ${row.face} 票档底价 ${fmt(row.floor)}`, face: row.face, floor: row.floor };
    }
  }
  return null;
}

async function suggest({ text, accountId, group, history, ctx }) {
  const cfg = store.getAIConfig();
  const hits = store.matchScripts({ accountId, group, text, limit: 3 });

  // 链接优先：会话头部抓到的 itemId 是权威口径，只在这个链接的票档里挑
  const itemId = (ctx && ctx.itemId) || '';
  let rows = itemId ? store.matchPricingByItem(text, itemId) : [];
  const catalogMiss = !!itemId && rows.length === 0;
  if (!rows.length) rows = store.matchPricing(text);

  // 价格口径时效闸门：资料过期（或人工锁定）就不许自动报价，必须先人工确认最新价
  const stale = rows.length ? rows.every((r) => store.isQuoteStale(r)) : false;
  if (stale) rows = [];   // 过期/锁人工：连价格数据都不下发给规则和模型，杜绝报旧价

  const fallback = ruleReply(hits, text, rows);
  const ctxFull = Object.assign({}, ctx || {}, {
    itemId,
    catalogMiss,
    stale,
    nego: (ctx && ctx.key) ? memory.getNego(ctx.key) : (ctx && ctx.nego) || null
  });

  if (catalogMiss) {
    // 有链接但对不上资料库：绝不猜价，交给人确认
    fallback.reply = '在的，这个宝贝我确认一下档期和库存，马上回您～';
    fallback.risk = 'medium';
    fallback.catalogMiss = true;
    fallback.intent = 'stock';
  }

  if (stale) {
    fallback.catalogStale = true;
    fallback.risk = fallback.risk === 'low' ? 'medium' : fallback.risk;
    if (PRICE_INTENT.test(String(text || '')) || /多少|几钱|价|便宜|少点|能出|打折|deal/i.test(String(text || '')) || !fallback.reply) {
      fallback.reply = '在的，这单我确认一下今天的最新价格，马上回您～';
      fallback.intent = 'price';
      fallback.quote = null;
    }
  }

  let result = fallback;

  // 价格口径过期时完全不调模型，避免模型自己编价
  if (!stale && cfg.enabled && cfg.apiKey) {
    try {
      const out = await callLLM(cfg, { text, hits, history, ctx: ctxFull, pricing: rows.length ? rows : store.listPricing() });
      if (out.reply) {
        result = out;
        if (fallback.catalogStale) result.catalogStale = true;
        if (fallback.catalogMiss) result.catalogMiss = true;
        // 模型说 low 但文本命中红线，以规则为准
        const baseRisk = pickRisk(text, hits);
        if (baseRisk === 'high') result.risk = 'high';
      }
    } catch (e) {
      result = Object.assign({}, fallback, { error: e.message });
    }
  }

  const guard = checkPrice(result.reply, result.quote, rows, text);
  if (guard) {
    result.risk = 'high';
    result.guard = guard;
  } else if (rows.length && result.quote) {
    // 合规报价：把底价一起回传，面板上能直观看到还能让多少
    result.floor = result.quote.floor != null ? result.quote.floor
      : (rows.find(r => Math.abs(r.face - result.quote.face) < 3) || {}).floor;
  }

  // 议价记忆二次守卫：让价次数用完 / 一次让太多，都不允许自动发
  const nego = ctxFull.nego;
  if (nego && nego.quoted && result.quote && !result.guard) {
    const floor = result.floor != null ? result.floor : 0;
    const lowest = Math.max(Number(floor), Number(nego.quoted) - memory.CONCESSION_STEP);
    if (Number(result.quote.price) < lowest - 0.5) {
      result.guard = { level: 'medium', reason: `本轮最低只能到 ${Math.round(lowest)}（已报 ${Math.round(nego.quoted)}，让过 ${nego.concessions || 0} 次）`, floor: lowest };
      result.risk = result.risk === 'high' ? 'high' : 'medium';
    } else if ((nego.concessions || 0) >= memory.MAX_CONCESSIONS) {
      result.guard = { level: 'medium', reason: '让价次数已用完，只能按实价坚持或转人工', floor: lowest };
      result.risk = result.risk === 'high' ? 'high' : 'medium';
    }
  }

  result.nego = nego ? { quoted: nego.quoted, concessions: nego.concessions || 0 } : null;
  return result;
}

/** 决策：auto / confirm / human */
function decide(result, cfg, recentAutoCount) {
  if (!result) return { action: 'human', reason: 'no_result' };
  if (result.catalogMiss) return { action: 'confirm', reason: 'catalog_miss' };
  if (result.catalogStale) return { action: 'confirm', reason: 'quote_stale' };
  if (result.guard || result.risk === 'high') return { action: 'human', reason: result.guard ? 'below_floor' : 'risk_high' };
  if (result.confidence < (cfg.minConfidence || 0.55)) return { action: 'confirm', reason: 'low_confidence' };
  if (!(cfg.autoSendIntents || []).includes(result.intent)) {
    // 议价默认允许自动，但必须真的有价目、有报价、且没有被守卫拦住
    const bargaining = result.intent === 'bargain' && cfg.autoBargain !== false && result.quote && !result.guard;
    if (!bargaining) return { action: 'confirm', reason: 'intent_not_auto' };
  }
  if (!cfg.autoSend) return { action: 'confirm', reason: 'auto_disabled' };
  if (recentAutoCount >= 2) return { action: 'confirm', reason: 'cooldown' };
  return { action: 'auto' };
}

module.exports = { suggest, decide, INTENTS };
