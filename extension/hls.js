import { remuxTransportStream } from "./ts-mp4.js";
import { inspectInit, muxTracks, validateStandaloneFragment } from "./mux.js";

const MAX_BYTES = 384 * 1024 * 1024;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MAX_SEGMENTS = 10000;
const attributes = (line) => Object.fromEntries(
  Array.from(line.slice(line.indexOf(":") + 1).matchAll(/(?:^|,)([\w-]+)=("[^"]*"|[^,]*)/g),
    ([, key, value]) => [key, value.startsWith('"') ? value.slice(1, -1) : value])
);

function reference(value, base) {
  const url = new URL(value, base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw Error("播放清单里有不支持的媒体地址。");
  }
  const target = { url: url.href };
  // Standard URI resolution comes first. Some signed CDNs expect a parent's
  // query on relative children. Retry only a same-origin unsigned relative URI.
  if (base && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(value) && !value.includes("?")) {
    const parent = new URL(base);
    if (parent.search && parent.origin === url.origin) {
      url.search = parent.search;
      if (url.href !== target.url) target.fallback = url.href;
    }
  }
  return target;
}

function byteRange(text, target, previous) {
  const match = /^(\d+)(?:@(\d+))?$/.exec(text);
  if (!match) throw Error("视频字节范围格式无效。");
  const length = Number(match[1]);
  const start = match[2] !== undefined ? Number(match[2]) :
    previous?.url === target.url && previous.range ? previous.range.end + 1 : NaN;
  const end = start + length - 1;
  if (length < 1 || start < 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw Error("视频字节范围缺少有效的起点或长度。");
  }
  return { start, end };
}

function parsePlaylist(text, base, inherited = {}) {
  const lines = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw Error("此地址没有返回 HLS 视频清单。请重新播放并读取视频。");
  const variables = Object.create(null);
  const resolve = value => reference(value.replace(/\{\$([\w-]+)\}/g, (_, name) => {
    if (variables[name] === undefined) throw Error("清单引用了无法解析的变量。");
    return variables[name];
  }), base);
  const variants = [], audio = [], segments = [];
  const independentSegments = lines.includes("#EXT-X-INDEPENDENT-SEGMENTS");
  let nextVariant, nextRange, nextSegment = false, map = null, ended = false;
  for (const line of lines.slice(1)) {
    if (line.startsWith("#EXT-X-DEFINE:")) {
      const def = attributes(line);
      if (def.IMPORT && Object.hasOwn(inherited, def.IMPORT)) variables[def.IMPORT] = inherited[def.IMPORT];
      if (def.NAME && def.VALUE !== undefined) variables[def.NAME] = def.VALUE;
      if (def.QUERYPARAM) {
        const value = new URL(base).searchParams.get(def.QUERYPARAM);
        if (value !== null) variables[def.QUERYPARAM] = value;
      }
    } else if (/^#EXT-X-(?:SESSION-)?KEY:/.test(line)) {
      if (attributes(line).METHOD !== "NONE") throw Error("此 HLS 清单使用加密，无法保存。");
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const item = attributes(line);
      if (item.TYPE === "AUDIO") audio.push({ ...item, target: item.URI ? resolve(item.URI) : null });
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      nextVariant = attributes(line);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const item = attributes(line);
      if (!item.URI) throw Error("HLS 初始化片段缺少地址。");
      const inlineMap = /^data:(?:video\/mp4|audio\/mp4|application\/octet-stream);base64,([a-z\d+/=]+)$/i.exec(item.URI);
      const target = inlineMap ? { inline: inlineMap[1] } : resolve(item.URI);
      if (inlineMap && item.BYTERANGE) throw Error("内嵌初始化片段使用了不支持的字节范围。");
      if (item.BYTERANGE) target.range = byteRange(item.BYTERANGE, target, map);
      if (segments.length && JSON.stringify(target) !== JSON.stringify(map)) {
        throw Error("视频中途更换了初始化片段，此版本无法合并。");
      }
      map = target;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      nextRange = line.slice(line.indexOf(":") + 1);
    } else if (line.startsWith("#EXTINF:")) {
      nextSegment = true;
    } else if (line === "#EXT-X-ENDLIST") {
      ended = true;
    } else if (line === "#EXT-X-DISCONTINUITY" && segments.length) {
      throw Error("视频包含不连续的时间线，此版本无法合并。");
    } else if (line === "#EXT-X-GAP" || line === "#EXT-X-I-FRAMES-ONLY" || line.startsWith("#EXT-X-SKIP:")) {
      throw Error("此清单缺少完整的视频片段。");
    } else if (!line.startsWith("#")) {
      const target = resolve(line);
      if (nextVariant) {
        variants.push({ ...nextVariant, target });
        nextVariant = null;
      } else if (nextSegment) {
        if (nextRange) target.range = byteRange(nextRange, target, segments.at(-1));
        segments.push(target);
        if (segments.length > MAX_SEGMENTS) throw Error("此视频的分段数量超出限制。");
        nextSegment = false;
        nextRange = null;
      } else {
        throw Error("清单包含无法识别的片段。");
      }
    }
  }
  if (nextVariant || nextSegment || nextRange) throw Error("播放清单不完整，请重新读取。");
  if (variants.length && !segments.length) return { variants, audio, variables, independentSegments };
  if (!ended) throw Error("此清单为直播或尚未结束，无法保存为完整视频。");
  if (!segments.length || variants.length) throw Error("清单中没有可保存的视频片段。");
  return { map, segments, independentSegments };
}

function selectVariant(variants, maxHeight) {
  const choices = variants.map(v => ({
    ...v, height: Number(v.RESOLUTION?.split("x")[1]) || 0,
    bitrate: Number(v["AVERAGE-BANDWIDTH"] || v.BANDWIDTH) || 0
  })).filter(v => v.height || !v.CODECS || /(?:avc[13]|he[1v]|hvc|vp0?[89]|av01|dv[hav]|mp4v|theora|vvc)/i.test(v.CODECS));
  if (!choices.length) throw Error("这个清单仅包含音频。请在作品页读取主视频。");
  choices.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
  const choice = choices.find(v => v.height <= maxHeight);
  if (!choice) throw Error(`清单中没有 ${maxHeight}p 或更低清晰度的视频，请选择更高的上限。`);
  return choice;
}

async function readBytes(response, limit, onBytes, signal) {
  const declared = Number(response.headers.get("content-length"));
  if (declared > limit) {
    await response.body?.cancel();
    throw Error("视频或播放清单过大，超过此版本的内存限制。");
  }
  if (!response.body) throw Error("服务器返回了空内容。");
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw Error("视频或播放清单过大，超过此版本的内存限制。");
      onBytes(value.byteLength);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!length) throw Error("服务器返回了空片段，请刷新作品页再试。");
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function getResource(target, signal, fetchResource) {
  const options = { signal, credentials: "omit" };
  if (target.range) options.headers = { Range: `bytes=${target.range.start}-${target.range.end}` };
  let url = target.url;
  let response = await fetchResource(url, options);
  if ([401, 403, 404].includes(response.status) && target.fallback) {
    await response.body?.cancel();
    url = target.fallback;
    response = await fetchResource(url, options);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(`服务器返回 HTTP ${response.status}，请刷新作品页、播放视频后重新读取。`);
  }
  if (target.range) {
    const range = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get("content-range") || "");
    if (response.status !== 206 || !range || +range[1] !== target.range.start || +range[2] !== target.range.end) {
      await response.body?.cancel();
      throw Error("服务器没有按请求返回对应的字节范围，无法安全合并视频。");
    }
  }
  return { response, base: response.url || url };
}

