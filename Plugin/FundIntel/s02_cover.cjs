'use strict';

// Serialized as a closed function into Loom's ISOLATED world. No page data is code.
function revealCover(p) {
  const origin = 'https://www.xiaohongshu.com';
  const catalog = {
    S01: { aid: '667453410000000007004e7c', name: '麦当劳财神酱', series: /尾盘抢了哪些筹码|尾盘抢筹/ },
    S02: { aid: '6856f457000000001d02dc12', name: '锈了的皇冠', series: /尾盘暗盘流入榜/ },
    S03: { aid: '67f21fa6000000000d0084b1', name: '柚子龙虎榜pro', series: /游资龙虎榜/ }
  };
  const out = (state, extra = {}) => ({
    schema: 'F02-HANDOFF-1', ok: state === 'READY', state, ...extra
  });
  const cfg = p && typeof p.source === 'string' && Object.prototype.hasOwnProperty.call(catalog, p.source)
    ? catalog[p.source] : null;
  const allowUndated = p?.allowUndatedReview === true;
  const now = new Date(Date.now() + 28800000).toISOString();
  if (!cfg || (allowUndated && p.source !== 'S01') ||
      typeof p.noteId !== 'string' || !/^[0-9a-f]{24}$/.test(p.noteId) ||
      typeof p.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.day) || p.day === '2026-12-15' ||
      p.day < '2026-12-01' || p.day > now.slice(0, 10) ||
      (p.day === now.slice(0, 10) && now.slice(11, 23) <= '15:05:00.000') ||
      new Date(parseInt(p.noteId.slice(0, 8), 16) * 1000 + 28800000)
        .toISOString().slice(0, 10) !== p.day) return out('DATE_HINT_CONFLICT_REVIEW');

  const profile = '/user/profile/' + cfg.aid;
  const epoch = performance.timeOrigin;
  const paths = [profile + '/' + p.noteId, '/explore/' + p.noteId];
  const all = (e, selector) => [...e.querySelectorAll(selector)];
  const norm = s => String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const has = key => Object.prototype.hasOwnProperty.call(globalThis, Symbol.for(key));
  const styled = e => {
    const s = getComputedStyle(e);
    return s.display !== 'none' && s.visibility !== 'hidden' &&
      s.visibility !== 'collapse' && Number(s.opacity) > 0;
  };
  const visible = e => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 &&
      r.left < innerWidth && r.top < innerHeight && styled(e);
  };
  const guard = () => {
    if (location.origin !== origin || location.pathname.replace(/\/$/, '') !== profile ||
        !document.title.includes(cfg.name) || !Number.isFinite(epoch) ||
        epoch <= 0 || performance.timeOrigin !== epoch) return 'IDENTITY_MISMATCH';
    if (document.visibilityState !== 'visible') return 'FOREGROUND_REQUIRED';
    if (document.activeElement?.matches('input,textarea,[contenteditable=true]')) return 'USER_EDITING';
    if (/安全验证|请完成验证|访问过于频繁|请先登录/.test(document.body?.innerText || '') ||
        all(document, '.login-container,.login-modal,[class*=captcha],.verify-container').some(visible))
      return 'ASSISTANCE_REQUIRED';
    if (['vcp.f02.step.request.v1','vcp.f02.read.request.v2',
         'vcp.f02.step.busy.v1','vcp.f02.step.owner.v1'].some(has)) return 'REQUEST_BUSY';
    if (all(document, '#detail-title,.note-detail-mask,[role=dialog]').some(visible))
      return 'NOTE_DETAIL_OPEN';
    return null;
  };
  let bad = guard();
  if (bad) return out(bad);
  const initial = performance.getEntriesByType('navigation')[0];
  if (!initial) return out('PROFILE_START_REQUIRED');
  const nav = new URL(initial.name);
  if (nav.origin !== origin || nav.pathname.replace(/\/$/, '') !== profile)
    return out('PROFILE_START_REQUIRED');
  const feeds = all(document, '#userPostedFeeds');
  if (feeds.length !== 1) return out('PUBLIC_FEED_NOT_PRESENT');
  const feed = feeds[0], datedMatches = [], undatedMatches = [];
  for (const card of all(feed, '.note-item').slice(0, 30)) {
    const text = norm(card.querySelector('.title')?.innerText);
    if (!cfg.series.test(text)) continue;
    const dates = [...text.matchAll(/(?:^|[^0-9])(?:(\d{4})\s*[-.年\/]\s*)?(\d{1,2})\s*[-.月\/]\s*(\d{1,2})(?!\d)/g)]
      .filter(m => m[1] || !/\d\s*\.\s*\d/.test(m[0]) ||
        !/^\s*(?:[%％]|[亿万](?:元|股|手)|[亿万元](?=$|[\s\p{P}\p{S}]))/u.test(text.slice(m.index + m[0].length)));
    if (dates.length > 0) {
      if (!dates.some(d => (!d[1] || d[1] === p.day.slice(0, 4)) &&
          d[2].padStart(2, '0') + '-' + d[3].padStart(2, '0') === p.day.slice(5))) continue;
      if (dates.length !== 1) return out('DUPLICATE_DATE_REVIEW');
      if (/买瓜子|广告|推广|赞助|合作/.test(text)) return out('PROMOTION_REVIEW_REQUIRED');
      datedMatches.push({ card, text });
    } else if (allowUndated && p.source === 'S01') {
      const cardLinks = all(card, 'a[href]').filter(a =>
        a.origin === origin && /^\/(?:explore|user\/profile\/[0-9a-f]{24})\/[0-9a-f]{24}\/?$/i.test(a.pathname));
      const ids = [...new Set(cardLinks.map(a => a.pathname.replace(/\/$/, '').split('/').pop()))];
      if (ids.length !== 1 || ids[0] === cfg.aid) continue;
      const hint = new Date(parseInt(ids[0].slice(0, 8), 16) * 1000 + 28800000).toISOString().slice(0, 10);
      if (hint !== p.day) continue;
      if (/买瓜子|广告|推广|赞助|合作/.test(text)) return out('PROMOTION_REVIEW_REQUIRED');
      undatedMatches.push({ card, text });
    }
  }
  const matches = allowUndated && p.source === 'S01'
    ? (datedMatches.length === 0 ? undatedMatches : [])
    : datedMatches;
  if (matches.length !== 1) return out('DUPLICATE_DATE_REVIEW');
  const { card, text } = matches[0];
  const links = all(card, 'a[href]').filter(a =>
    /^\/(?:explore|user\/profile\/[0-9a-f]{24})\/[0-9a-f]{24}\/?$/i.test(a.pathname));
  const belongs = a => a.origin === origin && paths.includes(a.pathname.replace(/\/$/, ''));
  if (!links.length || !links.every(belongs)) return out('IDENTITY_MISMATCH');
  const covers = links.filter(a => a.classList.contains('cover') || !!a.querySelector('img'));
  if (covers.length !== 1) return out('COVER_NOT_VISIBLE');
  const cover = covers[0];
  const intact = () => card.isConnected && cover.isConnected && feed.isConnected &&
    feed.contains(card) && card.contains(cover) && belongs(cover) &&
    (!cover.target || cover.target === '_self') &&
    norm(card.querySelector('.title')?.innerText) === text;
  if (!intact()) return out('IDENTITY_MISMATCH');
  const before = cover.getBoundingClientRect();
  if (before.width <= 0 || before.height <= 0 || before.right <= 0 ||
      before.left >= innerWidth || !styled(cover) || !styled(card) || !styled(feed) ||
      !(before.top >= innerHeight || before.bottom <= 0)) return out('COVER_NOT_VISIBLE');
  bad = guard();
  if (bad || !intact()) return out(bad || 'IDENTITY_MISMATCH');
  cover.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
  bad = guard();
  if (bad || !intact()) return out(bad || 'IDENTITY_MISMATCH');
  if (!visible(cover) || !styled(card) || !styled(feed)) return out('COVER_NOT_VISIBLE');
  const r = cover.getBoundingClientRect();
  const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
  const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
  const hit = document.elementFromPoint(x, y);
  if (!hit || !cover.contains(hit) || hit.closest('input,textarea,[contenteditable=true],button,[role=button]'))
    return out('COVER_OCCLUDED');
  return out('READY', { epoch, noteId: p.noteId, source: p.source, day: p.day,
    scrolls: 1, clicked: false, coverVisible: true, centerHitVerified: true });
}

module.exports = { revealCover, revealS02Cover: revealCover };