// Shared by the top-page button and the isolated scanner so a click always
// resolves the same film, including before a lazy player has created its iframe.
(() => {
  if (globalThis.BehanceVimeo) return;
  const sdkSelector = '[data-vimeo-url], [data-vimeo-id]';
  const placeholderSelector = sdkSelector + ', [data-embed-code]';
  const playerSelector = 'iframe, embed, ' + placeholderSelector;
  const sourceAttrs = ['src','data-src','data-original','data-lazy-src','data-url'];

  function httpURL(value, base) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      const u = new URL(value, base);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password && !u.port ? u : null;
    } catch { return null; }
  }

  function directPlayer(url) {
    if (!url) return null;
    let match;
    if (url.hostname === 'player.vimeo.com') match = /^\/video\/(\d+)\/?$/.exec(url.pathname);
    else if (url.hostname === 'vimeo.com' || url.hostname === 'www.vimeo.com') {
      match = /^\/(?:channels\/[^/]+\/|groups\/[^/]+\/videos\/|showcase\/\d+\/video\/)?(\d+)(?:\/([a-z0-9]+))?\/?$/i.exec(url.pathname);
    }
    if (!match) return null;
    const id = match[1], hash = url.searchParams.get('h') || match[2];
    if (hash && !/^[a-z0-9]+$/i.test(hash)) return null;
    const playerUrl = 'https://player.vimeo.com/video/' + id + (hash ? '?h=' + hash : '');
    return {kind:'vimeo',vimeoId:id,playerUrl};
  }

  function withPublishedHash(player, alternate) {
    return player && alternate && player.vimeoId === alternate.vimeoId &&
      !player.playerUrl.includes('?h=') && alternate.playerUrl.includes('?h=') ? alternate : player;
  }

  function parsePlayer(value, base) {
    const url = httpURL(value,base);
    if (url?.hostname !== 'cdn.embedly.com' || url.pathname !== '/widgets/media.html') return directPlayer(url);
    // Some widgets keep the unlisted hash in the author's share URL while
    // the embedded src contains only the numeric ID. Both must name the same clip.
    const source = url.searchParams.get('src'), original = url.searchParams.get('url');
    const shared = directPlayer(httpURL(original,url.href));
    if (!source) return shared;
    return withPublishedHash(directPlayer(httpURL(source,url.href)),shared);
  }

  function vimeoPage(value, base) {
    const film = parsePlayer(value,base);
    if (!film) return null;
    const hash = new URL(film.playerUrl).searchParams.get('h');
    return 'https://vimeo.com/' + film.vimeoId + (hash ? '/' + hash : '');
  }

  function sdkPlayer(el, base) {
    const url = el.getAttribute('data-vimeo-url');
    if (url) return parsePlayer(url,base);
    const id = el.getAttribute('data-vimeo-id')?.trim();
    return id && /^\d+$/.test(id) ? parsePlayer('https://vimeo.com/' + id) : null;
  }

  function frameSource(el, base) {
    for (const attr of sourceAttrs) {
      const value = el.getAttribute(attr);
      const player = parsePlayer(value,base);
      if (player) return player;
      // src wins over stale lazy attributes when a gallery recycles its iframe.
      if (attr === 'src' && httpURL(value,base)) return null;
    }
    return sdkPlayer(el,base);
  }

  function markupPlayer(value, base, doc) {
    if (typeof value !== 'string' || value.length > 256000 || !/vimeo|embedly/i.test(value)) return null;
    const template = doc.createElement('template');
    if (!value.includes('<')) {
      if (!/&(?:lt|#60|#x3c);/i.test(value)) return parsePlayer(value,base);
      template.innerHTML = value;
      value = template.content.textContent;
    }
    template.innerHTML = value;
    const frames = template.content.querySelectorAll('iframe,embed');
    if (frames.length) return frames.length === 1 ? frameSource(frames[0],base) : null;
    const widgets = template.content.querySelectorAll(sdkSelector);
    if (widgets.length) return widgets.length === 1 ? sdkPlayer(widgets[0],base) : null;
    // Lightweight srcdoc players sometimes use a poster linked to the embed.
    const anchors = template.content.querySelectorAll('a[href]');
    return anchors.length === 1 ? parsePlayer(anchors[0].getAttribute('href'),base) : null;
  }

  function elementPlayer(el) {
    const base = el.baseURI;
    if (el.matches('iframe,embed')) {
      if (el.hasAttribute('srcdoc')) return markupPlayer(el.getAttribute('srcdoc'),base,el.ownerDocument);
      const player = frameSource(el,base);
      if (player) {
        const widget = el.parentElement?.closest(sdkSelector);
        return withPublishedHash(player, widget && sdkPlayer(widget,base));
      }
      if (httpURL(el.getAttribute('src'),base)) return null;
    } else {
      // Once the SDK has inserted the player, attach to its frame only.
      if (el.querySelector('iframe,embed,video,' + placeholderSelector)) return null;
      const player = sdkPlayer(el,base);
      if (player) return player;
    }
    return markupPlayer(el.getAttribute('data-embed-code'),base,el.ownerDocument);
  }

  function projectPlayers(doc, pageURL) {
    const url = httpURL(pageURL);
    const pageID = url && /(?:^|\.)behance\.net$/.test(url.hostname) &&
      /^\/(?:gallery|embed\/project)\/(\d+)(?:\/|$)/i.exec(url.pathname)?.[1];
    if (!pageID) return [];
    const text = doc.getElementById('beconfig-store_state')?.textContent;
    if (!text || text.length > 16000000 || !/vimeo|embedly/i.test(text)) return [];
    let project;
    try {
      const state = JSON.parse(text);
      project = (state.state || state).project?.project;
    } catch { return []; }
    if (!project || (project.id != null && String(project.id) !== pageID)) return [];
    const rows = new Map();
    for (const list of [project.modules, project.allModules]) {
      if (!Array.isArray(list)) continue;
      for (const module of list) {
        if (!module || (module.project_id != null && String(module.project_id) !== pageID)) continue;
        const embed = module.embed;
        const fields = [module.fluidEmbed, module.originalEmbed, embed, embed?.html, embed?.url, module.embedUrl];
        if (/^(?:VideoModule|EmbedModule|video|embed)$/i.test(module.__typename || module.type)) fields.push(module.url);
        let player;
        for (const field of fields) {
          const item = markupPlayer(field,pageURL,doc);
          player = player ? withPublishedHash(player,item) : item;
          if (player?.playerUrl.includes('?h=')) break;
        }
        if (!player) continue;
        const old = rows.get(player.vimeoId);
        if (!old || withPublishedHash(parsePlayer(old.url),player) === player) {
          rows.set(player.vimeoId,{kind:'vimeo',url:vimeoPage(player.playerUrl),filmKey:'vimeo:' + player.vimeoId,
            origin:'module',title:typeof module.captionPlaintext === 'string' ? module.captionPlaintext.trim() : ''});
        }
      }
    }
    return [...rows.values()];
  }

  globalThis.BehanceVimeo = Object.freeze({parsePlayer,vimeoPage,elementPlayer,projectPlayers,playerSelector,sourceAttrs});
})();