/** Save a finite HLS playlist as a local MP4. */
export async function saveHls(url, { progress = () => {}, signal, fetchResource = fetch, maxHeight = Infinity } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const active = controller.signal;
  const playlist = async (target, inherited) => {
    const { response, base } = await getResource(target, active, fetchResource);
    const bytes = await readBytes(response, MAX_PLAYLIST_BYTES, () => {}, active);
    return parsePlaylist(new TextDecoder().decode(bytes), base, inherited);
  };
  try {
    let video = await playlist(reference(url));
    let independentSegments = video.independentSegments;
    let audioSource = null, height = null;
    for (let depth = 0; video.variants; depth++) {
      if (depth >= 3) throw Error("播放清单嵌套过深。");
      const variant = selectVariant(video.variants, maxHeight);
      height = variant.height || height;
      if (variant.AUDIO) {
        const group = video.audio.filter(a => a["GROUP-ID"] === variant.AUDIO);
        if (!group.length) throw Error("播放清单里的音轨不可用，请重新读取。");
        const choice = group.find(a => a.DEFAULT === "YES") || group.find(a => a.AUTOSELECT === "YES") || group[0];
        audioSource = choice.target ? { target: choice.target, variables: video.variables } : null;
      }
      video = await playlist(variant.target, video.variables);
      independentSegments ||= video.independentSegments;
    }
    if (Number.isFinite(maxHeight) && !height) {
      throw Error("清单没有标明分辨率，无法确认符合所选上限。请选择最高画质或读取主播放清单。");
    }
    const audio = audioSource && await playlist(audioSource.target, audioSource.variables);
    if (audio && (!video.map || !audio.map || audio.variants)) {
      throw Error("此视频使用单独的音轨，目前仅支持合并 fMP4 分轨。");
    }
    const tracks = [video, audio].filter(Boolean).map(plan => ({
      plan, init: null, parts: new Array(plan.segments.length)
    }));
    const jobs = [];
    for (const track of tracks) {
      if (track.plan.map) jobs.push({ target: track.plan.map, track, index: -1 });
      track.plan.segments.forEach((target, index) => jobs.push({ target, track, index }));
    }
    if (jobs.length > MAX_SEGMENTS) throw Error("此视频的分段数量超出限制。");
    let next = 0, completed = 0, bytes = 0;
    const report = () => progress({ completed, total: jobs.length, bytes });
    const account = size => {
      bytes += size;
      if (bytes > MAX_BYTES) throw Error("此视频超过 384 MiB，已停止下载以避免耗尽内存。");
    };
    report();
    async function worker() {
      while (next < jobs.length) {
        active.throwIfAborted();
        const { target, track, index } = jobs[next++];
        let data;
        if (target.inline) {
          data = Uint8Array.from(atob(target.inline), c => c.charCodeAt(0));
          account(data.length);
        } else {
          const { response } = await getResource(target, active, fetchResource);
          const length = target.range && target.range.end - target.range.start + 1;
          data = await readBytes(response, Math.min(length ?? MAX_BYTES, MAX_BYTES), account, active);
          if (length && data.length !== length) throw Error("服务器只返回了部分片段，请重新读取视频。");
        }
        if (index < 0) track.init = data;
        else track.parts[index] = data;
        completed++;
        report();
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
    active.throwIfAborted();
    const [v, a] = tracks;
    if (a) return { blob: muxTracks(v.init, a.init, v.parts, a.parts), extension: "mp4", height, hasAudio: true };
    if (v.init) {
      const kinds = inspectInit(v.init);
      if (!kinds.includes("vide")) throw Error("当前清单只包含音频。请从作品页读取主播放清单。");
      const fragments = v.parts.map(validateStandaloneFragment);
      return { blob: new Blob([v.init, ...fragments], { type: "video/mp4" }), extension: "mp4", height, hasAudio: kinds.includes("soun") };
    }
    const onRemux = ({ completed, total }) => progress({ phase: "remux", completed, total, bytes });
    onRemux({ completed: 0, total: v.parts.length });
    try {
      const { blob, hasAudio } = await remuxTransportStream(v.parts, {
        signal: active, progress: onRemux, independentSegments
      });
      active.throwIfAborted();
      return { blob, extension: "mp4", height, hasAudio };
    } catch (cause) {
      active.throwIfAborted();
      if (cause?.code === "TS_REMUX_FAILED" || cause?.code === "TS_CODEC_UNSUPPORTED") throw cause;
      const error = new Error("此 HLS 流无法转换为 MP4。", { cause });
      error.code = "TS_REMUX_FAILED";
      throw error;
    }
  } finally {
    controller.abort();
    signal?.removeEventListener("abort", abort);
  }
}
