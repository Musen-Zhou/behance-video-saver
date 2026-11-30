(() => {
  if (window !== window.top || !globalThis.BehanceIdentity || globalThis.behanceSaveOverlayActive) return;
  globalThis.behanceSaveOverlayActive = true;

  const {elementKey, elementUrls} = globalThis.BehanceIdentity;
  const isBehance = /(?:^|\.)behance\.net$/.test(location.hostname);
  const tracked = new Map();
  const vimeo = globalThis.BehanceVimeo;
  const mediaSelector = 'video,' + vimeo.playerSelector;
  const srcAttrs = [...vimeo.sourceAttrs, 'srcdoc', 'data-embed-code', 'data-vimeo-id', 'data-vimeo-url'];
  const clipSelector = 'a[href], [data-testid*="project-cover" i], [class*="ProjectCover-"], [class*="ProjectCover_"]';
  let scanPending = false, positionPending = false, host, shadow, timer, noticeFor;

  function frameFilm(el) {
    const adobe = globalThis.BehanceAdobe;
    const playerUrl = el.matches('iframe,embed') && adobe?.adobeFrameURL(el);
    if (playerUrl) return {kind:'adobe',adobeId:adobe.adobeFilmKey(playerUrl).slice(6),playerUrl};
    return vimeo.elementPlayer(el);
  }

  function inProject() {
    return isBehance ? /^\/(?:gallery|embed\/project)\/\d+(?:\/|$)/i.test(location.pathname) : !!vimeo.parsePlayer(location.href);
  }

  function playerData(el, principal) {
    if (el.closest(clipSelector)) return null;
    const key = elementKey(el);
    if (el.tagName !== 'VIDEO') {
      const film = frameFilm(el);
      return film ? {...film, elementKey:key} : null;
    }
    if (!isBehance && el === principal) {
      const film = vimeo.parsePlayer(location.href);
      if (film) return {...film, elementKey:key};
    }
    return {kind:'element', elementKey:key, elementUrls:elementUrls(el)};
  }

  function principalVideo(videos) {
    return isBehance ? null : globalThis.BehanceIdentity.principalVimeoVideo(videos);
  }

  const css = [
    ':host{all:initial!important;display:block!important;position:fixed!important;inset:0!important;z-index:2147483646!important;pointer-events:none!important;color-scheme:light!important;}',
    '*,*::before,*::after{box-sizing:border-box;}',
    '.pin{position:absolute;top:0;right:0;display:flex;flex-direction:column;align-items:flex-end;gap:5px;pointer-events:none;width:max-content;}',
    '[hidden]{display:none!important;}',
    'button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:0 11px 0 9px;border:1px solid rgba(255,255,255,.46);border-radius:8px;background:#20252b;color:white;box-shadow:0 1px 5px #0007;font:600 13px/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer;pointer-events:auto;touch-action:manipulation;user-select:none;}',
    'button:hover,button:focus-visible{background:#11171c;border-color:white;}button:focus-visible{outline:3px solid #8dd6ff;outline-offset:2px;}button:active{transform:translateY(1px);}',
    'svg{width:16px;height:16px;flex:none;}',
    '.note{padding:7px 9px;max-width:min(235px,var(--room,235px));border-radius:6px;background:#151a20;color:white;font:500 12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 2px 7px #0005;overflow-wrap:anywhere;}',
    '@media(hover:hover) and (pointer:fine){button{opacity:.75}.pin[data-active] button,button:hover,button:focus-visible{opacity:1}}',
    '@media(forced-colors:active){button,.note{border:1px solid ButtonText;background:Canvas;color:CanvasText;}}'
  ].join('\n');

  function container() {
    if (!host) {
      host = document.createElement('div');
      host.setAttribute('data-behance-video-saver', '');
      shadow = host.attachShadow({mode:'open'});
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    }
    const fullscreen = document.fullscreenElement;
    const parent = fullscreen && !fullscreen.matches(mediaSelector) ? fullscreen : document.documentElement;
    if (host.parentNode !== parent) parent.append(host);
    return shadow;
  }

  function hideNotice() {
    clearTimeout(timer);
    if (noticeFor) noticeFor.note.hidden = true;
    noticeFor = null;
  }

  function showNotice(entry, message, duration = 12000) {
    hideNotice();
    if (!entry.pin.isConnected) return;
    noticeFor = entry;
    entry.note.textContent = message;
    entry.note.hidden = false;
    timer = setTimeout(hideNotice, duration);
  }

  function documentOrder(a, b) {
    if (a === b) return 0;
    return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }

  async function picked(el, entry) {
    if (entry.working || !el.isConnected || !inProject()) return;
    // Re-read src/hash at click time. Virtualized gallery modules may reuse existing DOM nodes.
    const videos = Array.from(document.querySelectorAll('video'));
    const selection = playerData(el, principalVideo(videos));
    if (!selection) return;
    const films = [...tracked.keys()].filter(node => {
      const rect = node.getBoundingClientRect();
      return node.isConnected && rect.width >= 120 && rect.height >= 70;
    }).sort(documentOrder);
    const index = films.indexOf(el);
    Object.assign(selection, {pageUrl:location.href, filmIndex:index >= 0 ? index + 1 : 1, filmCount:films.length || 1});
    entry.working = true;
    try {
      const result = await chrome.runtime.sendMessage({to:'background',action:'pick-player',selection});
      if (!result?.ok) throw new Error(result?.error || '请刷新这个作品页，再试一次。');
      if (result.openToolbar) showNotice(entry, '已选中这段视频，请点工具栏的插件图标选择画质。');
      else hideNotice();
    } catch (error) {
      const text = error?.message || '';
      showNotice(entry, /context invalidated|receiving end|message port/i.test(text) ? '扩展已更新，请刷新作品页。' : (text || '未能打开保存菜单，请重试。'));
    } finally {
      entry.working = false;
    }
  }

  function createEntry(el) {
    const pin = document.createElement('div');
    pin.className = 'pin';
    pin.hidden = true;
    const button = document.createElement('button');
    button.type = 'button';
    button.title = button.ariaLabel = '保存这段视频';
    const ns = 'http://www.w3.org/2000/svg', icon = document.createElementNS(ns,'svg');
    icon.setAttribute('viewBox','0 0 24 24');
    icon.setAttribute('aria-hidden','true');
    const path = document.createElementNS(ns,'path');
    for (const [attr,value] of Object.entries({d:'M12 3v11m-4-4 4 4 4-4M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',fill:'none',stroke:'currentColor','stroke-width':'1.9','stroke-linecap':'round','stroke-linejoin':'round'})) path.setAttribute(attr,value);
    icon.append(path);
    button.append(icon, '保存视频');
    const note = document.createElement('div');
    note.className = 'note';
    note.hidden = true;
    note.setAttribute('role','status');
    pin.append(button, note);
    container().append(pin);
    const activity = new AbortController();
    const entry = {pin,button,note,working:false,activity,clip:[]};
    el.addEventListener('pointerenter', () => pin.toggleAttribute('data-active',true), {signal:activity.signal});
    el.addEventListener('pointerleave', () => pin.toggleAttribute('data-active',false), {signal:activity.signal});
    for (const type of ['pointerdown','pointerup','mousedown','mouseup','dblclick','keydown','keyup']) {
      button.addEventListener(type, event => event.stopPropagation());
    }
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      picked(el, entry);
    });
    return entry;
  }

  function clippingParents(el) {
    const result = [];
    for (let p = el.parentElement; p && p !== document.documentElement && p !== document.body; p = p.parentElement) {
      const style = getComputedStyle(p);
      const x = /^(auto|scroll|hidden|clip|overlay)$/.test(style.overflowX);
      const y = /^(auto|scroll|hidden|clip|overlay)$/.test(style.overflowY);
      if (x || y) result.push({p,x,y});
    }
    return result;
  }

  function position() {
    positionPending = false;
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    const fullscreen = document.fullscreenElement;
    const modal = document.querySelector('dialog:modal');
    for (const [el,entry] of tracked) {
      const r = el.getBoundingClientRect();
      if (entry.intersecting === false || (modal && !modal.contains(el)) || (fullscreen && !fullscreen.contains(el)) ||
          r.width < 120 || r.height < 70 || getComputedStyle(el).visibility !== 'visible') {
        entry.pin.hidden = true;
        continue;
      }
      let left = Math.max(0,r.left), right = Math.min(vw,r.right), top = Math.max(0,r.top), bottom = Math.min(vh,r.bottom);
      for (const {p,x,y} of entry.clip) {
        const box = p.getBoundingClientRect();
        if (x) { left = Math.max(left,box.left); right = Math.min(right,box.right); }
        if (y) { top = Math.max(top,box.top); bottom = Math.min(bottom,box.bottom); }
      }
      const width = right - left;
      entry.pin.hidden = width < 108 || bottom - top < 60;
      if (entry.pin.hidden) continue;
      const rightInset = Math.max(8, Math.ceil(vw - right) + 8);
      const y = Math.max(8, Math.ceil(top) + 8);
      entry.pin.style.transform = 'translate(' + (-rightInset) + 'px,' + y + 'px)';
      entry.pin.style.setProperty('--room', Math.floor(width - 16) + 'px');
    }
  }

  function schedulePosition() {
    if (!positionPending) {
      positionPending = true;
      requestAnimationFrame(position);
    }
  }
  const resize = new ResizeObserver(schedulePosition);
  const intersect = new IntersectionObserver(entries => {
    for (const observation of entries) {
      const record = tracked.get(observation.target);
      if (record) record.intersecting = observation.isIntersecting;
    }
    schedulePosition();
  });

  function scan() {
    scanPending = false;
    const media = inProject() ? [...document.querySelectorAll(mediaSelector)] : [];
    const main = principalVideo(media.filter(el => el.tagName === 'VIDEO'));
    const retained = new Set();
    for (const el of media) {
      const selection = playerData(el, main);
      if (!selection) continue;
      retained.add(el);
      let entry = tracked.get(el);
      if (!entry) {
        entry = createEntry(el);
        tracked.set(el, entry);
        resize.observe(el);
        intersect.observe(el);
      }
      entry.clip = clippingParents(el);
      const filmId = selection.adobeId || selection.vimeoId || selection.elementKey;
      entry.button.dataset.player = selection.kind + ':' + filmId;
    }
    for (const [el,entry] of tracked) {
      if (retained.has(el)) continue;
      if (noticeFor === entry) hideNotice();
      entry.activity.abort();
      resize.unobserve(el);
      intersect.unobserve(el);
      entry.pin.remove();
      tracked.delete(el);
    }
    if (tracked.size) container(); else host?.remove();
    schedulePosition();
  }
  function scheduleScan() {
    if (scanPending) return;
    scanPending = true;
    requestAnimationFrame(scan);
  }
  const touchesMedia = node => node.nodeType === Node.ELEMENT_NODE && (node.matches(mediaSelector + ',source') || node.querySelector(mediaSelector));
  const observer = new MutationObserver(records => {
    if (records.some(r => r.type === 'attributes' ? (tracked.has(r.target) || r.target.matches(mediaSelector + ',source')) :
      [...r.addedNodes,...r.removedNodes].some(touchesMedia))) scheduleScan();
    else if (tracked.size) schedulePosition();
  });
  observer.observe(document.documentElement, {childList:true,subtree:true,attributes:true,attributeFilter:srcAttrs});
  window.navigation?.addEventListener('currententrychange', scheduleScan);
  window.addEventListener('popstate', scheduleScan);
  window.addEventListener('pageshow', scheduleScan);
  window.addEventListener('scroll', schedulePosition, {capture:true,passive:true});
  window.addEventListener('resize', schedulePosition, {passive:true});
  document.addEventListener('fullscreenchange', scheduleScan);
  document.addEventListener('loadedmetadata', scheduleScan, true);
  scheduleScan();
})();
