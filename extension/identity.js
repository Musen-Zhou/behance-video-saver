// The overlay and scanner run in this extension's isolated world. A WeakMap
// keeps an element's identity stable across DOM reordering without editing it.
(() => {
  if (globalThis.BehanceIdentity) return;
  const keys = new WeakMap();
  function elementKey(element) {
    if (!keys.has(element)) keys.set(element, crypto.randomUUID());
    return keys.get(element);
  }
  function elementUrls(video) {
    const urls = new Set();
    for (const node of [video, ...video.querySelectorAll('source')]) {
      for (const raw of [node.currentSrc, node.getAttribute('src'), node.getAttribute('data-src')]) {
        if (!raw) continue;
        try {
          const u = new URL(raw, video.baseURI);
          if (u.protocol === 'https:' && !u.username && !u.password) urls.add(u.href);
        } catch {}
      }
    }
    return [...urls];
  }
  function principalVimeoVideo(videos) {
    const clipSelector = 'a[href], [data-testid*="project-cover" i], [class*="ProjectCover-"], [class*="ProjectCover_"]';
    const available = [...videos].filter(el => !el.closest(clipSelector));
    if (available.length === 1) return available[0];
    const main = available.filter(el => el.closest('#player, [data-testid="player"], [data-testid="video-player"], .vp-video-wrapper'));
    return main.length === 1 ? main[0] : null;
  }
  globalThis.BehanceIdentity = Object.freeze({elementKey,elementUrls,principalVimeoVideo});
})();
