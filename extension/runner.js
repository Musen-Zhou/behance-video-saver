import {saveHls} from './hls.js';
import {saveDash} from './dash.js';
import {readableTitle,videoFilename} from './names.js';

// This document owns media buffers and emitted Blob URLs through the end of
// the native download. Only chrome.runtime is available to an offscreen page.
let state = {status:'idle', message:'', progress:null, downloadId:null, missingOrigin:null, tabId:null, revision:0};
let currentJob = null;
let announceTimer = null;

function update(fields, immediate = true) {
  state = {...state,...fields,revision:state.revision + 1};
  function announce() {
    announceTimer = null;
    chrome.runtime.sendMessage({to:'popup',action:'change',state}).catch(() => {});
  }
  if (immediate) {
    clearTimeout(announceTimer);
    announce();
  } else if (announceTimer === null) {
    announceTimer = setTimeout(announce,200);
  }
}

async function native(action, fields) {
  const result = await chrome.runtime.sendMessage({to:'native-download',action,...fields});
  if (!result?.ok) throw new Error(result?.error || '浏览器未能操作下载。');
  return result;
}

function networkReader(job) {
  return async function read(input,init = {}) {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('视频源没有提供可用的 HTTPS 地址。');
    const signal = AbortSignal.any([job.control.signal,init.signal || job.control.signal,AbortSignal.timeout(60000)]);
    try {
      return await fetch(url,{...init,credentials:'omit',signal});
    } catch (error) {
      if (!signal.aborted && !(await native('allowed',{origin:url.origin})).granted) {
        job.missingOrigin = url.origin;
        throw new Error('浏览器需要访问视频所在的 ' + url.hostname + '。请授权并重试。');
      }
      if (error.name === 'TimeoutError') throw new Error('视频服务器响应超时。请稍后重新读取作品。');
      throw error;
    }
  };
}

function waitForFile(job) {
  return new Promise((resolve,reject) => {
    job.finishFile = (fileState,error) => {
      if (fileState === 'complete') resolve();
      if (fileState === 'interrupted') {
        reject(new Error(error === 'USER_CANCELED' ? '已取消保存。' : '浏览器中断了下载' + (error ? '（'+error+'）' : '。')));
      }
    };
    native('check',{id:job.downloadId}).then(result => job.finishFile(result.state,result.error),reject);
  });
}

function matchesCap(height,cap) {
  return !cap || Number(height) > 0 && Number(height) <= cap;
}

async function prepareFilm(job,request) {
  const signal = job.control.signal;
  const sources = [request.row,...request.alternatives];
  let permission, errorMessage, remuxError;
  for (const [index,row] of sources.entries()) {
    signal.throwIfAborted();
    const attempt = {control:job.control,missingOrigin:null};
    const read = networkReader(attempt);
    let active = true;
    if (index) update({message:'正在尝试其他下载方式…',progress:null});
    try {
      if (row.kind === 'video') {
        if (!matchesCap(row.height,request.maxHeight)) continue;
        const extension = await checkDirect(row,read,signal);
        return {row,url:row.url,extension,height:row.height};
      }
      let remuxStarted = false;
      const progress = ({phase,completed,total,bytes}) => {
        if (!active || signal.aborted) return;
        const percent = total > 0 && Number.isFinite(completed) ? completed / total * 100 : null;
        if (phase === 'remux') {
          update({message:'正在合并为 MP4…',progress:percent},!remuxStarted);
          remuxStarted = true;
          return;
        }
        update({
          message:'正在下载视频 ' + completed + ' / ' + total + '（' + ((bytes || 0)/1048576).toFixed(1) + ' MiB）',
          progress:percent
        },false);
      };
      const save = row.kind === 'hls' ? saveHls : saveDash;
      const result = await save(row.url,{progress,signal,fetchResource:read,maxHeight:request.maxHeight || undefined});
      if (!matchesCap(result.height,request.maxHeight)) continue;
      // The adaptive save path promises MP4. Never send a raw transport stream
      // to the downloads API under the filename intended for a converted film.
      if (result.extension !== 'mp4' || result.blob?.type !== 'video/mp4') {
        remuxError ??= '已读取视频，但未能生成完整的 MP4 文件。可以尝试其他画质。';
        continue;
      }
      return {row,blob:result.blob,extension:result.extension,height:result.height || row.height,hasAudio:result.hasAudio};
    } catch (error) {
      signal.throwIfAborted();
      if (attempt.missingOrigin && !permission) permission = attempt.missingOrigin;
      const message = error.message || '';
      if (error.code === 'TS_CODEC_UNSUPPORTED') {
        remuxError = '已找到视频，但插件暂时无法将这种视频或音频编码保存为 MP4。可以尝试其他画质，或复制分段链接到支持该格式的下载器。';
      } else if (error.code === 'TS_REMUX_FAILED') {
        remuxError ??= '已读取视频，但未能把片段合并成完整的 MP4。请重新播放并读取，或尝试其他画质。';
      } else if (/过大|超出限制|内存|384 MiB/.test(message)) {
        errorMessage = '这段视频太大，当前画质无法保存。请选较低画质再试。';
      } else if (/分辨率|清晰度/.test(message)) {
        if (request.maxHeight) errorMessage ??= '没有找到符合所选画质的视频。请改选「最高画质」再试。';
      } else if (/加密|受保护/.test(message)) {
        errorMessage ??= '播放器提供了受保护的视频。可以到作者页面查看下载选项。';
      } else if (/直播/.test(message)) {
        errorMessage ??= '这段视频仍在直播，暂时无法保存完整影片。';
      }
    } finally {
      active = false;
    }
  }
  if (permission) {
    job.missingOrigin = permission;
    throw new Error('浏览器需要访问 ' + new URL(permission).hostname + ' 才能读取视频，请授权后重试。');
  }
  if (!errorMessage && request.maxHeight && sources.every(r => r.kind === 'video' && !matchesCap(r.height,request.maxHeight))) {
    errorMessage = '没有找到符合所选画质的视频。请改选「最高画质」再试。';
  }
  throw new Error(remuxError || errorMessage || '暂时无法保存这段视频。请刷新作品页，播放几秒后再重新读取。');
}

