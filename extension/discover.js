import {readConfig, parseVimeoDocument, vimeoPage, configURL, vimeoFilmKey,
  adobePlayerURL, adobeFilmKey, parseAdobeDocument, readAdobeConfig} from './media.js';
import {groupFilms} from './source-model.js';
import {readableTitle} from './names.js';

const trustedSite = (host, base) => host === base || host.endsWith('.' + base);
const targetProject = /^\/gallery\/120753973(?:\/|$)/i;
const officialFilm = 'https://vimeo.com/557284182';
const safeURL = (input) => {
  try {
    const u = new URL(input);
    return u.protocol === 'https:' && !u.username && !u.password ? u : null;
  } catch { return null; }
};

function playerConfigURL(raw) {
  const u = safeURL(raw);
  if (!u || !trustedSite(u.hostname, 'vimeo.com')) return null;
  const supplied = configURL(u.href);
  if (supplied) return supplied;
  const canonical = vimeoPage(u.href);
  if (!canonical) return null;
  const [, id, hash] = new URL(canonical).pathname.split('/');
  const out = new URL('https://player.vimeo.com/video/' + id + '/config');
  if (hash) out.searchParams.set('h',hash);
  return out.href;
}

async function playerText(url, signal, adobeKey) {
  const response = await fetch(url, {credentials:'omit', signal:AbortSignal.any([signal, AbortSignal.timeout(6500)])});
  if (!response.ok || (adobeKey && response.url && adobeFilmKey(response.url) !== adobeKey)) {
    throw new Error('播放器未返回视频资料');
  }
  const input = response.body.getReader();
  const decode = new TextDecoder();
  let text = '', size = 0;
  try {
    for (;;) {
      const {done, value} = await input.read();
      if (done) return text + decode.decode();
      size += value.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error('播放器资料过大');
      text += decode.decode(value, {stream:true});
    }
  } finally { await input.cancel().catch(() => {}); }
}

async function resolveAdobe(url, signal) {
  const key = adobeFilmKey(url);
  if (!key) return [];
  try {
    const text = await playerText(url,signal,key);
    if (text.trimStart().startsWith('{')) {
      try { return readAdobeConfig(JSON.parse(text),url); } catch { /* Continue with markup. */ }
    }
    const doc = new DOMParser().parseFromString(text,'text/html');
    return parseAdobeDocument(doc,url).candidates.filter(row => row.filmKey === key);
  } catch { return []; }
}

async function resolvePlayer(key, configs, signal) {
  const tried = new Set();
  async function read(link) {
    if (signal.aborted || !link || vimeoFilmKey(link) !== key || tried.has(link)) return [];
    tried.add(link);
    try {
      const obj = JSON.parse(await playerText(link,signal));
      return readConfig(obj,link).filter(row => row.filmKey === key);
    } catch { return []; } // An expired or unavailable address does not invalidate another one.
  }
  // The loaded frame's exact URLs (including signed parameters) are inserted
  // before the conventional /config URL derived from a player link.
  for (const link of configs) {
    const rows = await read(link);
    if (groupFilms(rows).length) return rows;
  }
  // Different unlisted links can have distinct publisher-supplied hashes.
  // Strip config-specific parameters when loading the actual player's HTML.
  const embeds = new Set();
  for (const link of configs) {
    const config = new URL(link);
    const embed = new URL(config.pathname.replace(/\/config\/?$/, ''),config.origin);
    const hash = config.searchParams.get('h');
    if (hash) embed.searchParams.set('h',hash);
    embeds.add(embed.href);
  }
  for (const embed of embeds) {
    if (signal.aborted) break;
    try {
      const html = await playerText(embed,signal);
      const doc = new DOMParser().parseFromString(html,'text/html');
      const {candidates,configUrls} = parseVimeoDocument(doc,embed);
      if (groupFilms(candidates).length) return candidates;
      for (const candidate of configUrls) {
        const rows = await read(configURL(candidate));
        if (groupFilms(rows).length) return rows;
      }
    } catch { /* Try any other player link explicitly supplied for this film. */ }
  }
  return [];
}

const playerChanged = () => new Error('刚才点击的播放器已发生变化。请在要保存的视频上再点一次下载按钮。');

function scanFrames(target, signal, timeoutMs) {
  if (signal.aborted) return Promise.resolve({frames:[],timedOut:false});
  const files = ['identity.js','adobe-core.js','vimeo-core.js','scan.js'];
  return new Promise(resolve => {
    const stop = () => done([]);
    function done(frames,timedOut = false) {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      resolve({frames:frames || [],timedOut});
    }
    const timer = setTimeout(() => done([],true),timeoutMs);
    signal.addEventListener('abort',stop,{once:true});
    try { chrome.scripting.executeScript({target,files,injectImmediately:true}).then(done,stop); }
    catch { stop(); }
  });
}

