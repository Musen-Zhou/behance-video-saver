import { inspectInit, muxTracks, validateStandaloneFragment } from './mux.js';

const MAX_BYTES = 384 * 1024 * 1024;
const MANIFEST_LIMIT = 12 * 1024 * 1024;
const INIT_LIMIT = 4 * 1024 * 1024;
const TOO_LARGE = '视频超过本地合并的 384 MiB 上限，请选择较低清晰度。';

function httpURL(value, base) {
  const url = new URL(value, base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('清单包含不支持的媒体地址。');
  }
  return url.href;
}

function protectedMedia(object) {
  return ['drm', 'encrypted', 'is_encrypted', 'content_protection', 'key_systems'].some(key => {
    const value = object?.[key];
    if (!value || value === 'none' || value === 'false') return false;
    return typeof value !== 'object' || Object.keys(value).length > 0;
  });
}

function supportedTrack(track, type) {
  return track && (!track.mime_type || track.mime_type.toLowerCase().split(';')[0] === type + '/mp4')
    && !protectedMedia(track) && Array.isArray(track.segments) && track.segments.length > 0;
}

function rankVideo(a, b) {
  return (Number(b.height) || 0) - (Number(a.height) || 0)
    || Number(/^avc/i.test(b.codecs)) - Number(/^avc/i.test(a.codecs))
    || (b.bitrate || 0) - (a.bitrate || 0);
}

function rankAudio(a, b) {
  return Number(Boolean(b.audio_primary)) - Number(Boolean(a.audio_primary))
    || Number(/^mp4a/i.test(b.codecs)) - Number(/^mp4a/i.test(a.codecs))
    || (b.bitrate || 0) - (a.bitrate || 0);
}

function parseRange(value) {
  if (value == null || value === '') return null;
  let pair;
  if (typeof value === 'string') pair = /^(?:bytes=)?(\d+)-(\d+)$/i.exec(value)?.slice(1);
  else if (Array.isArray(value)) pair = value;
  else if (typeof value === 'object') pair = [value.start, value.end];
  if (!pair || pair.length !== 2 || pair.some(v => v == null || !/^\d+$/.test(String(v)))) {
    throw new Error('媒体清单的字节范围无效。');
  }
  const [start, end] = pair.map(Number);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new Error('媒体清单的字节范围无效。');
  }
  return {start, end};
}

async function readBytes(response, cap, account, error) {
  const headerSize = Number(response.headers.get('Content-Length')) || 0;
  if (headerSize > cap) {
    await response.body?.cancel();
    throw new Error(error);
  }
  if (!response.body) throw new Error('服务器返回了空的媒体数据。');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > cap) throw new Error(error);
      account?.(value.byteLength);
      chunks.push(value);
    }
  } catch (cause) {
    await reader.cancel().catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function request(url, options, range) {
  const headers = range ? {Range: `bytes=${range.start}-${range.end}`} : {};
  const response = await options.fetchResource(url, {signal: options.signal, headers});
  if (!response.ok) throw new Error(`媒体服务器返回 HTTP ${response.status}，请刷新作品页后重新读取。`);
  if (range) {
    const match = /^bytes\s+(\d+)-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get('Content-Range') || '');
    if (response.status !== 206 || !match || Number(match[1]) !== range.start || Number(match[2]) !== range.end) {
      await response.body?.cancel();
      throw new Error('服务器没有返回请求的字节范围。');
    }
  }
  return response;
}

function segmentSpec(segment, base) {
  const item = typeof segment === 'string' ? {url: segment} : segment;
  if (!item || typeof item.url !== 'string' || !item.url || protectedMedia(item)) {
    throw new Error('视频分段地址缺失或已加密。');
  }
  const url = httpURL(item.url, base);
  const range = parseRange(item.byte_range ?? item.byterange ?? item.range);
  const declared = Number(item.size);
  const query = new URL(url).searchParams.get('range');
  const queryRange = query && /^\d+-\d+$/.test(query) ? parseRange(query) : null;
  const effective = range || queryRange;
  const rangeSize = effective ? effective.end - effective.start + 1 : 0;
  if (declared > 0 && rangeSize && declared !== rangeSize) throw new Error('清单的分段长度不一致。');
  return {url, range, size: rangeSize || (Number.isSafeInteger(declared) && declared > 0 ? declared : 0)};
}

async function loadSegment(spec, options, limit = MAX_BYTES) {
  const cap = Math.min(limit, MAX_BYTES - options.state.bytes, spec.size || Infinity);
  if (spec.size > cap) throw new Error(TOO_LARGE);
  const response = await request(spec.url, options, spec.range);
  const bytes = await readBytes(response, cap, options.account, spec.size && cap === spec.size
    ? '服务器返回的分段长度与清单不符。' : TOO_LARGE);
  if (!bytes.length || (spec.size && bytes.length !== spec.size)) throw new Error('媒体分段下载不完整。');
  return bytes;
}

