/* Executed in the page's isolated world. The worker imports the same parsers via media.js. */
(() => {
  function httpURL(value, base) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const url = new URL(value, base);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
      return url;
    } catch {
      return null;
    }
  }

  const {vimeoPage, elementPlayer, projectPlayers, playerSelector, sourceAttrs} = globalThis.BehanceVimeo;

  function configURL(value, base) {
    const url = httpURL(value, base);
    if (!url || url.hostname !== 'player.vimeo.com' || !/^\/video\/\d+\/config\/?$/.test(url.pathname)) return null;
    url.hash = '';
    return url.href;
  }

  function vimeoFilmKey(value) {
    const page = vimeoPage(value);
    const config = !page && configURL(value);
    if (!page && !config) return null;
    const id = new URL(page || config).pathname.match(/^\/(?:video\/)?(\d+)(?:\/|$)/)[1];
    return 'vimeo:' + id;
  }

  function isFragment(url) {
    const path = url.pathname.toLowerCase();
    if (/\.(?:m4s|cmf[a-z]|ts|m4a|aac|mp3|vtt|srt|jpeg|jpg|png|gif|webp|avif)$/.test(path)) return true;
    if (/(?:^|\/)(?:dash|hls|separate|sep|segments?|fragments?|chunks?|audio|audio[_-]only|video[_-]only)(?:\/|$)/.test(path)) return true;
    if (/(?:^|[\/._-])(?:init(?:ialization)?|seg(?:ment)?|frag(?:ment)?|chunk|part)(?:[_-]?\d+|[\/._-]|$)/.test(path)) return true;
    if (/(?:^|\/)\d+-\d+\.mp4$/.test(path)) return true;
    for (const key of url.searchParams.keys()) {
      if (/^(?:range|bytestart|byteend|byte_range|byterange|byteoffset|start_byte|end_byte|sq|segment|segmentindex|chunk)$/i.test(key)) return true;
    }
    return false;
  }

  function kindFromURL(value, mime = '') {
    const url = httpURL(value);
    if (!url) return null;
    const path = url.pathname.toLowerCase();
    const type = String(mime).split(';', 1)[0].trim().toLowerCase();
    if (/\.(?:m3u8|m3u)$/.test(path) || /^(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl)$/.test(type)) {
      if (/(?:^|[\/_.-])(?:audio[_-]only|video[_-]only)(?:$|[\/_.-])/.test(path)) return null;
      const splitTrack = /(?:^|\/)sep\/(?:audio|video)\//.test(path) ||
        (/^vod-adaptive[-.]/.test(url.hostname) && /\/(?:audio|video)\//.test(path));
      if (splitTrack) return null;
      return 'hls';
    }
    if (type.startsWith('audio/')) return null;
    if (path.endsWith('.mpd') || type === 'application/dash+xml') return 'dash';
    if (/(?:^|\.)vimeocdn\.com$/.test(url.hostname) && /\/(?:master|playlist)\.json$/.test(path)) return 'dash';
    if (isFragment(url) || /(?:^|\.)vod-adaptive[-.]/.test(url.hostname)) return null;
    if (/\.(?:mp4|m4v|webm|mov|ogv)$/.test(path) || /^video\/(?:mp4|x-m4v|webm|quicktime|ogg)$/.test(type)) return 'video';
    return null;
  }

  function readConfig(obj, playerURL) {
    if (!obj || typeof obj !== 'object') return [];
    const out = new Map();
    const title = typeof obj.video?.title === 'string' ? obj.video.title : undefined;
    const clipID = obj.video?.id;
    const filmKey = /^\d+$/.test(String(clipID)) ? 'vimeo:' + clipID : vimeoFilmKey(playerURL);
    function add(kind, value, info = {}) {
      const url = httpURL(value);
      if (!url || (kind === 'video' && isFragment(url))) return;
      if (kind === 'video' && (String(info.mime || info.type).startsWith('audio/') || /^(?:audio|mp3|m4a|aac)$/i.test(info.file_extension || ''))) return;
      if (out.has(url.href)) return;
      const height = Number(info.height) || Number(String(info.quality || info.public_name || '').match(/(\d{3,4})p/i)?.[1]);
      const candidate = {kind, url: url.href, origin:'config', master:kind === 'hls' || kind === 'dash'};
      if (filmKey) candidate.filmKey = filmKey;
      if (title) candidate.title = title;
      if (height > 0 && Number.isFinite(height)) candidate.height = height;
      const mime = info.mime || info.type;
      if (typeof mime === 'string' && mime.includes('/')) candidate.type = mime;
      out.set(url.href, candidate);
    }
    const files = obj.request?.files || obj.files;
    if (Array.isArray(files?.progressive)) {
      for (const item of files.progressive) if (item) add('video', item.url, item);
    }
    for (const kind of ['hls', 'dash']) {
      const group = files?.[kind];
      if (!group || group.drm) continue;
      const cdns = group.cdns || {};
      const entries = [cdns[group.default_cdn], ...Object.values(cdns), group];
      for (const entry of entries) {
        if (!entry || entry.drm) continue;
        // Default CDN and AVC come first. Other URLs are hidden backups within
        // the same film, including a second CDN for the same format.
        for (const url of [entry.avc_url, entry.url]) if (httpURL(url)) add(kind, url);
      }
    }
    for (const list of [obj.download, obj.downloads, obj.download?.files, obj.request?.download]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) if (item) add('video', item.download_url || item.link || item.url, item);
    }
    return [...out.values()];
  }

  globalThis.BehanceMedia = {readConfig, kindFromURL, vimeoPage, configURL, vimeoFilmKey, parseVimeoDocument};
  if (typeof document === 'undefined' || !/^https?:$/.test(location.protocol)) return;

  const adobe = globalThis.BehanceAdobe;
  if (adobe.adobePlayerURL(location.href)) {
    const {candidates} = adobe.parseAdobeDocument(document,location.href);
    for (const entry of performance.getEntriesByType('resource')) {
      const row = adobe.adobeNetworkSource(entry.name,location.href,entry.contentType);
      if (row) candidates.push(row);
    }
    return {title:'', players:[], pageUrl:location.href, candidates, configUrls:[]};
  }
  const title = document.querySelector('meta[property="og:title"]')?.content || document.title;
  const candidates = new Map();
  const configs = new Set();
  const vimeoHost = /^(?:player\.|www\.)?vimeo\.com$/.test(location.hostname);
  const frameFilm = location.hostname === 'player.vimeo.com' ? vimeoFilmKey(location.href) : null;
  const videos = [...document.querySelectorAll('video')];
  const base = document.baseURI;
  const players = [];
  const playerOrder = new Map([...document.querySelectorAll('video,' + playerSelector)].map((element,index) => [element,index]));
  const put = item => {
    // Keep overlapping observations. The discovery pass uses the exact URL to
    // join DOM and config evidence after it has also inspected the other frames.
    const owner = item.filmKey || (!item.elementKey && item.kind !== 'vimeo' && videos.length <= 1 && frameFilm) || null;
    const key = [item.url, owner || '', item.elementKey || '', item.origin || ''].join('\n');
    if (candidates.has(key) || candidates.size < 240) {
      candidates.set(key, {...item, filmKey:owner});
    }
  };
  const saveConfig = value => {
    const url = configURL(value, base);
    if (url && configs.size < 24) configs.add(url);
  };

  function inspect(value, mime, label, height, allowVimeo = false, origin = 'link', elementKey, filmKey) {
    const url = httpURL(value, base);
    if (!url) return;
    saveConfig(url.href);
    const page = allowVimeo && vimeoPage(url.href);
    const kind = page ? 'vimeo' : kindFromURL(url.href, mime);
    if (!kind) return;
    const item = {kind, url: page || url.href, origin, filmKey};
    if (page) item.filmKey = vimeoFilmKey(page);
    if (elementKey) item.elementKey = elementKey;
    if (label) item.title = label;
    if (height > 0) item.height = height;
    if (mime) item.type = mime;
    put(item);
  }

  inspect(location.href, '', title, 0, true);
  const identity = globalThis.BehanceIdentity;
  const primary = vimeoHost ? identity.principalVimeoVideo(videos) : null;
  for (const video of videos) {
    const caption = video.closest('figure')?.querySelector('figcaption');
    const label = video.getAttribute('title') || video.getAttribute('aria-label') || caption?.textContent?.trim() || title;
    const elementKey = identity.elementKey(video);
    const filmKey = video === primary ? vimeoFilmKey(location.href) : null;
    players.push({kind:'element',elementKey,elementUrls:identity.elementUrls(video),title:label,filmKey,order:playerOrder.get(video)});
    for (const node of [video, ...video.querySelectorAll('source')]) {
      const candidate = node.currentSrc || node.getAttribute('src');
      // videoHeight describes only the currently selected rendition.
      const height = candidate && httpURL(candidate,base)?.href === video.currentSrc ? video.videoHeight : 0;
      inspect(candidate, node.type, label, height, false, 'element', elementKey, filmKey);
      inspect(node.getAttribute('data-src'), node.type, label, 0, false, 'element', elementKey, filmKey);
    }
  }
  function inspectFrame(frame) {
    const playerUrl = frame.matches('iframe,embed') && adobe.adobeFrameURL(frame);
    if (playerUrl) {
      const filmKey = adobe.adobeFilmKey(playerUrl);
      players.push({kind:'adobe',filmKey,elementKey:identity.elementKey(frame),title:frame.title || '',playerUrl,order:playerOrder.get(frame)});
      put({kind:'adobe',filmKey,url:playerUrl,origin:'element',title:frame.title || ''});
      return;
    }
    const player = elementPlayer(frame);
    if (player) {
      const filmKey = 'vimeo:' + player.vimeoId;
      players.push({kind:'vimeo',filmKey,elementKey:identity.elementKey(frame),title:frame.title || '',playerUrl:player.playerUrl,order:playerOrder.get(frame)});
      inspect(player.playerUrl,'',frame.title || title,0,true,'element',null,filmKey);
    } else if (frame.matches('iframe,embed') && !frame.hasAttribute('srcdoc')) {
      for (const attr of sourceAttrs) {
        const raw = frame.getAttribute(attr);
        inspect(raw, '', frame.title || title, 0, false);
        if (attr === 'src' && httpURL(raw,base)) break;
      }
    }
  }
  for (const frame of document.querySelectorAll(playerSelector)) {
    if (frame.tagName !== 'VIDEO') inspectFrame(frame);
  }
  for (const row of projectPlayers(document,location.href)) put(row);
  for (const row of adobe.projectAdobePlayers(document,location.href)) put(row);
  for (const node of document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"],link[as="video"][href]')) {
    inspect(node.content || node.getAttribute('href'), node.type, title, 0, true);
  }
  // Read embed-markup strings as text. Parsing remote markup in a document could initiate page requests.
  function embeddedURLs(value, onURL) {
    if (!value || value.length > 10_000_000 || !/vimeo|\\u0076imeo/i.test(value)) return;
    const plain = value.replace(/\\u002[fF]|\\\//g, '/').replace(/\\u0026|&amp;/g, '&')
      .replace(/\\u003[dD]/g, '=').replace(/&quot;|&#34;/g, '"');
    for (const match of plain.matchAll(/(?:https?:)?\/\/player\.vimeo\.com\/video\/\d+(?:\/config)?(?:\?[^"'\s<>\\]*)?/gi)) {
      onURL(match[0]);
    }
  }
  for (const link of document.querySelectorAll('a[download],a[href*="vimeo.com"],a[href*=".mp4"],a[href*=".webm"],a[href*=".m3u8"]')) {
    inspect(link.getAttribute('href'), link.type, link.getAttribute('title') || title, 0, true);
  }
  // Network resource timings identify extensionless player config requests and visible playlists.
  for (const item of performance.getEntriesByType('resource')) {
    inspect(item.name, item.contentType, title, 0, false, 'network');
  }

  function walkConfig(root, addCandidate, addConfig, playerURL) {
    const queue = [{value:root, playerURL}];
    for (let i = 0; i < queue.length && i < 2500; i++) {
      const {value, playerURL:parentURL} = queue[i];
      if (!value || typeof value !== 'object') continue;
      const contextURL = /^\d+$/.test(String(value.video?.id))
        ? 'https://vimeo.com/' + value.video.id : parentURL;
      if (value.request?.files || value.files?.progressive || value.files?.hls || value.files?.dash || value.download || value.downloads) {
        for (const item of readConfig(value, contextURL)) addCandidate(item);
      }
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string' && /config_?url/i.test(key)) addConfig(child);
        if (child && typeof child === 'object' && queue.length < 2500) queue.push({value:child, playerURL:contextURL});
      }
    }
  }
  function parseVimeoDocument(doc, baseURL = 'https://player.vimeo.com/', parsePlayerJSON = true) {
    const rows = new Map(), urls = new Set();
    const page = httpURL(baseURL);
    const owner = vimeoFilmKey(baseURL);
    const behance = page && /(?:^|\.)behance\.net$/.test(page.hostname);
    function addCandidate(row) {
      if (owner && (row.filmKey || vimeoFilmKey(row.url)) !== owner) return;
      const key = [row.filmKey || '', row.kind, row.url].join('\n');
      if (rows.has(key) || rows.size < 100) rows.set(key, {...rows.get(key), ...row});
    }
    function addConfig(value) {
      const cfg = configURL(value, baseURL);
      if (cfg && (!owner || vimeoFilmKey(cfg) === owner) && urls.size < 24) urls.add(cfg);
    }
    function readObject(obj) {
      walkConfig(obj, addCandidate, addConfig, owner ? baseURL : undefined);
    }
    for (const script of doc.scripts || []) {
      // The Behance store can contain multiple projects. Its current project
      // modules are inspected separately instead of scanning the whole store.
      if (behance && script.id === 'beconfig-store_state') continue;
      const source = script.textContent;
      if (!source || source.length > 10_000_000) continue;
      embeddedURLs(source, value => {
        const url = httpURL(value, baseURL);
        if (!url) return;
        addConfig(url.href);
        const page = vimeoPage(url.href);
        if (page) addCandidate({kind:'vimeo', url:page});
      });
      if (!parsePlayerJSON || !/(?:progressive|config_?url|["'](?:hls|download|dash)["'])/i.test(source)) continue;
      try {
        if (script.type?.toLowerCase().includes('json') || source.trimStart().startsWith('{')) {
          readObject(JSON.parse(source));
        } else {
          const assignments = /(?:\bplayerConfig|\bplayer_config|\bclip_page_config|\bvimeo_esi|\bconfig)\s*=\s*(?=\{)/g;
          for (const match of source.matchAll(assignments)) {
            const json = globalThis.BehanceAdobe.inlineObject(source, match.index + match[0].length);
            if (json) {
              try { readObject(JSON.parse(json)); } catch { /* JavaScript object literal */ }
            }
          }
        }
      } catch { /* Page scripts can contain JSON fragments or application code. */ }
    }
    return {candidates:[...rows.values()], configUrls:[...urls]};
  }
  const inline = parseVimeoDocument(document, base, vimeoHost);
  for (const row of inline.candidates) put(row);
  for (const url of inline.configUrls) saveConfig(url);
  players.sort((a,b) => a.order - b.order);
  return {title, players, pageUrl:location.href, candidates:[...candidates.values()], configUrls:[...configs]};
})()
