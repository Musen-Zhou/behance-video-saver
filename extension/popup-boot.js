// Report initialization failures even when a file in an unpacked update is missing.
import('./popup.js').catch(() => {
  const status = document.getElementById('scan-state');
  status.className = 'error';
  status.textContent = '插件界面加载失败。请完整解压新版，在扩展管理页重新加载插件。';
  const retry = document.getElementById('rescan');
  retry.disabled = false;
  retry.onclick = () => location.reload();
});
