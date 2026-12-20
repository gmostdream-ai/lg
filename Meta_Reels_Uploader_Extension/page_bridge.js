(() => {
  'use strict';

  // Runs in the page's MAIN world at document_start. Meta sometimes creates a
  // detached file input and invokes click()/showPicker(); those events never
  // bubble to document, so the isolated content script cannot intercept them.
  const CHANNEL = 'LRX_META_FILE_BRIDGE_V1';
  let armed = null;
  const normalize = value => String(value ?? '').toLowerCase();

  function post(type, requestId, details = {}) {
    window.postMessage({
      channel: CHANNEL,
      source: 'page',
      type,
      requestId,
      ...details
    }, location.origin);
  }

  function inputKind(input) {
    const accept = normalize(input?.accept || '');
    if (!accept) return 'unknown';
    if (accept.includes('image')) return 'image';
    if (accept.includes('video') || accept.includes('mp4')) return 'video';
    return 'other';
  }

  function setFile(input, file) {
    if (!(file instanceof File)) throw new Error('桥接收到的对象不是 File');
    if (!input || input.type !== 'file') throw new Error('调用目标不是 file input');
    if (input.disabled) throw new Error('Meta file input 已禁用');
    if (input.multiple) throw new Error('Meta file input 允许多选；为防止混入额外媒体，本次停止');

    const transfer = new DataTransfer();
    transfer.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(input, transfer.files);
    else input.files = transfer.files;

    const actual = input.files?.length === 1 ? input.files[0] : null;
    if (!actual || actual.name !== file.name || actual.size !== file.size) {
      throw new Error(`file input 回读不一致：预期 ${file.name} / ${file.size} bytes`);
    }
    return actual;
  }

  function consumeFileInput(input, method) {
    if (!armed || !(input instanceof HTMLInputElement) || input.type !== 'file') return false;
    const task = armed;
    const kind = inputKind(input);
    if (kind !== 'unknown' && kind !== task.kind) return false;
    if (task.kind === 'image' && task.file.type && !task.file.type.startsWith('image/')) return false;
    if (task.kind === 'video' && task.file.type && !task.file.type.startsWith('video/')) return false;

    // Consume exactly one matching input invocation. Never open the OS picker.
    armed = null;
    try {
      const actual = setFile(input, task.file);
      post('captured', task.requestId, {
        method,
        accept: input.accept || '',
        multiple: input.multiple,
        connected: input.isConnected,
        name: actual.name,
        size: actual.size
      });

      queueMicrotask(() => {
        try {
          // Dispatch on the same input instance while its original page-side
          // change listener is still attached, even when the input is detached.
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          post('dispatched', task.requestId, {
            accept: input.accept || '',
            multiple: input.multiple,
            connected: input.isConnected
          });
        } catch (error) {
          post('error', task.requestId, { message: `触发 Meta 文件事件失败：${error.message}` });
        }
      });
    } catch (error) {
      post('error', task.requestId, { message: error.message || String(error) });
    }
    return true;
  }

  const inputProto = HTMLInputElement.prototype;
  const originalClick = inputProto.click;
  const originalShowPicker = inputProto.showPicker;

  inputProto.click = function (...args) {
    if (consumeFileInput(this, 'click')) return undefined;
    return originalClick.apply(this, args);
  };

  if (typeof originalShowPicker === 'function') {
    inputProto.showPicker = function (...args) {
      if (consumeFileInput(this, 'showPicker')) return undefined;
      return originalShowPicker.apply(this, args);
    };
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.channel !== CHANNEL || message.source !== 'extension') return;

    if (message.type === 'arm') {
      if (!message.requestId || !(message.file instanceof File) ||
          !['video', 'image'].includes(message.kind)) {
        post('error', message.requestId || '', { message: 'MAIN 桥接收到无效的媒体任务参数' });
        return;
      }
      if (armed) {
        post('error', message.requestId, { message: 'MAIN 桥接已有未完成的文件任务；拒绝覆盖' });
        return;
      }
      armed = { requestId: message.requestId, kind: message.kind, file: message.file };
      post('armed', message.requestId);
      return;
    }

    if (message.type === 'cancel' && armed?.requestId === message.requestId) {
      armed = null;
    }
  });

  // A ready signal is useful for diagnostics; the task-specific 'armed' reply
  // is the actual synchronization barrier used by content.js.
  post('ready', 'bootstrap');
})();
