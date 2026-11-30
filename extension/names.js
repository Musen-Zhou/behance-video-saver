// Player titles sometimes contain the CDN's file ID instead of the author's title.
// Page and player titles are checked independently so one can fill in for the other.
export function readableTitle(raw) {
  if (typeof raw !== 'string') return '';
  let title = raw.toWellFormed().normalize('NFC').trim();
  if (/%[\da-f]{2}/i.test(title)) {
    try { title = decodeURIComponent(title); } catch { /* Authors can use literal percent signs. */ }
  }
  title = title.replace(/&amp;/gi,'&').replace(/[\u202a-\u202e\u2066-\u2069]/g,'')
    .replace(/\s+/g,' ').replace(/\s+(?:(?:::|[|–—-])\s*|(?:on|at)\s+)(?:Behance|Vimeo)\s*$/i,'').trim();
  if (/^(?:(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|blob:|data:|www\.)|[^\s/]+\.(?:com|net|org|io|tv)\/)/i.test(title)) return '';
  title = title.replace(/\.(?:mp4|m4v|webm|mov|ogv|ts|m3u8|mpd|json)$/i,'').trim();
  if (!title || /[\ufffd\u0080-\u009f]|锟斤拷/.test(title)) return '';
  // Repeating UTF-8 lead bytes rendered as Windows-1252 are a strong signal
  // of broken encoding. A single accent in a legitimate title stays intact.
  const brokenPairs = title.match(/[ÃÂâäåæçèéð][\u0080-\u00bf\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2000-\u203f\u20ac\u2122]/g) || [];
  if (brokenPairs.length >= 2 || /[ÃÂ][\u00a0-\u00bf]/.test(title)) return '';
  if (/^(?:audio\s*\/\s*video player|adobe (?:creative cloud video(?: player)?|video player)|音频\s*\/\s*视频播放器)$/i.test(title)) return '';
  if (/^(?:vimeo|behance|(?:vimeo\s+)?(?:video\s*)?player|untitled|unnamed|当前作品|未命名|无标题|视频播放器|(?:影片|视频|作品|video|clip|movie|master|playlist|index|file)(?:[\s_#-]*\d+)?)$/i.test(title)) return '';
  // Keep short numeric titles such as "1917" and "2001". Allow accented,
  // non-Latin and symbolic titles, and do not infer meaning from their script.
  const id = title.replace(/(?:[-_. ]+(?:\d{3,4}p|source|original|hd|sd))+$/i,'');
  if (/^(?:\d{5,}|[\da-f]{16,}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.test(id)) return '';
  return title;
}

const utf8 = new TextEncoder();
const graphemes = new Intl.Segmenter(undefined,{granularity:'grapheme'});
function filePart(title,byteLimit) {
  const safe = title.replace(/[\\/|]+/g,' - ').replace(/[<>:"?*\u0000-\u001f\u007f]/g,' ')
    .replace(/\s+/g,' ').trim().replace(/^[ .]+|[ .]+$/g,'');
  let part = '', bytes = 0;
  for (const {segment} of graphemes.segment(safe)) {
    bytes += utf8.encode(segment).length;
    if (bytes > byteLimit) break;
    part += segment;
  }
  return part.replace(/[ .]+$/,'');
}

export function videoFilename({filmTitle,pageTitle,filmIndex,filmCount,extension,height}) {
  const multiple = Number.isSafeInteger(filmCount) && filmCount > 1;
  const index = Number.isSafeInteger(filmIndex) && filmIndex >= 1 ? filmIndex : 1;
  const number = String(index).padStart(2,'0');
  const filmName = readableTitle(filmTitle), pageName = readableTitle(pageTitle);
  const film = filePart(filmName,multiple ? 99 : 180);
  const page = filePart(pageName,multiple ? 74 : 180);
  let stem;
  if (multiple) {
    const same = filmName.toLowerCase() === pageName.toLowerCase();
    stem = [page || '影片',number,...(film && !same ? [film] : [])].join(' - ');
  } else {
    stem = film || page || '影片 ' + number;
  }
  if (/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  const pixels = Number(height);
  const quality = Number.isSafeInteger(pixels) && pixels > 0 ? ' - ' + pixels + 'p' : '';
  const suffix = /^(?:mp4|m4v|webm|mov|ogv|ts)$/i.test(extension) ? extension.toLowerCase() : 'mp4';
  return stem + quality + '.' + suffix;
}
