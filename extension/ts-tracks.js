const PACKET_SIZE = 188;

function invalid() {
  throw Object.assign(new Error("视频分段不完整，无法读取 MPEG-TS 的音视频轨。"), { code: "TS_REMUX_FAILED" });
}

function unsupported() {
  throw Object.assign(new Error("此分段视频的编码或音轨组合暂不支持转成 MP4。"), { code: "TS_CODEC_UNSUPPORTED" });
}

// PSI sections can span packets. A new payload starts with the byte count
// needed to finish the preceding section, followed by one or more sections.
function sectionReader(accept) {
  const buffer = new Uint8Array(1024);
  let used = 0;
  function append(bytes, allowNew) {
    let pos = 0;
    while (pos < bytes.length && (used || allowNew)) {
      if (!used && bytes[pos] === 0xff) return;
      const size = used < 3 ? 3 : 3 + ((buffer[1] & 15) << 8 | buffer[2]);
      if (size > buffer.length || size < used || (used >= 3 && size < 12)) invalid();
      const end = Math.min(bytes.length, pos + size - used);
      buffer.set(bytes.subarray(pos, end), used);
      used += end - pos;
      pos = end;
      if (used === size && size > 3) {
        accept(buffer.subarray(0, size));
        used = 0;
      }
    }
  }
  return (bytes, start) => {
    if (!start) return append(bytes, false);
    const next = 1 + bytes[0];
    if (next > bytes.length) invalid();
    append(bytes.subarray(1, next), false);
    if (used) invalid();
    append(bytes.subarray(next), true);
  };
}

const uint16 = (data, pos) => (data[pos] << 8) | data[pos + 1];

function readDescriptors(data, start, end) {
  const tags = [];
  while (start < end) {
    if (start + 2 > end) invalid();
    tags.push(data[start]);
    start += 2 + data[start + 1];
    if (start > end) invalid();
  }
  return tags;
}

export function inspectTransportTracks(parts) {
  let program, mapPid, videoPid, audioPid;
  const pat = sectionReader(data => {
    if (data[0] !== 0 || !(data[1] & 0x80)) invalid();
    if (!(data[5] & 1)) return;
    if (data[6] || data[7]) unsupported();
    const end = data.length - 4; // MPEG-2 CRC
    if ((end - 8) % 4) invalid();
    for (let pos = 8; pos < end; pos += 4) {
      const number = uint16(data, pos);
      if (!number) continue; // Network information table
      const pid = uint16(data, pos + 2) & 0x1fff;
      if (pid < 0x10 || pid === 0x1fff) invalid();
      if (program !== undefined && (program !== number || mapPid !== pid)) unsupported();
      program = number;
      mapPid = pid;
    }
  });
  const pmt = sectionReader(data => {
    if (data[0] !== 2 || !(data[1] & 0x80) || uint16(data, 3) !== program) invalid();
    if (!(data[5] & 1)) return;
    if (data[6] || data[7]) unsupported();
    const end = data.length - 4;
    let pos = 12 + (uint16(data, 10) & 0xfff);
    if (pos > end) invalid();
    if (readDescriptors(data, 12, pos).includes(0x09)) unsupported(); // Conditional access
    let video = null, audio = null;
    while (pos < end) {
      if (pos + 5 > end) invalid();
      const type = data[pos];
      const pid = uint16(data, pos + 1) & 0x1fff;
      const next = pos + 5 + (uint16(data, pos + 3) & 0xfff);
      if (next > end || pid < 0x10 || pid === 0x1fff || pid === mapPid) invalid();
      const tags = readDescriptors(data, pos + 5, next);
      if (tags.includes(0x09)) unsupported();
      if (type === 0x1b) {
        if (video !== null) unsupported();
        video = pid;
      } else if (type === 0x0f) {
        if (audio !== null) unsupported();
        audio = pid;
      } else {
        // Private sections, timed metadata and signalled DVB subtitles carry
        // no picture or sound. Unknown private PES may instead contain AC-3.
        const nonMedia = [0x05, 0x0b, 0x0c, 0x0d, 0x15, 0x86].includes(type) ||
          (type === 0x06 && tags.some(tag => [0x26, 0x56, 0x59].includes(tag)));
        if (!nonMedia) unsupported();
      }
      pos = next;
    }
    if (video === null) unsupported();
    if (video === audio) invalid();
    if (videoPid !== undefined && (videoPid !== video || audioPid !== audio)) unsupported();
    videoPid = video;
    audioPid = audio;
  });

  const seen = new Set();
  for (const part of parts) {
    if (!part?.length || part.length % PACKET_SIZE) invalid();
    for (let off = 0; off < part.length; off += PACKET_SIZE) {
      if (part[off] !== 0x47 || (part[off + 1] & 0x80)) invalid();
      if (part[off + 3] & 0xc0) unsupported(); // Scrambled payload
      const pid = uint16(part, off + 1) & 0x1fff;
      const flags = part[off + 3] >> 4 & 3;
      if (!flags) invalid();
      const payload = off + 4 + (flags & 2 ? 1 + part[off + 4] : 0);
      const end = off + PACKET_SIZE;
      if (payload > end || ((flags & 1) && payload === end)) invalid();
      if (!(flags & 1)) continue;
      seen.add(pid);
      const read = pid === 0 ? pat : pid === mapPid ? pmt : null;
      if (read) read(part.subarray(payload, end), Boolean(part[off + 1] & 0x40));
    }
  }
  if (videoPid === undefined || !seen.has(videoPid) || (audioPid !== null && !seen.has(audioPid))) invalid();
  return { hasAudio: audioPid !== null };
}
