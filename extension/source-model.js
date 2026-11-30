import {readableTitle} from './names.js';

// A protocol, page title or hostname alone cannot identify a film. In particular
// different clips on one Behance project often inherit the same document title.
function addOwner(index, key, owner) {
  if (!key || !owner) return;
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(owner);
}

function only(owners) {
  return owners?.size === 1 ? owners.values().next().value : null;
}

function vimeoAsset(url) {
  if (!/(^|\.)vimeocdn\.com$/i.test(url.hostname)) return null;
  // Vimeo can put a per-asset UUID before /v2/playlist/ or /sep/. Keep it
  // separate from signatures and per-rendition IDs in the rest of the path.
  return url.pathname.match(/\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/(?:v2\/playlist|sep)\//i)?.[1].toLowerCase();
}

function adobeAssetKey(url) {
  if (url.hostname !== 'cdn-prod-ccv.adobe.com') return null;
  const id = url.pathname.match(/\/([A-Za-z0-9_-]+)\/rend\//)?.[1];
  return id ? 'adobe:' + id : null;
}

function rank(row) {
  const observed = {config:4, element:3, link:2, network:1};
  return (row.master ? 10 : 0) + (observed[row.origin] || 0);
}

export function groupFilms(items, pageTitle = '当前作品') {
  const rows = [], byURL = new Map(), byAsset = new Map(), byElement = new Map(), firstSeen = new Map(), playerTitles = new Map();
  for (const [index,raw] of items.entries()) {
    // Iframe links are normally seen in document order, before their configs
    // arrive. Preserve that order even if a shorter network request wins.
    if (raw.filmKey && !firstSeen.has(raw.filmKey)) firstSeen.set(raw.filmKey,index);
    if (raw.kind === 'adobe' && raw.filmKey && !playerTitles.has(raw.filmKey)) {
      const label = readableTitle(raw.title);
      if (label) playerTitles.set(raw.filmKey,label);
    }
    if (!['hls','dash','video'].includes(raw.kind)) continue;
    let url;
    try { url = new URL(raw.url); } catch { continue; }
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    if (raw.kind === 'dash' && (/\.mpd$/i.test(url.pathname) || raw.type === 'application/dash+xml')) continue;
    const master = raw.kind !== 'video' && (raw.master || /(?:^|\/)master(?:[-_.]|$)/i.test(url.pathname));
    const row = {...raw, url:url.href, master:Boolean(master)};
    if (!firstSeen.has('url:' + row.url)) firstSeen.set('url:' + row.url,index);
    rows.push({row,asset:vimeoAsset(url),adobeKey:adobeAssetKey(url)});
    addOwner(byURL,row.url,row.filmKey);
    if (row.filmKey?.startsWith('vimeo:')) addOwner(byAsset, vimeoAsset(url), row.filmKey);
  }

  // A direct file can also occur in a hosted player's config. Join native
  // renditions only when the URL identifies one hosted film.
  for (const {row,asset,adobeKey} of rows) {
    if (!row.filmKey?.startsWith('element:')) continue;
    for (const owner of byURL.get(row.url) || []) {
      if (owner.startsWith('vimeo:') || owner.startsWith('adobe:')) addOwner(byElement,row.filmKey,owner);
    }
    for (const owner of byAsset.get(asset) || []) addOwner(byElement,row.filmKey,owner);
    if (adobeKey && firstSeen.has(adobeKey)) addOwner(byElement,row.filmKey,adobeKey);
  }
  const groups = new Map();
  for (const {row,asset,adobeKey} of rows) {
    let key = row.filmKey;
    if (key) key = only(byElement.get(key)) || key;
    else {
      const exactOwners = byURL.get(row.url);
      if (exactOwners?.size) {
        // Each identified film already has this URL as an option. An anonymous
        // repeat (usually a performance entry) does not create another film.
        continue;
      }
      key = only(byAsset.get(asset)) || (adobeKey && firstSeen.has(adobeKey) ? adobeKey : 'url:' + row.url);
    }
    if (!groups.has(key)) groups.set(key, {key, candidates:new Map(), aliases:new Set()});
    const group = groups.get(key), candidates = group.candidates;
    if (row.filmKey && row.filmKey !== key) group.aliases.add(row.filmKey);
    const previous = candidates.get(row.url);
    if (!previous) candidates.set(row.url,row);
    else {
      const best = rank(previous) >= rank(row) ? previous : row;
      const other = best === row ? previous : row;
      candidates.set(row.url,{...other,...best,title:best.title || other.title,height:best.height || other.height});
    }
  }
  return [...groups.values()].sort((a,b) => firstSeen.get(a.key) - firstSeen.get(b.key)).map(group => {
    const ranked = [...group.candidates.values()].sort((a,b) => rank(b) - rank(a));
    const hasMaster = ranked.some(row => row.master);
    const sources = ranked.filter(row => !hasMaster || row.kind === 'video' || row.master);
    const title = ranked.map(row => readableTitle(row.title)).find(Boolean) || playerTitles.get(group.key) || readableTitle(pageTitle);
    return {key:group.key,aliases:[...group.aliases],title,sources};
  });
}
