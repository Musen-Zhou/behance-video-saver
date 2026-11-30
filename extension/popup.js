import {discover, discoverSelected} from './discover.js';
import {groupFilms} from './source-model.js';
import {readableTitle} from './names.js';

const el = id => document.getElementById(id);
let films = [];
let playerPages = [];
let tabId = null;
let pageTitle = '';
let playerTarget = null;
let selectionRead = false;
let supportedPage = false;
let scanStep = '';
let copyOption = null;
let scanController;
let jobState = {status:'idle'};
let starting = false;
let scanning = false;
let ready = false;
let refreshing = false;
const adobeHint = '已找到 Adobe 播放器。请在作品页播放几秒，再点「重新读取」。';
function untilAbort(promise, signal) {
  return new Promise((resolve,reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort',stop,{once:true});
    Promise.resolve(promise).then(value => {
      signal.removeEventListener('abort',stop);
      resolve(value);
    },error => {
      signal.removeEventListener('abort',stop);
      reject(error);
    });
  });
}
function supportsDiagnostics(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && /(?:^|\.)(?:behance\.net|vimeo\.com)$/.test(u.hostname);
  } catch { return false; }
}

function request(action, payload = {}) {
  return chrome.runtime.sendMessage({...payload, to:'background', action}).then(reply => {
    if (!reply?.ok) throw new Error(reply?.error || '下载服务未响应，请重新打开菜单。');
    return reply.state;
  });
}
function selectedFilm() {
  return films[el('source').selectedIndex];
}
function controls() {
  const busy = starting || jobState.status === 'running';
  el('save').disabled = !ready || busy || !selectedFilm();
  el('rescan').disabled = scanning;
}
function filmNumber(film,index) {
  const filmIndex = Number.isInteger(film.filmIndex) && film.filmIndex > 0 ? film.filmIndex : index + 1;
  const filmCount = Math.max(filmIndex, Number(film.filmCount) || 0, films.length);
  return {filmIndex,filmCount};
}
function filmName(film,index) {
  const {filmIndex,filmCount} = filmNumber(film,index);
  const title = readableTitle(film.title) || readableTitle(pageTitle);
  if (filmCount > 1) return title ? title + ' · 第' + filmIndex + '段' : '第' + filmIndex + '段影片';
  return title || '当前影片';
}
function filmChoices() {
  return films.map((film,index) => new Option(filmName(film,index),film.key));
}
function setOptions(select, choices) {
  if (select.options.length !== choices.length || choices.some((choice,i) =>
    select.options[i].text !== choice.text || select.options[i].value !== choice.value)) {
    select.replaceChildren(...choices);
  }
}
const qualityNames = {2160:'超高清',1440:'超高清',1080:'全高清',720:'高清',480:'标清',360:'流畅',240:'流畅'};
function qualityChoices(sources) {
  const best = {value:0, label:'最高画质（推荐）'};
  if (sources.some(s => s.kind !== 'video' && s.master !== false)) {
    return [best,...[1080,720,480].map(h => ({value:h,label:qualityNames[h] + '（最高 ' + h + 'p）'}))];
  }
  const heights = [...new Set(sources.filter(s => s.kind === 'video' && s.height > 0).map(s => Number(s.height)))].sort((a,b) => b-a);
  const exact = h => qualityNames[h] ? qualityNames[h] + '（' + h + 'p）' : h + 'p';
  if (!heights.length) return [{value:0,label:'播放器提供的画质'}];
  const allLabelled = sources.every(s => s.kind === 'video' && s.height > 0);
  if (allLabelled) {
    if (heights.length === 1) return [{value:0,label:exact(heights[0])}];
    best.label = '最高画质（' + heights[0] + 'p）';
  }
  return [best,...(allLabelled ? heights.slice(1) : heights).map(h => ({
    value:h,label:qualityNames[h] ? qualityNames[h] + '（最高 ' + h + 'p）' : '最高 ' + h + 'p'
  }))];
}
function renderQuality(previousValue) {
  const film = selectedFilm();
  if (!film) return;
  const choices = qualityChoices(film.sources);
  const quality = el('quality');
  setOptions(quality,choices.map(c => new Option(c.label,String(c.value))));
  quality.value = choices.some(c => String(c.value) === previousValue) ? previousValue : '0';
  quality.hidden = choices.length < 2;
  el('fixed-quality').hidden = !quality.hidden;
  el('fixed-quality').textContent = quality.hidden ? choices[0].label : '';
}
function orderedRoutes(sources, cap) {
  const direct = sources.filter(s => s.kind === 'video' && (!cap || (s.height > 0 && s.height <= cap)))
    .sort((a,b) => (b.height || 0) - (a.height || 0));
  const adapt = sources.filter(s => s.kind !== 'video');
  return [
    ...direct.filter(s => cap && Number(s.height) === cap),
    ...adapt.filter(s => s.master !== false),
    ...direct.filter(s => s.height && Number(s.height) !== cap),
    ...adapt.filter(s => s.master === false),
    ...direct.filter(s => !s.height)
  ];
}
function renderCopy() {
  const film = selectedFilm();
  const routes = film ? orderedRoutes(film.sources,Number(el('quality').value) || undefined) : [];
  const usable = routes.filter(route => {
    try {
      const url = new URL(route.url);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch { return false; }
  });
  const row = usable.find(route => route.kind === 'video') || usable.find(route => route.kind === 'hls' && route.master === true);
  el('external-link').hidden = !row;
  if (!row) { copyOption = null; return; }
  const isFile = row.kind === 'video';
  const label = isFile ? '复制文件链接' + (row.height ? '（' + row.height + 'p）' : '') : '复制分段链接';
  el('copy-link').textContent = label;
  const hint = isFile ? '' : '需使用支持 HLS 的下载器，画质在下载器中选择。';
  if (!copyOption || row.url !== copyOption.url) el('copy-note').textContent = hint;
  copyOption = {url:row.url,hint};
}
async function writeClipboard(text,button) {
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    field.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.append(field);
    try { field.select(); copied = document.execCommand('copy'); }
    catch { /* The browser may decline clipboard access. */ }
    finally { field.remove(); button.focus(); }
  }
  return copied;
}
async function copyMediaLink() {
  const link = copyOption;
  if (!link) return;
  const copied = await writeClipboard(link.url,el('copy-link'));
  if (link.url === copyOption?.url) {
    el('copy-note').textContent = copied
      ? '已复制。' + (link.hint || '可粘贴到下载器，链接可能会过期。')
      : '浏览器没有允许复制，可以使用「保存视频」。';
  }
}
// Runs in the active tab's accessible frames only after a click. Return counts
// and known labels; leave URLs, titles and opaque player IDs inside the page.
function describeFrame() {
  const forms = new Set(), hosts = new Set();
  const videos = [...document.querySelectorAll('video')];
  const frames = [...document.querySelectorAll('iframe')];
  function playerHost(raw) {
    if (!raw) return;
    try {
      const url = new URL(raw,document.baseURI);
      const host = url.hostname;
      if (host === 'www-ccv.adobe.io') hosts.add(host);
      else if (host === 'player.vimeo.com') hosts.add(host);
      else if (['youtube.com','youtube-nocookie.com'].some(d => host === d || host.endsWith('.' + d)) && url.pathname.startsWith('/embed/')) hosts.add('youtube.com');
      else if (/(?:^|\/)(?:embed|player)(?:\/|$)/i.test(url.pathname)) hosts.add('其他播放器');
    } catch {}
  }
  function mediaForm(raw,fromVideo = false) {
    if (!raw) return;
    try {
      const url = new URL(raw,document.baseURI);
      const ext = url.pathname.match(/\.(m3u8|mpd|mp4|m4v|m4s|webm|mov|ts|ogv)$/i)?.[1]?.toLowerCase();
      if (url.protocol === 'blob:' || url.protocol === 'data:') { if (fromVideo) forms.add(url.protocol.slice(0,-1)); }
      else if (ext) forms.add(ext);
      else if (/\/(?:master|playlist)\.json$/i.test(url.pathname)) forms.add('playlist.json');
      else if (fromVideo && /^https?:$/.test(url.protocol)) forms.add(url.protocol.slice(0,-1));
    } catch {}
  }
  playerHost(location.href);
  for (const frame of frames) {
    for (const attr of ['src','data-src','data-original','data-lazy-src']) playerHost(frame.getAttribute(attr));
  }
  for (const video of videos) {
    for (const node of [video,...video.querySelectorAll('source')]) {
      for (const raw of [node.currentSrc,node.getAttribute('src'),node.getAttribute('data-src')]) mediaForm(raw,true);
    }
  }
  for (const entry of performance.getEntriesByType('resource')) mediaForm(entry.name,entry.initiatorType === 'video');
  const project = window === window.top && /(?:^|\.)behance\.net$/.test(location.hostname)
    ? location.pathname.match(/^\/gallery\/(\d{1,18})(?:\/|$)/)?.[1] : null;
  const vimeoFrame = location.hostname === 'player.vimeo.com' && /^\/video\/\d+(?:\/|$)/.test(location.pathname);
  return {project:project || null,videos:videos.length,iframes:frames.length,vimeoFrame,hosts:[...hosts],forms:[...forms]};
}
async function copyDiagnostics() {
  const button = el('copy-info');
  if (button.disabled || el('diagnostics').hidden || !supportedPage) return;
  button.disabled = true;
  try {
    const [tab] = await untilAbort(chrome.tabs.query({active:true,currentWindow:true}),AbortSignal.timeout(3000));
    if (tab?.id !== tabId || !supportsDiagnostics(tab?.url)) throw Error();
    const inspect = allFrames => untilAbort(chrome.scripting.executeScript({
      target:{tabId,allFrames},injectImmediately:true,func:describeFrame
    }),AbortSignal.timeout(3000));
    let frames;
    try {
      frames = await inspect(true);
    } catch {
      try { frames = await inspect(false); } catch { frames = []; }
    }
    if (el('diagnostics').hidden) return;
    const reports = frames.map(f => f.result).filter(Boolean);
    const union = field => [...new Set(reports.flatMap(r => r[field]))].sort().join('、') || '未识别';
    const sum = field => reports.reduce((n,r) => n + r[field],0);
    const project = reports.find(r => r.project)?.project || new URL(tab.url).pathname.match(/^\/gallery\/(\d{1,18})(?:\/|$)/)?.[1];
    const text = ['扩展版本 ' + chrome.runtime.getManifest().version,
      ...(project ? ['作品编号 ' + project] : []),
      ...(scanStep ? ['读取阶段 ' + scanStep] : []),
      ...(reports.length ? ['视频元素 ' + sum('videos') + '，内嵌框架 ' + sum('iframes'),
        '播放器 ' + union('hosts'),'视频地址类型 ' + union('forms')] : ['页面未返回识别信息']),
      '本次识别到的 Vimeo 影片 ' + (playerTarget?.kind === 'vimeo' ? 1 : playerPages.length) + '，可读取的 Vimeo 播放器页面 ' + reports.filter(r => r.vimeoFrame).length,
      '已取得可保存来源的影片 ' + films.length].join('\n');
    const copied = await writeClipboard(text,button);
    el('info-status').textContent = copied ? '已复制识别信息。' : '请手动复制以下信息。';
    el('info-text').hidden = copied;
    if (!copied) { el('info-text').value = text; el('info-text').select(); }
  } catch { el('info-status').textContent = '暂时无法获取识别信息。请在作品页重新打开菜单。'; }
  finally { button.disabled = false; }
}
function renderPlayerPages() {
  const selectedKey = selectedFilm()?.key;
  const savedKeys = new Set(films.map(film => film.key));
  const visible = playerPages.filter(page => page.filmKey === selectedKey || !savedKeys.has(page.filmKey));
  const links = visible.map((item,index) => {
    const a = document.createElement('a');
    a.className = 'player';
    a.href = item.url;
    if (item.filmKey === selectedKey || visible.length === 1) {
      a.textContent = '在当前标签页打开 Vimeo 作品';
    } else {
      const title = readableTitle(item.title);
      a.textContent = '在 Vimeo 打开影片 ' + (index + 1) + (title ? ' · ' + title : '');
    }
    a.addEventListener('click',async event => {
      event.preventDefault();
      try {
        await chrome.tabs.update(tabId, {url:item.url});
        window.close();
      } catch { scanError('作品标签页已关闭，请重新打开作品。'); }
    });
    return a;
  });
  el('players').replaceChildren(...links);
}
function renderFilms(nextFilms,items,done) {
  const previous = selectedFilm();
  const previousQuality = el('quality').value;
  films = nextFilms;
  el('title').textContent = films.length === 1 ? filmName(films[0],0) : pageTitle || '当前作品';
  const source = el('source');
  setOptions(source,filmChoices());
  if (previous && films.some(f => f.key === previous.key)) source.value = previous.key;
  source.title = source.selectedOptions[0]?.text || '';
  el('sources').hidden = !films.length;
  el('film-field').hidden = films.length < 2;
  renderQuality(previous?.key === selectedFilm()?.key ? previousQuality : undefined);
  renderCopy();
  const hasAdobe = items.some(row => row.kind === 'adobe');
  // A player and an ordinary link can refer to the same film. Prefer the
  // author-provided unlisted link when offering the link in the popup.
  const pages = new Map();
  for (const row of items) {
    if (row.kind !== 'vimeo') continue;
    const key = row.filmKey || row.url;
    const known = pages.get(key);
    const url = new URL(row.url);
    const hasHash = /\/\d+\/[a-z0-9]+\/?$/i.test(url.pathname) || url.searchParams.has('h');
    if (!known || hasHash) pages.set(key,row);
  }
  playerPages = [...pages.values()];
  const savedKeys = new Set(films.flatMap(film => [film.key,...(film.aliases || [])]));
  const missingVimeo = playerPages.filter(row => !savedKeys.has(row.filmKey)).length;
  renderPlayerPages();
  el('tip').hidden = Boolean(films.length) || !done || hasAdobe;
  el('diagnostics').hidden = !done || !supportedPage || (films.length > 0 && !missingVimeo);
  el('scan-state').className = '';
  el('scan-state').textContent = playerTarget && films.length ? '已选中当前播放器的影片' : films.length
    ? '找到 ' + films.length + ' 部可保存的影片' + (!done ? '，正在检查播放器…' : missingVimeo ? '，另有 ' + missingVimeo + ' 部 Vimeo 影片只读到了播放器。' : '')
    : !done ? '正在读取播放器…' : playerPages.length ? '已找到 Vimeo 播放器，还没读到视频源。' : hasAdobe ? adobeHint
    : '暂未找到可以保存的影片。';
  controls();
}
function renderSources({title,items},done) {
  pageTitle = readableTitle(title);
  renderFilms(groupFilms(items,pageTitle),items,done);
}
function scanError(message) {
  films = [];
  playerPages = [];
  copyOption = null;
  el('source').replaceChildren();
  el('sources').hidden = true;
  el('tip').hidden = true;
  el('diagnostics').hidden = !supportedPage;
  el('players').replaceChildren();
  el('title').textContent = playerTarget ? '所选影片' : '当前作品';
  el('scan-state').className = 'error';
  el('scan-state').textContent = message;
}
async function scan() {
  scanController?.abort();
  const current = scanController = new AbortController();
  const {signal} = current;
  const deadline = setTimeout(() => current.abort(new DOMException('读取超时','TimeoutError')),15000);
  let partialResult = null;
  scanStep = '浏览器标签页';
  scanning = true;
  supportedPage = false;
  el('diagnostics').hidden = true;
  el('info-status').textContent = '';
  el('info-text').hidden = true;
  el('info-text').value = '';
  controls();
  el('scan-state').className = '';
  el('scan-state').textContent = '正在读取当前标签页…';
  try {
    const [tab] = await untilAbort(chrome.tabs.query({active:true, currentWindow:true}),signal);
    supportedPage = supportsDiagnostics(tab?.url);
    if (!Number.isInteger(tab?.id)) throw new Error('请先打开 Behance 作品页或 Vimeo 视频页。');
    const oldTab = tabId;
    tabId = tab.id;
    pageTitle = readableTitle((tab.title || '').replace(/\s*(?:::|[|–-])\s*(?:Behance|Vimeo)\s*$/i,''));
    el('title').textContent = pageTitle || '当前作品';
    scanStep = '插件后台';
    el('scan-state').textContent = '正在确认所选影片…';
    if (oldTab !== null && oldTab !== tabId) {
      films = [];
      el('sources').hidden = true;
    }
    if (!selectionRead) {
      const reply = await untilAbort(chrome.runtime.sendMessage({to:'background',action:'take-selection',tabId}),signal);
      if (!reply?.ok) throw new Error(reply?.error || '无法读取刚才选择的播放器，请回到页面重新选择。');
      playerTarget = reply.selection || null;
      selectionRead = true;
    }
    scanStep = '作品页';
    el('scan-state').textContent = '正在查找页面上的播放器…';
    if (playerTarget) {
      if (playerTarget.tabId !== tabId) throw new Error('作品标签页已切换，请回到原页面重新选择影片。');
      scanStep = '所选播放器';
      const film = await untilAbort(discoverSelected(playerTarget,signal),signal);
      if (!current.signal.aborted) {
        if (!film?.sources?.length) throw new Error(playerTarget.kind === 'adobe' ? adobeHint : '所选影片暂时无法保存。请播放几秒，再点「重新读取」。');
        pageTitle = readableTitle(film.pageTitle) || readableTitle(tab.title);
        renderFilms([film],[],true);
      }
      return;
    }
    const result = await untilAbort(discover(tabId, signal, partial => {
      if (signal.aborted) return;
      partialResult = partial;
      scanStep = partial.phase === 'frames' ? '内嵌播放器' : '视频源';
      renderSources(partial,false);
    }),signal);
    if (!current.signal.aborted) renderSources(result,true);
  } catch (err) {
    if (scanController !== current) return;
    if (signal.aborted && signal.reason?.name === 'TimeoutError') {
      const note = scanStep + '未在 15 秒内响应。';
      if (partialResult) {
        renderSources(partialResult,true);
        el('scan-state').textContent = (films.length ? '已找到 ' + films.length + ' 部可保存的影片。' : '') + note + '可以点「重新读取」再试。';
        el('diagnostics').hidden = !supportedPage;
      } else {
        scanError(note + '请刷新作品页，播放几秒，再点「重新读取」。');
      }
    } else if (!signal.aborted) scanError(/No tab with id|Invalid tab/.test(err.message)
      ? '作品标签页已关闭，请重新打开作品。' : err.message);
  } finally {
    clearTimeout(deadline);
    if (scanController === current) { scanning = false; controls(); }
  }
}
function renderState(state) {
  if (!state || (state.revision != null && jobState.revision != null && state.revision < jobState.revision)) return;
  ready = true;
  jobState = state;
  const running = state.status === 'running';
  el('jobs').hidden = !state.status || state.status === 'idle';
  el('job-heading').textContent = running ? '下载进度' : '最近一次下载';
  el('job-text').textContent = state.message || '';
  el('job-text').className = state.status === 'error' ? 'error' : '';
  el('cancel').hidden = !running;
  el('show').hidden = state.status !== 'complete' || !Number.isInteger(state.downloadId);
  el('permit').hidden = state.status !== 'error' || !state.missingOrigin || !state.lastRequest;
  if (!el('permit').hidden) el('permit').textContent = '允许访问 ' + new URL(state.missingOrigin).hostname + ' 并重试';
  const meter = el('meter');
  meter.hidden = !running;
  if (Number.isFinite(state.progress)) meter.value = state.progress;
  else meter.removeAttribute('value');
  controls();
}
function showJobError(message) {
  el('jobs').hidden = false;
  el('job-text').textContent = message || '下载服务未响应，请重新打开菜单。';
  el('job-text').className = 'error';
}
async function refreshState() {
  if (refreshing) return;
  refreshing = true;
  try { renderState(await request('state')); }
  catch (err) { if (!ready) showJobError(err.message); }
  finally { refreshing = false; }
}
async function start(download) {
  if (starting || jobState.status === 'running') return;
  starting = true;
  controls();
  try { renderState(await request('start',download)); }
  catch (err) { showJobError(err.message); }
  finally { starting = false; controls(); }
}

