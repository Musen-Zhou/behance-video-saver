// Assemble clear fragmented MP4 without decoding or re-encoding samples.
const encoder = new TextEncoder();
const decoder = new TextDecoder("latin1");
const u32Max = 0xffffffff;

function fail(reason) {
  throw new Error(`无法合并这组 MP4 分段（${reason}）。`);
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function boxes(bytes) {
  const list = [];
  const data = view(bytes);
  for (let start = 0; start < bytes.length;) {
    if (start + 8 > bytes.length) fail("盒头不完整");
    let size = data.getUint32(start);
    const type = decoder.decode(bytes.subarray(start + 4, start + 8));
    let header = 8;
    if (size === 1) {
      if (start + 16 > bytes.length) fail("64 位盒头不完整");
      size = Number(data.getBigUint64(start + 8));
      header = 16;
    } else if (size === 0) {
      size = bytes.length - start;
    }
    if (!Number.isSafeInteger(size) || size < header || size > bytes.length - start) {
      fail(`${type} 长度无效`);
    }
    const end = start + size;
    list.push({type, start, end, bytes: bytes.subarray(start, end), body: bytes.subarray(start + header, end)});
    start = end;
  }
  return list;
}

function one(list, type) {
  const matches = list.filter(box => box.type === type);
  if (matches.length !== 1) fail(`缺少或重复的 ${type}`);
  return matches[0];
}

function reject(list, types) {
  const match = list.find(box => types.includes(box.type));
  if (match) fail(`遇到不支持的 ${match.type}`);
}

function makeBox(type, parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 8);
  if (size > u32Max) fail("元数据过大");
  const bytes = new Uint8Array(size);
  view(bytes).setUint32(0, size);
  bytes.set(encoder.encode(type), 4);
  let offset = 8;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function version(box) {
  const number = box.body[0];
  if (number !== 0 && number !== 1) fail(`${box.type} 版本不支持`);
  return number;
}

function timedFields(box) {
  // mvhd/mdhd timescale or tkhd track ID, both after creation/modification times.
  return version(box) === 1 ? 20 : 12;
}

function inspectTrack(trak) {
  const children = boxes(trak.body);
  reject(children, ["tref"]);
  const tkhd = one(children, "tkhd");
  const media = boxes(one(children, "mdia").body);
  const mdhd = one(media, "mdhd");
  const hdlr = one(media, "hdlr");
  const kind = decoder.decode(hdlr.body.subarray(8, 12));
  const minf = boxes(one(media, "minf").body);
  const stbl = boxes(one(minf, "stbl").body);
  const stsd = one(stbl, "stsd");
  const entries = boxes(stsd.body.subarray(8));
  if (entries.length === 0 || entries.length !== view(stsd.body).getUint32(4)) fail("采样说明不完整");
  reject(entries, ["encv", "enca", "enct", "encs", "drms", "drmi"]);
  const id = view(tkhd.body).getUint32(timedFields(tkhd));
  const timescale = view(mdhd.body).getUint32(timedFields(mdhd));
  if (id === 0 || timescale === 0) fail("轨道时间基准或编号无效");
  return {kind, children, tkhd, mdhd, id, timescale};
}

function readMovie(init) {
  const top = boxes(init);
  reject(top, ["pssh", "moof", "mdat"]);
  const movie = boxes(one(top, "moov").body);
  reject(movie, ["pssh"]);
  return movie;
}

// Used by the downloaders to distinguish video-only, audio-only, and muxed init segments.
export function inspectInit(init) {
  const movie = readMovie(init);
  const tracks = movie.filter(box => box.type === "trak");
  if (!tracks.length) fail("没有媒体轨道");
  return tracks.map(trak => inspectTrack(trak).kind);
}

// A streaming init uses unknown durations. Saved files need the presentation
// end of each track, including composition offsets for reordered video frames.
export function makeDurationTracker(init) {
  const output = new Uint8Array(init);
  const movie = readMovie(output);
  const mvhd = one(movie, "mvhd");
  const movieScale = view(mvhd.body).getUint32(timedFields(mvhd));
  const tracks = new Map(movie.filter(box => box.type === "trak").map(trak => {
    const track = inspectTrack(trak);
    return [track.id, {...track, first: Infinity, end: 0}];
  }));
  const extendsMovie = boxes(one(movie, "mvex").body);
  const mehd = extendsMovie.find(box => box.type === "mehd");
  for (const trex of extendsMovie.filter(box => box.type === "trex")) {
    const data = view(trex.body);
    const track = tracks.get(data.getUint32(4));
    if (track) track.defaultDuration = data.getUint32(12);
  }

  function add(bytes) {
    for (const moof of boxes(bytes).filter(box => box.type === "moof")) {
      for (const traf of boxes(moof.body).filter(box => box.type === "traf")) {
        const children = boxes(traf.body);
        const header = view(one(children, "tfhd").body);
        const flags = header.getUint32(0) & 0xffffff;
        const track = tracks.get(header.getUint32(4));
        if (!track) fail("分段的轨道编号不符");
        const offset = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
        const fallback = flags & 8 ? header.getUint32(offset) : track.defaultDuration;
        const tfdt = one(children, "tfdt");
        const tfdtData = view(tfdt.body);
        let decodeTime = version(tfdt) ? Number(tfdtData.getBigUint64(4)) : tfdtData.getUint32(4);
        track.base ??= decodeTime;
        const elapsed = decodeTime - track.base;
        if (!Number.isSafeInteger(decodeTime) || elapsed < 0) fail("分段时间戳无效");
        if (version(tfdt)) tfdtData.setBigUint64(4, BigInt(elapsed));
        else tfdtData.setUint32(4, elapsed);
        for (const run of children.filter(box => box.type === "trun")) {
          const data = view(run.body);
          const fields = data.getUint32(0) & 0xffffff;
          const count = data.getUint32(4);
          let cursor = 8 + (fields & 1 ? 4 : 0) + (fields & 4 ? 4 : 0);
          const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter(mask => fields & mask).length;
          if (cursor + count * stride !== run.body.length) fail("采样时间表不完整");
          if (!stride) {
            if (!fallback) fail("缺少采样时长");
            if (count) track.first = Math.min(track.first, decodeTime);
            decodeTime += count * fallback;
            track.end = Math.max(track.end, decodeTime);
            continue;
          }
          const signed = version(run) === 1;
          for (let i = 0; i < count; i++, cursor += stride) {
            const duration = fields & 0x100 ? data.getUint32(cursor) : fallback;
            if (!duration) fail("缺少采样时长");
            let composition = 0;
            if (fields & 0x800) {
              const position = cursor + stride - 4;
              composition = signed ? data.getInt32(position) : data.getUint32(position);
            }
            track.first = Math.min(track.first, decodeTime + composition);
            decodeTime += duration;
            track.end = Math.max(track.end, decodeTime + composition);
          }
        }
      }
    }
  }

  function setDuration(box, offset, duration) {
    if (!Number.isSafeInteger(duration) || duration <= 0) fail("轨道时长无效");
    if (version(box)) view(box.body).setBigUint64(offset, BigInt(duration));
    else {
      if (duration >= u32Max) fail("轨道时长超过上限");
      view(box.body).setUint32(offset, duration);
    }
  }

  function finish() {
    const startSeconds = Math.min(...[...tracks.values()].map(track => track.first / track.timescale));
    let movieEnd = 0;
    for (const track of tracks.values()) {
      const span = track.end - track.first;
      const delay = Math.round((track.first / track.timescale - startSeconds) * movieScale);
      const editSpan = Math.round(span * movieScale / track.timescale);
      const movieTicks = delay + editSpan;
      setDuration(track.mdhd, timedFields(track.mdhd) + 4, span);
      setDuration(track.tkhd, timedFields(track.tkhd) + 8, movieTicks);
      // Remove decoder preroll and retain any offset between picture and sound.
      const mediaStart = track.first - track.base;
      if (mediaStart < 0 || mediaStart > 0x7fffffff) fail("轨道起始时间无效");
      if (delay || mediaStart) {
        const edit = new Uint8Array(delay ? 32 : 20);
        const data = view(edit);
        data.setUint32(4, delay ? 2 : 1);
        let cursor = 8;
        if (delay) {
          data.setUint32(cursor, delay);
          data.setInt32(cursor + 4, -1);
          data.setUint32(cursor + 8, 0x10000);
          cursor += 12;
        }
        data.setUint32(cursor, editSpan);
        data.setInt32(cursor + 4, mediaStart);
        data.setUint32(cursor + 8, 0x10000);
        track.edit = makeBox("edts", [makeBox("elst", [edit])]);
      }
      movieEnd = Math.max(movieEnd, movieTicks);
    }
    setDuration(mvhd, timedFields(mvhd) + 4, movieEnd);
    if (mehd) setDuration(mehd, 4, movieEnd);
    const movieParts = movie.map(box => {
      if (box.type !== "trak") return box.bytes;
      const track = tracks.get(inspectTrack(box).id);
      if (!track.edit) return box.bytes;
      reject(track.children, ["edts"]);
      return makeBox("trak", track.children.flatMap(child =>
        child.type === "tkhd" ? [child.bytes, track.edit] : [child.bytes]));
    });
    const top = boxes(output);
    const parts = top.map(box => box.type === "moov" ? makeBox("moov", movieParts) : box.bytes);
    const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let cursor = 0;
    for (const part of parts) {
      result.set(part, cursor);
      cursor += part.length;
    }
    return result;
  }
  return {add, finish};
}

function normalizeDuration(body, offset, wide, fromScale, toScale) {
  const data = view(body);
  const max = wide ? 0xffffffffffffffffn : 0xffffffffn;
  const value = wide ? data.getBigUint64(offset) : BigInt(data.getUint32(offset));
  if (value === 0n || value === max) return;
  const divisor = BigInt(fromScale);
  const result = (value * BigInt(toScale) + divisor / 2n) / divisor;
  if (result >= max) fail("轨道时长溢出");
  if (wide) data.setBigUint64(offset, result);
  else data.setUint32(offset, Number(result));
}

function prepareTrack(init, kind, newId, targetMovieScale) {
  // Copy the small init only. All edits below affect these private bytes.
  const movie = readMovie(new Uint8Array(init));
  const mvhd = one(movie, "mvhd");
  const movieScale = view(mvhd.body).getUint32(timedFields(mvhd));
  if (!movieScale) fail("电影时间基准无效");
  const trak = one(movie, "trak");
  const track = inspectTrack(trak);
  if (track.kind !== kind) fail("轨道类型与播放列表不符");
  const trex = one(boxes(one(movie, "mvex").body), "trex");
  if (view(trex.body).getUint32(4) !== track.id) fail("默认轨道编号不符");
  view(trex.body).setUint32(4, newId);
  view(track.tkhd.body).setUint32(timedFields(track.tkhd), newId);
  if (targetMovieScale && targetMovieScale !== movieScale) {
    const wide = version(track.tkhd) === 1;
    normalizeDuration(track.tkhd.body, timedFields(track.tkhd) + 8, wide, movieScale, targetMovieScale);
    const edts = track.children.find(box => box.type === "edts");
    if (edts) {
      const elst = one(boxes(edts.body), "elst");
      const wideEdit = version(elst) === 1;
      const count = view(elst.body).getUint32(4);
      const stride = wideEdit ? 20 : 12;
      if (8 + count * stride !== elst.body.length) fail("剪辑列表长度无效");
      for (let i = 0; i < count; i++) {
        normalizeDuration(elst.body, 8 + i * stride, wideEdit, movieScale, targetMovieScale);
      }
    }
  }
  return {mvhd, movieScale, trak, trex, oldId: track.id, newId, timescale: track.timescale};
}

function readRun(trun, sampleSize, relativeStart) {
  const data = view(trun.body);
  const flags = data.getUint32(0) & 0xffffff;
  const count = data.getUint32(4);
  if (!count) fail("空采样分段");
  let cursor = 8;
  if (flags & 1) {
    relativeStart = data.getInt32(cursor);
    cursor += 4;
  }
  if (flags & 4) cursor += 4;
  const fieldFlags = [0x100, 0x200, 0x400, 0x800];
  const stride = 4 * fieldFlags.filter(flag => flags & flag).length;
  if (relativeStart === undefined || cursor + count * stride !== trun.body.length) fail("采样偏移或索引无效");
  let size = 0;
  if (flags & 0x200) {
    const firstSize = cursor + (flags & 0x100 ? 4 : 0);
    for (let i = 0; i < count; i++) size += data.getUint32(firstSize + i * stride);
  } else {
    if (!sampleSize) fail("缺少采样长度");
    size = count * sampleSize;
  }
  if (!Number.isSafeInteger(size)) fail("分段长度溢出");
  return {start: relativeStart, end: relativeStart + size};
}

function clearTraf(traf) {
  reject(traf, ["senc", "saio", "saiz", "uuid"]);
  if (traf.some(box => ["sbgp", "sgpd"].includes(box.type) && decoder.decode(box.body.subarray(4, 8)) === "seig")) {
    fail("加密采样分组");
  }
  const tfhd = one(traf, "tfhd");
  if (view(tfhd.body).getUint32(0) & 1) fail("不支持绝对数据偏移");
  return tfhd;
}

// A complete muxed fragment can be appended verbatim when its references move
// with the moof. A size-zero mdat must be closed before appending another segment.
export function validateStandaloneFragment(bytes) {
  const top = boxes(bytes);
  reject(top, ["moov", "pssh", "mfra"]);
  let result = bytes;
  let seenFragment = false;
  let seenData = false;
  for (const box of top) {
    if (box.type === "moof") {
      if (seenFragment && !seenData) fail("分段缺少 mdat");
      const trafs = boxes(box.body).filter(item => item.type === "traf");
      if (!trafs.length) fail("分段没有轨道");
      for (const traf of trafs) clearTraf(boxes(traf.body));
      seenFragment = true;
      seenData = false;
    }
    if (box.type === "mdat") {
      if (!seenFragment || !box.body.length) fail("媒体分段不完整");
      seenData = true;
    }
    if (view(box.bytes).getUint32(0) === 0) {
      if (box.bytes.length > u32Max) fail("分段过大");
      result = new Uint8Array(bytes);
      view(result).setUint32(box.start, box.bytes.length);
    }
  }
  if (!seenData) fail("分段缺少可用的媒体数据");
  return result;
}

function fragmentParts(segment, track) {
  const top = boxes(segment);
  reject(top, ["moov", "pssh"]);
  const result = [];
  let foundMedia = false;
  for (let index = 0; index < top.length; index++) {
    const source = top[index];
    if (source.type !== "moof") {
      if (source.type === "mdat" && !foundMedia) fail("缺少 moof");
      continue;
    }
    const header = new Uint8Array(source.bytes);
    const moof = boxes(boxes(header)[0].body);
    const mfhd = one(moof, "mfhd");
    const traf = boxes(one(moof, "traf").body);
    const tfhd = clearTraf(traf);
    const fields = view(tfhd.body);
    const flags = fields.getUint32(0) & 0xffffff;
    if (fields.getUint32(4) !== track.oldId) fail("分段属于其他轨道");
    fields.setUint32(4, track.newId);
    // First (and here, only) traf has an implicit moof base when no explicit base is given.
    fields.setUint32(0, fields.getUint32(0) | 0x020000);
    const tfdt = one(traf, "tfdt");
    const timeData = view(tfdt.body);
    const ticks = version(tfdt) ? timeData.getBigUint64(4) : BigInt(timeData.getUint32(4));
    const sizeOffset = 8 + (flags & 2 ? 4 : 0) + (flags & 8 ? 4 : 0);
    const sampleSize = flags & 0x10 ? fields.getUint32(sizeOffset) : view(track.trex.body).getUint32(16);
    const runs = traf.filter(box => box.type === "trun");
    if (!runs.length) fail("分段没有采样索引");
    let next = index + 1;
    while (next < top.length && top[next].type !== "moof") next++;
    const following = top.slice(index + 1, next);
    const media = following.filter(box => box.type === "mdat");
    if (!media.length) fail("分段缺少 mdat");
    foundMedia = true;
    let previousEnd;
    for (const run of runs) {
      const range = readRun(run, sampleSize, previousEnd);
      if (!media.some(box => range.start >= box.end - box.body.length - source.start && range.end <= box.end - source.start)) {
        fail("索引超出媒体分段");
      }
      previousEnd = range.end;
    }
    const parts = [header];
    // Retain padding between moof and mdat so all moof-relative trun offsets stay valid.
    // Drop stale sidx/mfra and other trailing per-input indexes outside the media range.
    const last = media[media.length - 1];
    for (const box of following) {
      if (box.start > last.start) break;
      if (!["mdat", "free", "skip", "emsg", "prft"].includes(box.type)) fail(`分段中夹有 ${box.type}`);
      if (view(box.bytes).getUint32(0) === 0) {
        if (box.bytes.length > u32Max) fail("分段过大");
        const fixedHeader = new Uint8Array(box.bytes.subarray(0, 8));
        view(fixedHeader).setUint32(0, box.bytes.length);
        parts.push(fixedHeader, box.body);
      } else {
        parts.push(box.bytes);
      }
    }
    result.push({ticks, scale: BigInt(track.timescale), mfhd, parts});
    index = next - 1;
  }
  if (!result.length) fail("没有可合并的媒体分段");
  return result;
}

function orderedFragments(segments, track) {
  const items = segments.flatMap(segment => fragmentParts(segment, track));
  if (!items.length) fail("轨道没有分段");
  for (let i = 1; i < items.length; i++) {
    if (items[i].ticks <= items[i - 1].ticks) fail("轨道时间戳没有递增");
  }
  return items;
}

export function muxTracks(videoInit, audioInit, videoFragments, audioFragments) {
  const video = prepareTrack(videoInit, "vide", 1);
  const audio = prepareTrack(audioInit, "soun", 2, video.movieScale);
  view(video.mvhd.body).setUint32(video.mvhd.body.length - 4, 3); // next_track_ID
  const header = makeBox("ftyp", [encoder.encode("iso6"), new Uint8Array(4), encoder.encode("isomiso6mp41")]);
  const mvex = makeBox("mvex", [video.trex.bytes, audio.trex.bytes]);
  const moov = makeBox("moov", [video.mvhd.bytes, video.trak.bytes, audio.trak.bytes, mvex]);
  const chunks = [...orderedFragments(videoFragments, video), ...orderedFragments(audioFragments, audio)];
  chunks.sort((a, b) => {
    const delta = a.ticks * b.scale - b.ticks * a.scale;
    return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  });
  const parts = [header, moov];
  chunks.forEach((chunk, index) => {
    view(chunk.mfhd.body).setUint32(4, index + 1);
    for (const part of chunk.parts) parts.push(part);
  });
  return new Blob(parts, {type: "video/mp4"});
}