function clickedPlayer(frames,target) {
  const frame = frames.find(f => f.frameId === target.frameId && f.documentId === target.documentId);
  if (!frame?.result) throw playerChanged();
  const {players = [], pageUrl} = frame.result;
  if (target.pageUrl && new URL(target.pageUrl).href !== pageUrl) throw playerChanged();
  const player = players.find(p => p.elementKey === target.elementKey);
  if (!player) throw playerChanged();
  if (target.kind === 'adobe') {
    const key = adobeFilmKey(target.playerUrl);
    if (player.kind !== 'adobe' || !key || key !== player.filmKey || key !== 'adobe:' + target.adobeId ||
        adobeFilmKey(player.playerUrl) !== key || (target.filmKey && target.filmKey !== key)) throw playerChanged();
    return {player,key,players};
  }
  if (target.kind === 'vimeo') {
    const keys = [target.playerUrl && vimeoFilmKey(target.playerUrl),
      target.vimeoId && 'vimeo:' + target.vimeoId, target.filmKey].filter(Boolean);
    if (!keys.length || !/^vimeo:\d+$/.test(keys[0]) || keys.some(key => key !== keys[0])) throw playerChanged();
    const key = keys[0];
    if (player.filmKey !== key) throw playerChanged();
    return {player, key, players};
  }
  if (target.kind !== 'element' || player.kind !== 'element') throw playerChanged();
  if (target.elementUrls?.length && !target.elementUrls.some(url => player.elementUrls.includes(url))) throw playerChanged();
  return {player, key:player.filmKey || 'element:' + frame.frameId + ':' + player.elementKey, players};
}