chrome.runtime.onMessage.addListener(message => {
  if (message?.to === 'popup' && message.action === 'change') renderState(message.state);
});
el('source').addEventListener('change',() => {
  el('source').title = el('source').selectedOptions[0]?.text || '';
  renderQuality();
  renderCopy();
  renderPlayerPages();
  controls();
});
el('quality').addEventListener('change',renderCopy);
el('copy-link').addEventListener('click',copyMediaLink);
el('copy-info').addEventListener('click',copyDiagnostics);
el('save').addEventListener('click',() => {
  const film = selectedFilm();
  if (!film) return;
  const maxHeight = Number(el('quality').value) || undefined;
  const [row,...alternatives] = orderedRoutes(film.sources,maxHeight);
  const {filmIndex,filmCount} = filmNumber(film,el('source').selectedIndex);
  if (row) start({row,alternatives,tabId,pageTitle,filmTitle:readableTitle(film.title),filmIndex,filmCount,maxHeight});
});
el('rescan').addEventListener('click',scan);
el('cancel').addEventListener('click',async () => {
  el('cancel').disabled = true;
  try { renderState(await request('cancel')); }
  catch (err) { showJobError(err.message); }
  finally { el('cancel').disabled = false; }
});
el('show').addEventListener('click',() => {
  if (Number.isInteger(jobState.downloadId)) chrome.downloads.show(jobState.downloadId);
});
el('permit').addEventListener('click',async () => {
  const {lastRequest, missingOrigin} = jobState;
  if (!lastRequest || !missingOrigin) return;
  try {
    if (await chrome.permissions.request({origins:[missingOrigin + '/*']})) await start(lastRequest);
    else showJobError('浏览器尚未授予该视频域名的访问权限。');
  } catch (err) { showJobError(err.message); }
});
refreshState();
scan();
const poll = setInterval(() => {
  if (!ready || jobState.status === 'running') refreshState();
}, 1800);
window.addEventListener('pagehide',() => {
  clearInterval(poll);
  scanController?.abort();
}, {once:true});
