import { inspectInit, makeDurationTracker, validateStandaloneFragment } from "./mux.js";
import { inspectTransportTracks } from "./ts-tracks.js";

/** Repackage AVC/AAC samples from a finite TS playlist, without re-encoding them. */
export async function remuxTransportStream(parts, { signal, progress = () => {}, independentSegments = false } = {}) {
  signal?.throwIfAborted();
  const { hasAudio } = inspectTransportTracks(parts);
  if (!globalThis.muxjs?.Transmuxer) await import("./vendor/mux-mp4.min.js");
  signal?.throwIfAborted();
  const converter = new globalThis.muxjs.Transmuxer({ remux: true, keepOriginalTimestamps: false });
  const fragments = [];
  let init, clock;
  try {
    converter.on("data", ({ initSegment, data }) => {
      if (!init) {
        const tracks = inspectInit(initSegment);
        if (!tracks.includes("vide") || tracks.includes("soun") !== hasAudio) {
          throw Error("生成的 MP4 未包含原片的全部音视频轨道。");
        }
        init = new Uint8Array(initSegment);
        clock = makeDurationTracker(init);
      } else if (init.length !== initSegment.length || init.some((byte, i) => byte !== initSegment[i])) {
        throw Error("影片中途更换了音视频参数，无法合并为一个 MP4。");
      }
      const fragment = validateStandaloneFragment(data);
      clock.add(fragment);
      fragments.push(new Blob([fragment]));
    });
    let lastYield = -Infinity;
    for (let i = 0; i < parts.length; i++) {
      // Yield to the offscreen document so a cancel click and progress updates can be delivered.
      if (performance.now() - lastYield > 30) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      signal?.throwIfAborted();
      converter.push(parts[i]);
      // Without an independence declaration the next part may continue the same
      // group of pictures. Flushing there would lose references for B/P frames.
      if (independentSegments || i === parts.length - 1) {
        const previous = fragments.length;
        converter.flush();
        if (fragments.length === previous) throw Error("一个或多个分段缺少可用的视频帧。");
      }
      progress({ completed: i + 1, total: parts.length });
    }
    signal?.throwIfAborted();
    if (!init || !fragments.length) throw Error("视频分段为空。");
    return { blob: new Blob([clock.finish(), ...fragments], { type: "video/mp4" }), hasAudio };
  } catch (cause) {
    signal?.throwIfAborted();
    const error = new Error("无法将此分段视频合并为 MP4。", { cause });
    error.code = "TS_REMUX_FAILED";
    throw error;
  } finally {
    converter.dispose();
  }
}