async function collect(tabId, signal, update, target) {
  const tab = await chrome.tabs.get(tabId);
  const page = safeURL(tab.url);
  if (!page || !['behance.net', 'vimeo.com'].some(host => trustedSite(page.hostname, host))) {
    throw new Error('请先打开 Behance 作品页或 Vimeo 视频页，再点浏览器工具栏中的扩展图标。');
  }
  const title = (tab.title || '当前作品').replace(/\s*(?:::|[|–-])\s*(?:Behance|Vimeo)\s*$/i, '');
  const found = new Map(), configs = new Set(), adobeEmbeds = new Map();
  function add(row, frameId) {
    const url = safeURL(row?.url);
    if (!url || !['video','vimeo','adobe','hls','dash'].includes(row.kind)) return;
    if (row.kind === 'vimeo' && !trustedSite(url.hostname,'vimeo.com')) return;
    const adobeKey = row.kind === 'adobe' && adobeFilmKey(url.href);
    if (row.kind === 'adobe' && (!adobeKey || (row.filmKey && row.filmKey !== adobeKey))) return;
    const filmKey = adobeKey || row.filmKey || (row.kind === 'vimeo' && vimeoFilmKey(url.href)) ||
      (row.elementKey && frameId != null && 'element:' + frameId + ':' + row.elementKey) || null;
    const isPlayer = ['adobe','vimeo'].includes(row.kind);
    const key = [row.kind, url.href, filmKey || '', isPlayer ? '' : row.origin || ''].join('\n');
    const previous = found.get(key) || {};
    const playerTitle = isPlayer && (readableTitle(previous.title) || readableTitle(row.title));
    found.set(key, {...row, ...previous, filmKey, title:playerTitle || previous.title || row.title || '', height:previous.height || row.height || null});
  }
  const snapshot = (phase = 'players') => ({title, items:[...found.values()], phase});
  function queueAdobe(value) {
    const url = adobePlayerURL(value);
    if (url) adobeEmbeds.set(url,adobeFilmKey(url));
  }
  function ingest({result,frameId}) {
    for (const row of result?.candidates || []) {
      add(row, frameId);
      if (!target && row.kind === 'adobe' && row.origin === 'module' && frameId === 0) queueAdobe(row.url);
    }
    for (const player of result?.players || []) {
      if (player.kind !== 'adobe') continue;
      add({kind:'adobe',url:player.playerUrl,filmKey:player.filmKey,title:player.title},frameId);
      if (!target) queueAdobe(player.playerUrl);
    }
    for (const candidate of result?.configUrls || []) {
      const url = playerConfigURL(candidate);
      if (url) configs.add(url);
    }
  }
  // An unfinished iframe can hold the entire allFrames response. The top
  // document remains independently readable, even when that request stalls.
  update?.(snapshot('frames'));
  const topTask = scanFrames({tabId},signal,2000);
  const nestedTask = scanFrames({tabId,allFrames:true},signal,3000);
  const primary = await topTask;
  const top = primary.frames.find(frame => frame.frameId === 0 && frame.result);
  signal.throwIfAborted();
  if (top && update) {
    ingest(top);
    update(snapshot('frames'));
  }
  const nested = await nestedTask;
  const resolved = nested.frames.filter(frame => frame.result);
  signal.throwIfAborted();
  const frames = new Map(resolved.map(frame => [frame.frameId,frame]));
  if (!frames.has(0) && top) frames.set(0,top);
  if (!frames.size) throw new Error(primary.timedOut || nested.timedOut
    ? '作品页的读取已超时。请先刷新页面，播放视频后再点「重新读取」。'
    : '暂时无法读取当前页面。请刷新作品页，播放视频后再点「重新读取」。');
  // Use a single, most recent result per frame. Discard the preview in case a
  // player changed between injections, then revalidate any clicked element.
  found.clear();
  configs.clear();
  adobeEmbeds.clear();
  const ordered = [...frames.values()].sort((a,b) => a.frameId - b.frameId);
  const selected = target && clickedPlayer(ordered,target);
  for (const frame of ordered) ingest(frame);
  if (nested.timedOut && !found.size && !configs.size && !playerConfigURL(page.href)) {
    throw new Error('作品页已读取，内嵌播放器仍未响应。请滚动到视频，播放几秒，再点「重新读取」。');
  }
  if (!target && !found.size && !configs.size && trustedSite(page.hostname, 'behance.net') && targetProject.test(page.pathname)) {
    add({kind:'vimeo',url:officialFilm,title:'Sophos | Firewall · Good Form'});
  } else if (trustedSite(page.hostname, 'vimeo.com') && playerConfigURL(page.href)) {
    add({kind:'vimeo',url:page.href,title});
  }
  for (const row of found.values()) {
    if (row.kind === 'vimeo') {
      const url = playerConfigURL(row.url);
      if (url) configs.add(url);
    }
  }
  if (selected && target.kind === 'vimeo') {
    const selectedConfig = playerConfigURL(selected.player.playerUrl || target.playerUrl || page.href);
    if (selectedConfig && vimeoFilmKey(selectedConfig) === selected.key) configs.add(selectedConfig);
  }
  if (selected && target.kind === 'adobe') queueAdobe(selected.player.playerUrl);
  update?.(snapshot());
  // Three requests at a time keeps large multi-film projects responsive.
  const vimeoConfigs = new Map();
  for (const url of configs) {
    const key = vimeoFilmKey(url);
    if (!key || (selected && key !== selected.key)) continue;
    if (!vimeoConfigs.has(key)) vimeoConfigs.set(key,[]);
    vimeoConfigs.get(key).push(url);
  }
  const queue = [...vimeoConfigs.keys()];
  const loadedAdobe = new Set([...found.values()].filter(row => row.filmKey?.startsWith('adobe:') &&
    row.origin === 'config' && ['video','hls'].includes(row.kind)).map(row => row.filmKey));
  for (const [url,key] of adobeEmbeds) if (!loadedAdobe.has(key)) queue.push(url);
  await Promise.all(Array.from({length:Math.min(3,queue.length)}, async () => {
    while (queue.length && !signal.aborted) {
      const key = queue.shift();
      const rows = adobeEmbeds.has(key) ? await resolveAdobe(key,signal) : await resolvePlayer(key,vimeoConfigs.get(key),signal);
      for (const row of rows) add(row);
      if (rows.length && !signal.aborted) update?.(snapshot());
    }
  }));
  return {...snapshot(),selected};
}

export function discover(tabId, signal, update) {
  return collect(tabId,signal,update);
}

// Each on-player action must still point at the same element in the same
// browser document. Never substitute a similarly named clip or the first film.
export async function discoverSelected(target, signal) {
  if (!Number.isInteger(target?.tabId) || !Number.isInteger(target.frameId) || !target.documentId || !target.elementKey) {
    throw playerChanged();
  }
  const {title,items,selected} = await collect(target.tabId,signal,null,target);
  const films = groupFilms(items,title);
  const matches = films.filter(film => film.key === selected.key || film.aliases.includes(selected.key));
  if (matches.length !== 1) {
    throw new Error(target.kind === 'adobe'
      ? '已找到这段 Adobe 视频，暂未读取到可保存的文件。请先播放几秒，再点击视频上的下载按钮。'
      : '这个播放器尚未提供可保存的视频。请先播放几秒，再点击视频上的下载按钮。');
  }
  const film = matches[0];
  const hint = Number.isSafeInteger(target.filmIndex) && Number.isSafeInteger(target.filmCount)
    && target.filmIndex > 0 && target.filmIndex <= target.filmCount;
  const filmIndex = hint ? target.filmIndex : selected.players.indexOf(selected.player) + 1;
  const filmCount = hint ? target.filmCount : selected.players.length;
  const pageTitle = readableTitle(title);
  const filmTitle = !film.title || film.title === pageTitle ? readableTitle(selected.player.title) || film.title : film.title;
  return {...film,title:filmTitle,pageTitle,filmIndex,filmCount};
}