function initBase64(text) {
  if (text.length > Math.ceil(INIT_LIMIT / 3) * 4) throw new Error('初始化分段过大。');
  let raw;
  try {
    raw = atob(text);
  } catch {
    throw new Error('无法读取媒体初始化分段。');
  }
  return Uint8Array.from(raw, char => char.charCodeAt(0));
}

async function initTrack(track, base, options) {
  const trackBase = track.base_url ? httpURL(track.base_url, base) : base;
  let init;
  const inline = track.init_segment;
  // Older playlists inline Base64. Newer ones can point to a byte range on the media URL.
  if (typeof inline === 'string' && inline && !/^(?:https?:|\.{1,2}\/|\/)/i.test(inline)
      && !/[?&]/.test(inline) && /^[A-Za-z\d+/=\s]+$/.test(inline)) {
    init = initBase64(inline);
    options.account(init.length);
  } else {
    const reference = track.init_segment_url || inline;
    const spec = segmentSpec(reference, trackBase);
    if (!spec.range && track.init_segment_range) {
      spec.range = parseRange(track.init_segment_range);
      spec.size = spec.range.end - spec.range.start + 1;
    }
    init = await loadSegment(spec, options, INIT_LIMIT);
  }
  return {init, handlers: inspectInit(init), specs: track.segments.map(segment => segmentSpec(segment, trackBase))};
}

async function readPlaylist(url, options) {
  const response = await request(httpURL(url), options);
  const buffer = await readBytes(response, MANIFEST_LIMIT, null, '视频清单过大。');
  const text = new TextDecoder().decode(buffer).trimStart();
  if (text.startsWith('<')) throw new Error('此 DASH 地址使用 XML 清单或返回了网页，请选择 HLS 或完整视频。');
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error('无法读取 Vimeo 的视频清单，请重新播放后再次读取。');
  }
  if (manifest?.live === true || manifest?.is_live === true || manifest?.type === 'dynamic' || protectedMedia(manifest)) {
    throw new Error('此清单是直播或受保护的视频。');
  }
  if (!Array.isArray(manifest?.video)) throw new Error('此地址未提供 Vimeo 点播视频轨道。');
  const finalURL = response.url || url;
  return {manifest, base: manifest.base_url ? httpURL(manifest.base_url, finalURL) : finalURL};
}

export async function saveDash(url, {progress, signal, fetchResource = fetch, maxHeight} = {}) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  signal?.addEventListener('abort', onAbort, {once: true});
  const state = {bytes: 0, completed: 0, total: 0};
  const options = {signal: controller.signal, fetchResource, state, account(count) {
    if (state.bytes + count > MAX_BYTES) throw new Error(TOO_LARGE);
    state.bytes += count;
  }};
  try {
    const {manifest, base} = await readPlaylist(url, options);
    const videos = manifest.video.filter(track => supportedTrack(track, 'video'));
    const cap = Number(maxHeight) || Infinity;
    const video = videos.filter(track => cap === Infinity ||
      (Number(track.height) > 0 && Number(track.height) <= cap)).sort(rankVideo)[0];
    if (!video) throw new Error('清单中没有符合所选清晰度的明文 MP4 视频。');
    const videoData = await initTrack(video, base, options);
    if (!videoData.handlers.includes('vide')) throw new Error('选中的媒体缺少视频轨道。');
    let audioData;
    if (!videoData.handlers.includes('soun') && manifest.audio?.length) {
      const audio = manifest.audio.filter(track => supportedTrack(track, 'audio')).sort(rankAudio)[0];
      if (!audio) throw new Error('此视频的独立音轨格式不受支持。');
      audioData = await initTrack(audio, base, options);
      if (!audioData.handlers.includes('soun')) throw new Error('选中的声音分段缺少音轨。');
    }
    const tracks = audioData ? [videoData, audioData] : [videoData];
    const jobs = [];
    let expected = state.bytes;
    for (const track of tracks) {
      track.parts = new Array(track.specs.length);
      for (let index = 0; index < track.specs.length; index++) {
        jobs.push({track, index});
        expected += track.specs[index].size;
      }
    }
    if (expected > MAX_BYTES) throw new Error(TOO_LARGE);
    state.total = jobs.length;
    progress?.({...state});
    let next = 0;
    async function worker() {
      while (next < jobs.length) {
        const {track, index} = jobs[next++];
        const part = await loadSegment(track.specs[index], options);
        track.parts[index] = audioData ? part : validateStandaloneFragment(part);
        state.completed++;
        progress?.({...state});
      }
    }
    await Promise.all(Array.from({length: Math.min(3, jobs.length)}, worker));
    const blob = audioData ? muxTracks(videoData.init, audioData.init, videoData.parts, audioData.parts)
      : new Blob([videoData.init, ...videoData.parts], {type: 'video/mp4'});
    return {blob, extension: 'mp4', height: Number(video.height) || null,
      hasAudio: Boolean(audioData || videoData.handlers.includes('soun'))};
  } finally {
    controller.abort();
    signal?.removeEventListener('abort', onAbort);
  }
}
