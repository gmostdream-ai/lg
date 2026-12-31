chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

const DEBUGGER_SESSION_KEY = 'lrxThreadsDebuggerTabIds';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function apiCall(method, ...args) {
  return new Promise((resolve, reject) => {
    method(...args, result => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(result);
    });
  });
}

function isThreadsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && (url.hostname === 'www.threads.com' || url.hostname === 'threads.com');
  } catch { return false; }
}

async function getOwnedDebuggerTabs() {
  const data = await chrome.storage.session.get(DEBUGGER_SESSION_KEY);
  return Array.isArray(data[DEBUGGER_SESSION_KEY]) ? data[DEBUGGER_SESSION_KEY] : [];
}
async function setOwnedDebuggerTabs(tabIds) {
  await chrome.storage.session.set({ [DEBUGGER_SESSION_KEY]: [...new Set(tabIds)] });
}

async function ensureDebuggerAttached(tabId) {
  const owned = await getOwnedDebuggerTabs();
  const tab = await chrome.tabs.get(tabId);
  if (!isThreadsUrl(tab.url)) throw new Error(`拒绝在非 Threads 页面启用浏览器输入：${tab.url || '未知地址'}`);

  const targets = await apiCall(chrome.debugger.getTargets.bind(chrome.debugger));
  const existing = (targets || []).find(target => target.tabId === tabId && target.attached);
  if (owned.includes(tabId) && existing) return;
  if (owned.includes(tabId) && !existing) await setOwnedDebuggerTabs(owned.filter(id => id !== tabId));
  if (existing) throw new Error('这个 Threads 标签页已有其他调试连接。请关闭该标签页的开发者工具或其他调试插件，再重试。');

  const debuggee = { tabId };
  await apiCall(chrome.debugger.attach.bind(chrome.debugger), debuggee, '1.3');
  try { await setOwnedDebuggerTabs([...owned, tabId]); }
  catch (error) {
    try { await apiCall(chrome.debugger.detach.bind(chrome.debugger), debuggee); } catch {}
    throw error;
  }
}

async function dispatchTrustedClickAndPaste(tabId, x, y) {
  if (!Number.isInteger(tabId) || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    throw new Error('浏览器级输入参数无效。');
  }
  await ensureDebuggerAttached(tabId);
  const debuggee = { tabId };
  const send = (method, params) => apiCall(chrome.debugger.sendCommand.bind(chrome.debugger), debuggee, method, params);

  // Chromium input pipeline: real mouse click, then system Ctrl+V.
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  let mouseDown = false;
  try {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    mouseDown = true;
    await delay(65);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    mouseDown = false;
  } finally {
    if (mouseDown) {
      try { await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }); } catch {}
    }
  }
  await delay(140);

  let controlDown = false, vDown = false;
  try {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Control', code: 'ControlLeft',
      windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 2
    });
    controlDown = true;
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'v', code: 'KeyV',
      windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2
    });
    vDown = true;
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'v', code: 'KeyV',
      windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2
    });
    vDown = false;
  } finally {
    if (vDown) {
      try { await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 }); } catch {}
    }
    if (controlDown) {
      try { await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 0 }); } catch {}
    }
  }
  await delay(220);
  return { ok: true, method: 'CDP Input.dispatchMouseEvent + ControlLeft/KeyV', tabId };
}

async function releaseDebugger(tabId) {
  const owned = await getOwnedDebuggerTabs();
  if (!owned.includes(tabId)) return { ok: true, alreadyReleased: true };
  let detachError = '';
  try { await apiCall(chrome.debugger.detach.bind(chrome.debugger), { tabId }); }
  catch (error) { detachError = error.message || String(error); }
  finally { await setOwnedDebuggerTabs(owned.filter(id => id !== tabId)); }
  return { ok: !detachError, released: true, warning: detachError };
}

chrome.debugger.onDetach.addListener(source => {
  if (!Number.isInteger(source?.tabId)) return;
  getOwnedDebuggerTabs().then(ids => setOwnedDebuggerTabs(ids.filter(id => id !== source.tabId))).catch(() => {});
});
chrome.tabs.onRemoved.addListener(tabId => {
  getOwnedDebuggerTabs().then(ids => setOwnedDebuggerTabs(ids.filter(id => id !== tabId))).catch(() => {});
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'lrx-threads-debugger-lease') return;
  let tabId = null, started = false;
  port.onMessage.addListener(async message => {
    if (started || message?.type !== 'lease-start') return;
    const candidate = Number(message.tabId);
    if (!Number.isInteger(candidate)) {
      port.postMessage({ type: 'lease-ready', ok: false, error: '调试连接租约缺少有效 tabId。' });
      return;
    }
    try {
      const tab = await chrome.tabs.get(candidate);
      if (!isThreadsUrl(tab.url)) throw new Error('调试连接仅允许用于 Threads 网页。');
      tabId = candidate;
      started = true;
      port.postMessage({ type: 'lease-ready', ok: true });
    } catch (error) {
      port.postMessage({ type: 'lease-ready', ok: false, error: error.message || String(error) });
    }
  });
  port.onDisconnect.addListener(() => {
    if (started && Number.isInteger(tabId)) releaseDebugger(tabId).catch(() => {});
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !['LRX_THREADS_TRUSTED_PASTE', 'LRX_THREADS_DEBUGGER_RELEASE'].includes(message.type)) return false;

  if (message.type === 'LRX_THREADS_TRUSTED_PASTE') {
    const tabId = sender.tab?.id;
    if (!Number.isInteger(tabId) || !isThreadsUrl(sender.tab?.url || sender.url)) {
      sendResponse({ ok: false, error: '浏览器级粘贴请求不是来自 Threads 页面。' });
      return false;
    }
    dispatchTrustedClickAndPaste(tabId, Number(message.x), Number(message.y))
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === 'LRX_THREADS_DEBUGGER_RELEASE') {
    const tabId = Number(message.tabId);
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: false, error: '释放调试连接时缺少有效 tabId。' });
      return false;
    }
    releaseDebugger(tabId).then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }
  return false;
});
