// Shared by the top-page button, isolated frame scanner and extension popup.
(() => {
  if (globalThis.BehanceAdobe) return;
  const playerHost = 'www-ccv.adobe.io';
  const mediaHosts = new Set([playerHost, 'cdn-prod-ccv.adobe.com', 'adobeprod-a.akamaihd.net']);
  const playerPath = /^\/v1\/player\/ccv\/([A-Za-z0-9_-]{1,160})(?:\/embed)?\/?$/;
  const srcAttrs = ['src', 'data-src', 'data-lazy-src', 'data-original', 'data-url'];

  function httpsURL(value, base) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value, base);
      return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
    } catch { return null; }
  }

  function adobePlayerURL(value, base) {
    const url = httpsURL(value, base);
    return url?.hostname === playerHost && playerPath.test(url.pathname) ? url.href : null;
  }

  function adobeFilmKey(value, base) {
    const url = adobePlayerURL(value, base);
    return url ? 'adobe:' + new URL(url).pathname.match(playerPath)[1] : null;
  }

  function markupPlayerURL(markup, base) {
    if (typeof markup !== 'string' || markup.length > 256_000 || !markup.includes(playerHost)) return null;
    // A template parses HTML entities but never loads its iframe or image elements.
    const holder = document.createElement('template');
    holder.innerHTML = markup;
    const frames = [...holder.content.querySelectorAll('iframe')];
    if (frames.length !== 1) return null;
    for (const attr of srcAttrs) {
      const url = adobePlayerURL(frames[0].getAttribute(attr),base);
      if (url) return url;
    }
    return null;
  }

  function adobeFrameURL(el) {
    // A srcdoc document takes precedence over iframe.src, even when empty.
    if (el.hasAttribute('srcdoc')) return markupPlayerURL(el.getAttribute('srcdoc'), el.baseURI);
    for (const attr of srcAttrs) {
      const value = el.getAttribute(attr);
      const url = adobePlayerURL(value, el.baseURI);
      if (url) return url;
      // An active third-party player takes precedence over stale lazy attributes.
      if (attr === 'src' && httpsURL(value, el.baseURI)) return null;
    }
    return markupPlayerURL(el.getAttribute('data-embed-code'),el.baseURI);
  }

  // Read only actual sources advertised by the CCV player. The original upload's
  // inputHeight can differ from the resolution of its progressive fallback.
  function mediaRow(value, playerURL, mediaBase, mime, declaredHeight) {
    const url = httpsURL(value, mediaBase), filmKey = adobeFilmKey(playerURL);
    if (!filmKey || !url || !mediaHosts.has(url.hostname)) return null;
    const owner = url.pathname.match(/\/([A-Za-z0-9_-]+)\/rend\//)?.[1];
    if (owner && filmKey !== 'adobe:' + owner) return null;
    if (/\.(?:m4s|aac|m4a|ts|vtt|jpe?g|png)(?:$|\/)/i.test(url.pathname) || /\/(?:init|seg(?:ment)?|frag(?:ment)?|chunk)(?:[-_.\d]|$)/i.test(url.pathname)) return null;
    if ([...url.searchParams.keys()].some(k => /^(range|bytestart|byteend|byte_range|byterange)$/i.test(k))) return null;
    const type = String(mime || '').split(';',1)[0].trim().toLowerCase();
    if (type.startsWith('audio/') && !type.includes('mpegurl')) return null;
    const hls = /\.m3u8$/i.test(url.pathname) || type.includes('mpegurl');
    if (!hls && !/\.mp4$/i.test(url.pathname) && type !== 'video/mp4') return null;
    const row = {kind:hls ? 'hls' : 'video', url:url.href, filmKey, origin:'config', type:hls ? 'application/vnd.apple.mpegurl' : 'video/mp4', master:hls};
    if (!hls) {
      const height = Number(declaredHeight) || Number(url.pathname.match(/_(\d{2,5})p?\.mp4$/i)?.[1]);
      if (Number.isSafeInteger(height) && height > 0 && height < 32768) row.height = height;
    }
    return row;
  }

  function readAdobeConfig(object, playerURL, mediaBase = playerURL) {
    const filmKey = adobeFilmKey(playerURL);
    if (!object || typeof object !== 'object' || !filmKey) return [];
    const data = object.ccv$serverData || object.serverData || object;
    if ((data.ccvid != null && 'adobe:' + data.ccvid !== filmKey) || data.drm || data.encrypted || (data.status && data.status !== 'ok')) return [];
    return [mediaRow(data.m3u8URL,playerURL,mediaBase,'application/vnd.apple.mpegurl'),
      mediaRow(data.mp4URL,playerURL,mediaBase,'video/mp4')].filter(Boolean);
  }

  function adobeNetworkSource(value, playerURL, mime) {
    const url = httpsURL(value);
    if (!url) return null;
    const owner = url.pathname.match(/\/([A-Za-z0-9_-]+)\/rend\/([^/]+)$/);
    if (!owner || 'adobe:' + owner[1] !== adobeFilmKey(playerURL)) return null;
    if (owner[2] !== 'master.m3u8' && !/^.+_\d{2,5}p?\.mp4$/i.test(owner[2])) return null;
    const row = mediaRow(value,playerURL,playerURL,mime);
    return row && {...row,origin:'network'};
  }

  // Find a JSON object without evaluating the surrounding page's JavaScript.
  function inlineObject(text, start) {
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return text.slice(start,i + 1);
    }
    return '';
  }

  function parseAdobeDocument(doc, playerURL) {
    const filmKey = adobeFilmKey(playerURL), rows = new Map();
    if (!filmKey) return {candidates:[]};
    const taggedBase = httpsURL(doc.querySelector?.('base[href]')?.getAttribute('href'), playerURL);
    const base = taggedBase && mediaHosts.has(taggedBase.hostname) ? taggedBase.href : playerURL;
    function add(row) {
      if (row) rows.set(row.url,{...rows.get(row.url),...row});
    }
    function readObject(text) {
      try { readAdobeConfig(JSON.parse(text),playerURL,base).forEach(add); } catch { /* Not JSON. */ }
    }
    for (const script of doc.scripts || []) {
      const text = script.textContent;
      if (!text || text.length > 4_000_000 || !/(?:mp4URL|m3u8URL)/.test(text)) continue;
      if (script.type?.toLowerCase().includes('json')) readObject(text);
      else {
        for (const match of text.matchAll(/\bccv\$serverData\s*=\s*(?=\{)/g)) readObject(inlineObject(text,match.index + match[0].length));
      }
    }
    const videos = [...(doc.querySelectorAll?.('video') || [])];
    for (const video of videos) {
      const id = video.getAttribute('data-ccvid');
      if (id ? filmKey !== 'adobe:' + id : videos.length !== 1) continue;
      for (const node of [video, ...video.querySelectorAll('source')]) {
        for (const value of [node.currentSrc,node.getAttribute('src'),node.getAttribute('data-src')]) {
          const liveHeight = value && httpsURL(value,base)?.href === video.currentSrc ? video.videoHeight : undefined;
          add(mediaRow(value,playerURL,base,node.getAttribute('type'),liveHeight || node.getAttribute('data-height')));
        }
      }
    }
    return {candidates:[...rows.values()]};
  }

  function projectAdobePlayers(doc, pageURL) {
    const page = httpsURL(pageURL);
    const pageId = page && /(?:^|\.)behance\.net$/.test(page.hostname) && page.pathname.match(/^\/(?:gallery|embed\/project)\/(\d+)(?:\/|$)/)?.[1];
    if (!pageId) return [];
    const text = doc.getElementById?.('beconfig-store_state')?.textContent;
    if (!text || text.length > 16_000_000 || !text.includes(playerHost)) return [];
    let project;
    try {
      const state = JSON.parse(text);
      project = (state.state || state).project?.project;
    } catch { return []; }
    if (!project || (project.id != null && String(project.id) !== pageId)) return [];
    const modules = project.modules?.length ? project.modules : project.allModules;
    if (!Array.isArray(modules)) return [];
    const candidates = [];
    for (const module of modules) {
      if (!['VideoModule','EmbedModule'].includes(module?.__typename)) continue;
      for (const field of [module.fluidEmbed,module.originalEmbed,module.embed]) {
        const url = markupPlayerURL(field,pageURL);
        if (!url) continue;
        const row = {kind:'adobe', origin:'module', url, filmKey:adobeFilmKey(url)};
        if (typeof module.captionPlaintext === 'string') row.title = module.captionPlaintext.trim();
        candidates.push(row);
        break;
      }
    }
    return candidates;
  }

  globalThis.BehanceAdobe = Object.freeze({adobePlayerURL,adobeFilmKey,adobeFrameURL,parseAdobeDocument,readAdobeConfig,adobeNetworkSource,projectAdobePlayers,inlineObject});
})();
