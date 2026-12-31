(() => {
  'use strict';
  const CHANNEL = 'LRX_THREADS_FILE_BRIDGE_V1';
  let armed = null;
  const norm = value => String(value ?? '').toLowerCase();

  function post(type, requestId, details = {}) {
    window.postMessage({ channel: CHANNEL, source: 'page', type, requestId, ...details }, location.origin);
  }
  function kindOf(input) {
    const accept = norm(input?.accept || '');
    // Threads accepts both image and video in the same input; video must win.
    if (accept.includes('video') || accept.includes('mp4') || accept.includes('quicktime')) return 'video';
    if (accept.includes('image')) return 'image';
    return 'unknown';
  }
  function setFile(input, file) {
    if (!(file instanceof File)) throw new Error('桥接对象不是 File');
    if (!input || input.type !== 'file' || input.disabled) throw new Error('目标不是可用 file input');
    const dt = new DataTransfer();
    dt.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(input, dt.files); else input.files = dt.files;
    const actual = input.files?.length === 1 ? input.files[0] : null;
    if (!actual || actual.name !== file.name || actual.size !== file.size) throw new Error('注入后 File 回读不一致');
    return actual;
  }
  function consume(input, method) {
    if (!armed || !(input instanceof HTMLInputElement) || input.type !== 'file') return false;
    const task = armed, kind = kindOf(input);
    if (kind !== 'unknown' && kind !== task.kind) return false;
    if (task.kind === 'video' && task.file.type && !task.file.type.startsWith('video/')) return false;
    if (task.kind === 'image' && task.file.type && !task.file.type.startsWith('image/')) return false;
    armed = null;
    try {
      const actual = setFile(input, task.file);
      post('captured', task.requestId, {
        method, accept: input.accept || '', multiple: input.multiple,
        connected: input.isConnected, name: actual.name, size: actual.size
      });
      queueMicrotask(() => {
        try {
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          post('dispatched', task.requestId, { accept: input.accept || '', multiple: input.multiple, connected: input.isConnected });
        } catch (error) {
          post('error', task.requestId, { message: `触发 Threads 文件事件失败：${error.message}` });
        }
      });
    } catch (error) { post('error', task.requestId, { message: error.message || String(error) }); }
    return true;
  }

  const proto = HTMLInputElement.prototype;
  const oldClick = proto.click;
  const oldPicker = proto.showPicker;
  proto.click = function (...args) {
    if (consume(this, 'click')) return undefined;
    return oldClick.apply(this, args);
  };
  if (typeof oldPicker === 'function') {
    proto.showPicker = function (...args) {
      if (consume(this, 'showPicker')) return undefined;
      return oldPicker.apply(this, args);
    };
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.source !== 'extension') return;
    if (msg.type === 'arm') {
      if (!msg.requestId || !(msg.file instanceof File) || !['video', 'image'].includes(msg.kind)) {
        post('error', msg.requestId || '', { message: 'MAIN 桥接收到无效媒体任务参数' });
        return;
      }
      if (armed) {
        post('error', msg.requestId, { message: '已有未完成的文件任务，拒绝覆盖' });
        return;
      }
      armed = { requestId: msg.requestId, kind: msg.kind, file: msg.file };
      post('armed', msg.requestId);
      return;
    }
    if (msg.type === 'cancel' && armed?.requestId === msg.requestId) armed = null;
  });
  post('ready', 'bootstrap');
})();
