const runnerPath = 'runner.html';
const runnerUrl = chrome.runtime.getURL(runnerPath);
const popupUrl = chrome.runtime.getURL('popup.html');
const idle = {status:'idle', message:'', progress:null, downloadId:null, missingOrigin:null, tabId:null, revision:0};
let creatingRunner;
const selectionKey = tabId => 'picked-player:' + tabId;

async function pickPlayer(selection,sender) {
  const tab = sender.tab;
  const page = new URL(sender.url);
  if (sender.frameId !== 0 || !Number.isInteger(tab?.id) || !sender.documentId ||
      page.protocol !== 'https:' || !/(?:^|\.)(?:behance\.net|vimeo\.com)$/.test(page.hostname)) {
    throw new Error('请在作品页上选择视频。');
  }
  if (!selection?.elementKey || !['vimeo','adobe','element'].includes(selection.kind)) {
    throw new Error('这段视频的位置已变化，请重新点它右上角的按钮。');
  }
  // Bind the page's hint to the tab and document the browser actually observed.
  const target = {...selection, pageUrl:sender.url, tabId:tab.id, frameId:sender.frameId, documentId:sender.documentId};
  await chrome.storage.session.set({[selectionKey(tab.id)]:target});
  try {
    await chrome.action.openPopup({windowId:tab.windowId});
    return {ok:true};
  } catch {
    // Older Chromium versions require the user to open the toolbar menu.
    return {ok:true,openToolbar:true};
  }
}

async function takeSelection(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('未找到作品标签页。');
  const key = selectionKey(tabId);
  const selection = (await chrome.storage.session.get(key))[key];
  if (!selection) return {ok:true,selection:null};
  await chrome.storage.session.remove(key);
  return {ok:true,selection};
}

chrome.tabs.onRemoved.addListener(tabId => {
  chrome.storage.session.remove(selectionKey(tabId)).catch(() => {});
});

async function hasRunner() {
  const contexts = await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT'], documentUrls:[runnerUrl]});
  return contexts.length > 0;
}

function ensureRunner() {
  if (!creatingRunner) {
    creatingRunner = (async () => {
      if (await hasRunner()) return;
      await chrome.offscreen.createDocument({
        url:runnerPath, reasons:['BLOBS'],
        justification:'在工具栏菜单关闭后继续合并视频分段，并保留文件直到浏览器完成保存。'
      });
    })().finally(() => { creatingRunner = null; });
  }
  return creatingRunner;
}

async function handlePopup(message) {
  if (message.action === 'take-selection') {
    return takeSelection(message.tabId);
  } else if (message.action === 'start') {
    await ensureRunner();
  } else if (message.action === 'state' || message.action === 'cancel') {
    if (creatingRunner) await creatingRunner;
    if (!await hasRunner()) return {ok:true,state:idle};
  } else {
    throw new Error('未知的下载操作。');
  }
  return chrome.runtime.sendMessage({...message,to:'runner'});
}

async function handleNative(message) {
  switch (message.action) {
    case 'allowed': {
      const granted = await chrome.permissions.contains({origins:[message.origin + '/*']});
      return {ok:true,granted};
    }
    case 'save': {
      const id = await chrome.downloads.download({
        url:message.url, filename:message.filename
      });
      return {ok:true,id};
    }
    case 'check': {
      const [item] = await chrome.downloads.search({id:message.id});
      if (!item) throw new Error('浏览器找不到这次下载。');
      return {ok:true,state:item.state,error:item.error};
    }
    case 'cancel': {
      await chrome.downloads.cancel(message.id);
      return {ok:true};
    }
    default: throw new Error('未知的文件操作。');
  }
}

chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (sender.id !== chrome.runtime.id) return;
  let result;
  if (message?.to === 'background' && sender.url?.split(/[?#]/)[0] === popupUrl) {
    result = handlePopup(message);
  } else if (message?.to === 'background' && message.action === 'pick-player' && sender.tab) {
    result = pickPlayer(message.selection,sender);
  } else if (message?.to === 'native-download' && sender.url === runnerUrl) {
    result = handleNative(message);
  } else {
    return;
  }
  result.then(respond, error => respond({ok:false,error:error.message}));
  return true;
});

// The event wakes a suspended worker. The offscreen page performs one initial
// state check as well, for downloads that finish before the API returns an ID.
chrome.downloads.onChanged.addListener(delta => {
  const state = delta.state?.current;
  if (state === 'complete' || state === 'interrupted') {
    chrome.runtime.sendMessage({to:'runner',action:'file-changed',id:delta.id,state,error:delta.error?.current}).catch(() => {});
  }
});
