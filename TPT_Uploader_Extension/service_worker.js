'use strict';

const attachedTabs = new Set();

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

if (!chrome.debugger?.onDetach || typeof chrome.debugger.attach !== 'function') {
  throw new Error('chrome.debugger API 不可用；请确认 Manifest 已声明 debugger 权限并重新加载扩展。');
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (Number.isInteger(source?.tabId)) attachedTabs.delete(source.tabId);
  console.warn('[TPT CDP] Debugger detached:', source?.tabId, reason);
});

function getAllowedTabId(sender) {
  const tabId = sender?.tab?.id;
  const tabUrl = sender?.tab?.url || sender?.url || '';
  if (!Number.isInteger(tabId)) throw new Error('CDP 请求没有来自浏览器标签页的有效 tabId。');
  let url;
  try { url = new URL(tabUrl); } catch { throw new Error('无法验证 CDP 目标页面地址。'); }
  const allowedHost = ['www.teacherspayteachers.com', 'teacherspayteachers.com'].includes(url.hostname);
  const allowedPath = /^\/My-Products\/New\/Digital-Next\/?$/i.test(url.pathname);
  if (!allowedHost || !allowedPath) throw new Error('出于安全限制，CDP 只允许作用于 TPT 新建商品页面。');
  return tabId;
}

async function ensureAttached(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
  } catch (error) {
    const detail = error?.message || String(error);
    if (/another debugger|正在调试|调试器.*附加|already.*attached/i.test(detail)) {
      throw new Error(`无法附加 CDP：此页面可能仍被 F12 开发者工具或其他调试器占用。请关闭 TPT 页面 DevTools 后重试。原始错误：${detail}`);
    }
    throw new Error(`无法附加 Chrome CDP 调试会话：${detail}`);
  }
}

async function sendCdp(tabId, method, params = {}) {
  if (!attachedTabs.has(tabId)) throw new Error('CDP 会话尚未建立或已断开。');
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function handleCdpMessage(message, sender) {
  const tabId = getAllowedTabId(sender);
  const payload = message.payload || {};

  switch (message.type) {
    case 'tpt:cdp:attach':
      await ensureAttached(tabId);
      return { attached: true, tabId };

    case 'tpt:cdp:detach':
      if (attachedTabs.has(tabId)) {
        await chrome.debugger.detach({ tabId });
        attachedTabs.delete(tabId);
      }
      return { attached: false, tabId };

    case 'tpt:cdp:mouseClick': {
      if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) throw new Error('CDP 鼠标坐标无效。');
      const x = Math.round(payload.x);
      const y = Math.round(payload.y);
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      return { clicked: true, x, y, label: String(payload.label || '') };
    }

    case 'tpt:cdp:insertText': {
      const value = String(payload.text ?? '');
      if (!value || value.length > 12000) throw new Error('CDP 输入文本为空或超过 12000 个字符。');
      await sendCdp(tabId, 'Input.insertText', { text: value });
      return { inserted: true, length: value.length, label: String(payload.label || '') };
    }

    case 'tpt:cdp:clearInput': {
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17
      });
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65
      });
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65
      });
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17
      });
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8
      });
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8
      });
      return { cleared: true, label: String(payload.label || '') };
    }

    case 'tpt:cdp:setFileInputFiles': {
      const selector = String(payload.selector || '');
      const allowedSelectors = new Set(['#ItemDigitalProduct']);
      if (!allowedSelectors.has(selector)) throw new Error(`不允许设置此文件输入框：${selector || '（空）'}`);

      const filePath = String(payload.filePath || '').trim();
      if (!/^[A-Za-z]:[\\/]/.test(filePath) || /(^|[\\/])\.\.([\\/]|$)/.test(filePath)) {
        throw new Error('文件路径必须是有效 Windows 绝对路径，且不能包含 ..。');
      }
      const normalizedPath = filePath.replaceAll('/', '\\').toLocaleLowerCase();
      if (!normalizedPath.includes('\\05tpt教师\\')) {
        throw new Error('文件路径不在已约定的 05TPT教师素材目录下；拒绝设置。');
      }

      await sendCdp(tabId, 'DOM.enable', {});
      const document = await sendCdp(tabId, 'DOM.getDocument', { depth: 1, pierce: true });
      const query = await sendCdp(tabId, 'DOM.querySelector', {
        nodeId: document.root.nodeId,
        selector
      });
      if (!Number.isInteger(query.nodeId) || query.nodeId <= 0) {
        throw new Error(`CDP 未找到文件输入框：${selector}`);
      }
      const described = await sendCdp(tabId, 'DOM.describeNode', { nodeId: query.nodeId });
      const node = described?.node;
      const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
      const attr = name => {
        const index = attrs.indexOf(name);
        return index >= 0 ? String(attrs[index + 1] ?? '') : '';
      };
      if (String(node?.nodeName || '').toUpperCase() !== 'INPUT' || attr('type').toLowerCase() !== 'file' || attr('id') !== selector.slice(1)) {
        throw new Error(`CDP 定位结果不是预期的 file input：${selector}`);
      }

      await sendCdp(tabId, 'DOM.setFileInputFiles', {
        files: [filePath],
        backendNodeId: node.backendNodeId
      });
      return {
        selected: true,
        selector,
        fileName: filePath.split(/[\\/]/).at(-1),
        nodeName: node.nodeName,
        backendNodeId: node.backendNodeId
      };
    }

    case 'tpt:cdp:selectNativeOption': {
      if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) throw new Error('原生下拉框坐标无效。');
      const index = Number(payload.optionIndex);
      if (!Number.isInteger(index) || index < 0 || index > 50) throw new Error('原生下拉框选项序号无效。');
      const x = Math.round(payload.x);
      const y = Math.round(payload.y);
      const label = String(payload.label || '原生下拉框');
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await new Promise(resolve => setTimeout(resolve, 140));
      const key = async (name, code, vk) => {
        await sendCdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk });
        await sendCdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk });
        await new Promise(resolve => setTimeout(resolve, 70));
      };
      await key('Home', 'Home', 36);
      for (let i = 0; i < index; i++) await key('ArrowDown', 'ArrowDown', 40);
      await key('Enter', 'Enter', 13);
      return { selectedByIndex: index, x, y, label };
    }

    default:
      throw new Error(`不支持的 CDP 请求：${message.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!String(message?.type || '').startsWith('tpt:cdp:')) return false;
  handleCdpMessage(message, sender)
    .then(result => sendResponse({ ok: true, result }))
    .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
  return true;
});