async function run(job,request) {
  const signal = job.control.signal;
  let objectURL;
  try {
    const {row,url,blob,extension,height,hasAudio} = await prepareFilm(job,request);
    signal.throwIfAborted();
    const sound = hasAudio === false ? ' 这段视频只有画面。' : '';
    if (blob) objectURL = URL.createObjectURL(blob);
    update({message:'正在提交给浏览器下载…'+sound,progress:null});
    const filename = videoFilename({
      filmTitle:readableTitle(request.filmTitle) || row.title,
      pageTitle:request.pageTitle,filmIndex:request.filmIndex,filmCount:request.filmCount,extension,height
    });
    const {id} = await native('save',{url:objectURL || url,filename});
    job.downloadId = id;
    update({downloadId:id,message:signal.aborted ? '正在取消保存…' : '正在写入文件…'+sound});
    const finished = waitForFile(job);
    if (signal.aborted) native('cancel',{id}).catch(() => {});
    await finished;
    update({status:'complete',message:'视频已保存。'+sound,progress:100});
  } catch (error) {
    const stopped = signal.aborted || /USER_CANCELED|canceled|cancelled|已取消/i.test(error.message);
    update({
      status:stopped ? 'cancelled' : 'error',
      message:stopped ? '已取消保存。' : error.message || '保存失败，请重新读取作品。',
      progress:null, missingOrigin:stopped ? null : job.missingOrigin
    });
  } finally {
    if (objectURL) URL.revokeObjectURL(objectURL);
    currentJob = null;
  }
}

function handle(message) {
  if (message.action === 'start') {
    if (currentJob) throw new Error('当前有一个视频正在保存。');
    const {row,alternatives = [],maxHeight,pageTitle,filmTitle,filmIndex,filmCount,tabId} = message;
    function valid(source) {
      if (!['video','hls','dash'].includes(source?.kind)) return false;
      try {
        const url = new URL(source.url);
        return url.protocol === 'https:' && !url.username && !url.password;
      } catch { return false; }
    }
    if (!Number.isInteger(tabId) || !valid(row) || !Array.isArray(alternatives) ||
        (maxHeight && (!Number.isInteger(maxHeight) || maxHeight < 0))) {
      throw new Error('此选项没有可用的视频地址。');
    }
    const unique = new Map();
    for (const source of [row,...alternatives]) {
      const key = source?.kind + ' ' + source?.url;
      if (!unique.has(key) && valid(source)) unique.set(key,source);
    }
    const request = {row,alternatives:[...unique.values()].slice(1),maxHeight:maxHeight || null,
      pageTitle,filmTitle,filmIndex,filmCount,tabId};
    currentJob = {control:new AbortController(),downloadId:null,finishFile:null,missingOrigin:null};
    update({status:'running',message:'正在读取视频…',progress:null,downloadId:null,missingOrigin:null,tabId,lastRequest:request});
    run(currentJob,request);
  } else if (message.action === 'cancel' && currentJob) {
    currentJob.control.abort();
    if (currentJob.downloadId !== null) native('cancel',{id:currentJob.downloadId}).catch(() => {});
    update({message:'正在取消保存…',progress:null});
  }
  return {ok:true,state};
}

chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (message?.to !== 'runner' || sender.id !== chrome.runtime.id) return;
  if (message.action === 'file-changed') {
    if (message.id === currentJob?.downloadId) currentJob.finishFile?.(message.state,message.error);
    return;
  }
  try { respond(handle(message)); }
  catch (error) { respond({ok:false,error:error.message}); }
});

function directExtension(row) {
  const path = new URL(row.url).pathname;
  return path.match(/\.(mp4|m4v|mov|webm|ogv)$/i)?.[1].toLowerCase()
    || ({'video/webm':'webm','video/quicktime':'mov','video/ogg':'ogv'}[row.type]) || 'mp4';
}

async function checkDirect(row, read, signal) {
  const probe = new AbortController();
  let reader;
  try {
    const r = await read(row.url, {headers:{Range:'bytes=0-1023'},signal:AbortSignal.any([signal,probe.signal])});
    if (!r.ok) throw new Error('视频服务器返回 HTTP ' + r.status + '。回到作品页播放几秒，再重新读取。');
    const mime = (r.headers.get('Content-Type') || '').split(';')[0].toLowerCase();
    reader = r.body.getReader();
    const prefix = new Uint8Array(32);
    let used = 0;
    while (used < prefix.length) {
      const {value,done} = await reader.read();
      if (done) break;
      const n = Math.min(prefix.length-used,value.length);
      prefix.set(value.subarray(0,n),used); used += n;
    }
    const head = String.fromCharCode(...prefix);
    if (head.slice(4,8) === 'ftyp' || ['moov','wide','free','mdat'].includes(head.slice(4,8))) return mime === 'video/quicktime' ? 'mov' : directExtension(row);
    if (prefix[0] === 0x1a && prefix[1] === 0x45 && prefix[2] === 0xdf && prefix[3] === 0xa3) return 'webm';
    if (head.startsWith('OggS')) return 'ogv';
    throw new Error('这个地址没有返回完整视频文件。请选择其他下载选项，或重新读取播放器。');
  } finally { probe.abort(); if (reader) await reader.cancel().catch(() => {}); }
}
