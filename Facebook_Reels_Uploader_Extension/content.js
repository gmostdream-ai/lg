(() => {
  // The isolated content script is installed by manifest.json and may also be
  // injected on demand for an already-open tab. Use one shared marker so the
  // second installation cannot register a duplicate onConnect listener.
  if (window.__LRX_FACEBOOK_REELS_UPLOADER_V015__) return;
  window.__LRX_FACEBOOK_REELS_UPLOADER_V015__ = true;

  const FILE_BRIDGE_CHANNEL = 'LRX_META_FILE_BRIDGE_V1';
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const bodyText = () => normalize(document.body?.innerText || '');
  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  };
  const textOf = el => normalize(el?.innerText || el?.textContent || el?.getAttribute?.('aria-label') || '');
  const reportProgress = (port, message) => { try { port.postMessage({ type: 'progress', message }); } catch {} };

  function visibleActions() {
    return [...document.querySelectorAll('button,[role="button"],[role="menuitem"]')].filter(isVisible);
  }
  function findUniqueAction(needle, { exact = true, contains = false, required = true, root = document } = {}) {
    const wanted = normalize(needle);
    const matches = [...root.querySelectorAll('button,[role="button"],[role="menuitem"]')].filter(isVisible).filter(el => {
      const text = normalize(textOf(el) || el.getAttribute('aria-label'));
      return exact ? text === wanted : (contains || !exact) ? text.includes(wanted) : false;
    });
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other) &&
      (normalize(textOf(other)) === wanted || normalize(other.getAttribute('aria-label')) === wanted)));
    if (reduced.length === 1) return reduced[0];
    if (!reduced.length && !required) return null;
    throw new Error(`「${needle}」按钮定位不唯一或不存在：${reduced.length} 个可见候选。`);
  }
  function clickElement(el, label) {
    if (!el || !isVisible(el)) throw new Error(`${label}不可见，未点击。`);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error(`${label}当前不可操作，未点击。`);
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
  }
  async function waitUntil(test, timeoutMs = 20000, intervalMs = 250, label = '页面状态') {
    const end = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < end) {
      try { const result = await test(); if (result) return result; }
      catch (error) { lastError = error?.message || String(error); }
      await sleep(intervalMs);
    }
    throw new Error(`等待${label}超时。${lastError ? `最后错误：${lastError}` : ''}`);
  }
  function visibleDialogs() { return [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(isVisible); }
  function findComposerRoot() {
    const dialogs = visibleDialogs().filter(el => /创建 Reels|Reels 设置|编辑 Reels/.test(textOf(el)));
    if (dialogs.length === 1) return dialogs[0];
    if (dialogs.length > 1) {
      const reduced = dialogs.filter(el => !dialogs.some(other => other !== el && other.contains(el)));
      if (reduced.length === 1) return reduced[0];
    }
    return document;
  }
  function getActiveComposerRoot() {
    const candidates = visibleDialogs().filter(el =>
      /创建 Reels|编辑 Reels|Reels 设置/.test(normalize(el.innerText || el.textContent))
    );
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      // Prefer the outermost active composer dialog so its hidden file inputs
      // remain in scope; nested dialog wrappers are not treated as separate composers.
      const outermost = candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
      if (outermost.length === 1) return outermost[0];
      return candidates.sort((a, b) => (b.innerText || b.textContent || '').length - (a.innerText || a.textContent || '').length)[0];
    }
    return document;
  }
  function videoUploadInputs(root = document) {
    return [...root.querySelectorAll('input[type="file"]')].filter(el => {
      const accept = String(el.accept || '').toLowerCase();
      return el.isConnected && !el.disabled && !el.multiple &&
        (accept.includes('video/') || /\.(mp4|m4v|mov|mkv|avi|webm)/i.test(accept));
    });
  }
  function reelsUploadContext(root = document) {
    // The initial Facebook Reels dialog contains several unrelated video inputs:
    // the feed composer, an auxiliary Upload control and a page-level picker.
    // The user's DOM probe identified the actual Reels target as the only input
    // inside DIV[role="form"][aria-label="Reels"], next to "添加视频 或拖放".
    const forms = [...root.querySelectorAll('[role="form"][aria-label="Reels"]')].filter(isVisible);
    const inputs = forms.length === 1 ? videoUploadInputs(forms[0]) : [];
    return { forms, inputs };
  }
  function inspectComposer() {
    const root = getActiveComposerRoot();
    const rootText = normalize(root === document ? bodyText() : (root.innerText || root.textContent || ''));
    const pageText = bodyText();
    const text = rootText || pageText;
    const stage = /Reels 设置/.test(text) ? 'settings' : /编辑 Reels/.test(text) ? 'edit-video' : /创建 Reels/.test(text) ? 'create' : 'unknown';
    const context = reelsUploadContext(root);
    const pageInputs = videoUploadInputs(document);
    const dialogs = visibleDialogs();
    const composerOpen = /创建 Reels|编辑 Reels|Reels 设置/.test(text) && dialogs.length >= 1;
    const accepts = context.inputs.map(input => input.accept || '(empty)').join(' | ') || '(none)';
    return {
      composerReady: composerOpen && stage === 'create' && context.forms.length === 1 && context.inputs.length === 1,
      stage,
      diagnostics: `stage=${stage}; reelsForm=${context.forms.length}; reelsVideoInput=${context.inputs.length}; pageVideoInput=${pageInputs.length}; dialog=${dialogs.length}; accept=${accepts}; title=${text.slice(0, 100)}`
    };
  }
  function setFileOnInput(input, file) {
    if (!(input instanceof HTMLInputElement) || input.type !== 'file') throw new Error('目标不是文件输入框。');
    if (input.disabled || input.multiple) throw new Error('文件输入框已禁用或允许多选；为避免误传多个文件，停止。');
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(input, transfer.files); else input.files = transfer.files;
    const actual = input.files?.length === 1 ? input.files[0] : null;
    if (!actual || actual.name !== file.name || actual.size !== file.size) throw new Error(`文件输入框回读不一致：${file.name}`);
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return actual;
  }
  function armFilePicker(file, kind, port, timeoutMs = 30000) {
    let readyResolve, readyReject, resultResolve, resultReject;
    let readyDone = false, resultDone = false, captured = false;
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const result = new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
    result.catch(() => {});
    const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMessage); };
    const fail = error => {
      if (!readyDone) { readyDone = true; readyReject(error); }
      if (!resultDone) { resultDone = true; cleanup(); resultReject(error); }
    };
    const timer = setTimeout(() => fail(new Error(captured ? '文件输入框被捕获，但页面未完成 change 回报。' : '等待 Facebook 调用文件选择器超时。')), timeoutMs);
    function onMessage(event) {
      if (event.source !== window || event.origin !== location.origin) return;
      const message = event.data;
      if (!message || message.channel !== FILE_BRIDGE_CHANNEL || message.source !== 'page' || message.requestId !== requestId) return;
      if (message.type === 'armed' && !readyDone) { readyDone = true; readyResolve(true); reportProgress(port, `MAIN 世界文件桥接已就绪，等待 Facebook 的 ${kind} 文件控件。`); }
      else if (message.type === 'captured') { captured = true; reportProgress(port, `已捕获 Facebook ${kind} 输入框：${message.accept || '(未声明 accept)'}；正在注入 ${file.name}。`); }
      else if (message.type === 'dispatched' && !resultDone) { resultDone = true; cleanup(); resultResolve({ file, accept: message.accept || '' }); }
      else if (message.type === 'error') fail(new Error(message.message || 'Facebook 文件桥接失败。'));
    }
    window.addEventListener('message', onMessage);
    window.postMessage({ channel: FILE_BRIDGE_CHANNEL, source: 'extension', type: 'arm', requestId, kind, file }, location.origin);
    return {
      ready, result,
      cancel(reason = '文件注入已取消') {
        window.postMessage({ channel: FILE_BRIDGE_CHANNEL, source: 'extension', type: 'cancel', requestId }, location.origin);
        fail(new Error(reason));
      }
    };
  }

  async function injectByPicker(file, kind, trigger, port, timeoutMs = 30000) {
    const capture = armFilePicker(file, kind, port, timeoutMs);
    try {
      await capture.ready;
      clickElement(trigger, kind === 'video' ? '添加视频' : '上传封面图片');
      const result = await capture.result;
      reportProgress(port, `✅ 已注入 ${kind === 'video' ? '视频' : '封面'}文件：${file.name}。`);
      return result;
    } catch (error) {
      capture.cancel(error?.message || String(error));
      throw error;
    }
  }

  function readEditableText(el) {
    return String(el?.innerText ?? el?.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
  }
  async function fillCaption(editor, caption, port) {
    const target = String(caption ?? '').replace(/\r\n?/g, '\n').trim();
    if (!target) throw new Error('CSV 的 tiktok视频描述为空。');
    if (!editor || !editor.isContentEditable || !isVisible(editor)) throw new Error('Facebook Reels 描述编辑框不可编辑或不可见。');
    if (readEditableText(editor)) throw new Error(`描述框不是空白（已有 ${readEditableText(editor).length} 字符），为避免覆盖旧文案而停止。`);
    editor.focus();
    if (document.activeElement !== editor) throw new Error('描述编辑框未能获得焦点。');
    const selection = window.getSelection();
    if (!selection) throw new Error('无法取得描述编辑框的文本选区。');
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    const transfer = new DataTransfer();
    transfer.setData('text/plain', target);
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer });
    editor.dispatchEvent(event);
    if (!event.defaultPrevented) throw new Error('Facebook 编辑器没有接管 Paste 事件；未回退使用 insertText。');
    reportProgress(port, `Facebook 编辑器已接管完整描述 Paste；核验 ${target.length} 字符。`);
    await waitUntil(() => {
      const current = document.querySelector('[role="textbox"][contenteditable="true"][aria-label="描述一下你的 Reels..."]');
      if (!current || readEditableText(current) !== target) return false;
      return current;
    }, 12000, 200, '描述文本完整回读');
    const current = document.querySelector('[role="textbox"][contenteditable="true"][aria-label="描述一下你的 Reels..."]');
    current.blur();
    await sleep(400);
    const actual = readEditableText(document.querySelector('[role="textbox"][contenteditable="true"][aria-label="描述一下你的 Reels..."]'));
    if (actual !== target) throw new Error(`描述失焦后回读不一致：${actual.length}/${target.length} 字符。`);
    reportProgress(port, `✅ 文案核验通过：${actual.length} 字符，失焦后内容一致。`);
    return actual;
  }

  function switchIsOn(el) {
    if (el instanceof HTMLInputElement) return el.checked;
    return el.getAttribute('aria-checked') === 'true';
  }
  function isRenderedSwitch(el) {
    // Facebook styles its switch input as a nearly transparent hit target
    // (opacity around 0.001). It is still the real, accessible control.
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      rect.width > 0 && rect.height > 0;
  }
  function findReelsSettingsScope() {
    const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')]
      .filter(el => {
        if (!el.isConnected) return false;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' &&
          rect.width > 0 && rect.height > 0 &&
          /Reels 设置/.test(normalize(el.innerText || el.textContent || ''));
      });
    let dialog = null;
    if (dialogs.length === 1) dialog = dialogs[0];
    else if (dialogs.length > 1) {
      const outermost = dialogs.filter(el => !dialogs.some(other => other !== el && other.contains(el)));
      if (outermost.length === 1) dialog = outermost[0];
    }
    if (!dialog) return null;

    const forms = [...dialog.querySelectorAll('[role="form"][aria-label="Reels"]')];
    if (forms.length === 1) return forms[0];
    if (forms.length > 1) return null;
    return dialog;
  }
  function findSettingsSwitch(label) {
    const scope = findReelsSettingsScope();
    if (!scope) return null;
    const matches = [...scope.querySelectorAll('[role="switch"]')]
      .filter(isRenderedSwitch)
      .filter(el => normalize(el.getAttribute('aria-label')) === normalize(label));
    return matches.length === 1 ? matches[0] : null;
  }
  async function ensureSwitchOff(label, port) {
    // Wait for the native settings form and switch to finish mounting. Do not
    // depend on opacity: Facebook's checkbox input is intentionally transparent.
    const control = await waitUntil(() => findSettingsSwitch(label), 15000, 250,
      `Reels 设置页「${label}」开关挂载`);

    const checkedBefore = switchIsOn(control);
    const ariaBefore = control.getAttribute('aria-checked');
    const opacity = getComputedStyle(control).opacity;
    reportProgress(port, `已定位开关「${label}」：checked=${checkedBefore}；aria-checked=${ariaBefore ?? '(无)'}；opacity=${opacity}。`);
    let verifiedControl = control;
        if (checkedBefore) {
      if (control.disabled || control.getAttribute('aria-disabled') === 'true') throw new Error(`开关「${label}」当前开启但不可关闭。`);
      control.click();
      // Facebook may replace the input node while React updates its state.
      verifiedControl = await waitUntil(() => {
        const current = findSettingsSwitch(label);
        return current && !switchIsOn(current) ? current : null;
      }, 5000, 150, `开关「${label}」关闭状态回读`);
    }
    if (switchIsOn(verifiedControl)) throw new Error(`开关「${label}」关闭后回读仍为开启。`);
    reportProgress(port, `✅ 已核验开关「${label}」为关闭状态（操作前：${checkedBefore ? '开启' : '关闭'}；${checkedBefore ? '已关闭' : '未操作'}）。`);
  }
  function findEditVideoDialog() {
    // Facebook's native Reels composer does not keep identical dialog markup
    // across all steps/builds. Prefer the visible dialog containing the editor
    // label, but also accept a dialog whose visible controls identify this step.
    const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')]
      .filter(isVisible);
    const matches = dialogs.filter(el => {
      const text = normalize(el.innerText || el.textContent || '');
      if (/编辑 Reels|修剪视频/.test(text)) return true;
      return [...el.querySelectorAll('button,[role="button"]')].some(button =>
        isVisible(button) && (normalize(button.innerText || '') === '隐藏式字幕' ||
          normalize(button.getAttribute('aria-label') || button.getAttribute('title') || '') === '隐藏式字幕')
      );
    });
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const outermost = matches.filter(el => !matches.some(other => other !== el && other.contains(el)));
      if (outermost.length === 1) return outermost[0];
      return matches.sort((a, b) => (b.innerText || b.textContent || '').length - (a.innerText || a.textContent || '').length)[0];
    }

    // Some Facebook builds temporarily remove role=dialog/aria-modal when
    // transitioning from upload to edit. Fall back only when the page itself
    // clearly identifies the edit-video step and exactly one visible caption
    // menu action exists; never guess among multiple page controls.
    const pageText = bodyText();
    const pageCaptionButtons = [...document.querySelectorAll('button,[role="button"]')]
      .filter(isVisible)
      .filter(el => normalize(el.innerText || '') === '隐藏式字幕' ||
        normalize(el.getAttribute('aria-label') || el.getAttribute('title') || '') === '隐藏式字幕');
    if (/编辑 Reels/.test(pageText) && /修剪视频/.test(pageText) && pageCaptionButtons.length === 1) {
      return document;
    }
    throw new Error(`无法定位 Facebook「编辑 Reels」弹窗：可见弹窗 ${dialogs.length} 个，符合编辑页特征 ${matches.length} 个，页面可见「隐藏式字幕」按钮 ${pageCaptionButtons.length} 个。`);
  }

  function findCaptionMenuButton(root) {
    const isCaptionAction = el => {
      const visibleText = normalize(el.innerText || '');
      const accessible = normalize(el.getAttribute('aria-label') || el.getAttribute('title') || '');
      return visibleText === '隐藏式字幕' || accessible === '隐藏式字幕';
    };
    const reduceNested = items => items.filter(el => !items.some(other =>
      other !== el && el.contains(other) && isCaptionAction(other)
    ));

    // First use the edit dialog selected by findEditVideoDialog().
    const scoped = root && root !== document
      ? [...root.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(isCaptionAction)
      : [...document.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(isCaptionAction);
    const reduced = reduceNested(scoped);
    if (reduced.length === 1) return reduced[0];

    // Facebook can expose an outer dialog wrapper that does not contain the
    // interactive controls, even though the visible Reels dialog does. In that
    // case, recover only from one exact, visible caption action inside one
    // clearly identified edit-Reels dialog. Never fall back to an arbitrary
    // page-wide text match or click when the result is ambiguous.
    const editDialogs = [...document.querySelectorAll('[role="dialog"]')]
      .filter(isVisible)
      .filter(dialog => {
        const text = normalize(dialog.innerText || dialog.textContent || '');
        return /编辑 Reels/.test(text) && /修剪视频/.test(text);
      });
    const globalCandidates = [...document.querySelectorAll('button,[role="button"]')]
      .filter(isVisible)
      .filter(isCaptionAction);
    const dialogScoped = globalCandidates.filter(button => editDialogs.some(dialog => dialog.contains(button)));
    const recovered = reduceNested(dialogScoped);
    if (editDialogs.length === 1 && recovered.length === 1) return recovered[0];

    const nearby = [...(root?.querySelectorAll?.('[role="button"],button') || [])]
      .filter(isVisible)
      .map(el => `${el.tagName}[${el.getAttribute('role') || ''}]「${normalize(el.innerText || '')}」`)
      .filter(value => /字幕/.test(value)).slice(0, 12);
    throw new Error(`「隐藏式字幕」菜单按钮定位失败：当前根节点候选 ${reduced.length} 个；编辑弹窗 ${editDialogs.length} 个；弹窗内精确候选 ${recovered.length} 个；根节点字幕相关按钮：${nearby.join(' | ') || '(无)'}。`);
  }

  function findAutoCaptionSwitch(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    const switches = [...root.querySelectorAll('input[type="checkbox"][role="switch"],[role="switch"]')]
      .filter(el => el.isConnected && !el.disabled && isRenderedSwitch(el));
    const related = switches.filter(el => {
      let node = el;
      for (let depth = 0; node && depth < 14; depth++, node = node.parentElement) {
        const text = normalize(node.innerText || '');
        if (text.includes('自动添加字幕') || text.includes('显示自动生成的字幕')) return true;
      }
      return false;
    });
    return related.length === 1 ? related[0] : null;
  }

  async function ensureAutoCaptionsOff(port) {
    // Facebook may replace the edit dialog and mount its controls after the
    // stage heading first appears. Re-query the live DOM on every poll instead
    // of searching once and retaining a possibly incomplete/stale dialog node.
    let root = await waitUntil(() => findEditVideoDialog(), 10000, 300, '编辑 Reels 弹窗稳定');
    const currentText = () => normalize(root === document ? bodyText() : (root.innerText || root.textContent || ''));

    // Use visible text only: hidden menu contents can remain in textContent while collapsed.
    if (!currentText().includes('自动添加字幕') && !currentText().includes('显示自动生成的字幕')) {
      reportProgress(port, '已进入编辑页，等待「隐藏式字幕」菜单按钮完成加载（每 300ms 检查，最长 10 秒）。');
      const menuButton = await waitUntil(() => {
        const liveRoot = findEditVideoDialog();
        return findCaptionMenuButton(liveRoot);
      }, 10000, 300, '编辑 Reels 页「隐藏式字幕」菜单按钮加载');
      // The node is obtained from a fresh root immediately before the one and
      // only click. If it is replaced before clickElement runs, stop safely.
      clickElement(menuButton, '隐藏式字幕菜单');
      reportProgress(port, '已点击「隐藏式字幕」菜单一次，等待自动字幕设置内容加载。');

      root = await waitUntil(() => {
        const liveRoot = findEditVideoDialog();
        const liveText = normalize(liveRoot === document ? bodyText() : (liveRoot.innerText || liveRoot.textContent || ''));
        return /自动添加字幕|显示自动生成的字幕/.test(liveText) ? liveRoot : null;
      }, 10000, 200, '隐藏式字幕菜单内容加载');
    } else {
      reportProgress(port, '「隐藏式字幕」设置菜单已经展开，直接检查自动字幕开关。');
    }

    // The switch can be mounted after its label and may be replaced during
    // React updates. Locate it from the current dialog each time.
    const control = await waitUntil(() => {
      const liveRoot = findEditVideoDialog();
      return findAutoCaptionSwitch(liveRoot);
    }, 10000, 200, '自动添加字幕开关加载');

    const before = switchIsOn(control);
    let verifiedControl = control;
    if (before) {
      if (control.disabled || control.getAttribute('aria-disabled') === 'true') throw new Error('自动添加字幕开关已开启但不可操作，停止进入下一页。');
      control.click();
      reportProgress(port, '已点击自动添加字幕开关一次，正在重新查询 Facebook 当前开关节点并核验关闭状态。');
      // Do not inspect the old control node: Facebook may replace it while
      // React applies the new state. Re-query and require a fresh OFF node.
      verifiedControl = await waitUntil(() => {
        const liveRoot = findEditVideoDialog();
        const currentControl = findAutoCaptionSwitch(liveRoot);
        return currentControl && !switchIsOn(currentControl) ? currentControl : null;
      }, 8000, 150, '自动添加字幕关闭状态回读（重新查询当前 DOM）');
    }
    if (switchIsOn(verifiedControl)) throw new Error('自动添加字幕开关未能关闭；未离开视频编辑页。');
    reportProgress(port, `✅ 自动添加字幕开关核验为关闭（操作前：${before ? '开启，已关闭' : '已关闭，无需操作'}）；不生成自动字幕。`);
  }

  function coverSignature(editButton) {
    if (!editButton) return '';
    let node = editButton;
    const parts = [];
    for (let i = 0; i < 5 && node; i++, node = node.parentElement) {
      for (const img of [...node.querySelectorAll('img')].slice(0, 5)) {
        parts.push(`${img.getAttribute('src') || ''}|${img.getAttribute('alt') || ''}|${img.getAttribute('data-visualcompletion') || ''}`);
      }
      if (parts.length) break;
    }
    return parts.join('::');
  }
  function visibleFileInputs(kind) {
    const pattern = kind === 'image' ? /image|jpe?g|png/i : /video|mp4|m4v/i;
    return [...document.querySelectorAll('input[type="file"]')].filter(el => {
      const accept = String(el.accept || '');
      return pattern.test(accept) && !el.disabled && !el.multiple;
    });
  }
  async function uploadCustomCover(file, port) {
    const editButton = findUniqueAction('编辑', { exact: true, required: true });
    const before = coverSignature(editButton);
    reportProgress(port, `打开封面编辑入口，准备上传固定封面 ${file.name}。`);

    // Some Facebook builds open the image picker directly from this button;
    // arm the MAIN-world bridge first so an OS file dialog is never allowed to appear.
    const firstCapture = armFilePicker(file, 'image', port, 9000);
    try {
      await firstCapture.ready;
      clickElement(editButton, '封面编辑');
      const firstResult = await Promise.race([
        firstCapture.result.then(value => ({ captured: true, value })),
        sleep(1800).then(() => ({ captured: false }))
      ]);
      if (firstResult.captured) {
        reportProgress(port, `✅ 封面编辑入口已直接接收图片：${file.name}。`);
      } else {
        firstCapture.cancel('封面编辑入口未直接调用文件选择器，改为检查编辑面板中的图片上传控件。');
        await sleep(350);
        const inputs = visibleFileInputs('image');
        if (inputs.length === 1) {
          setFileOnInput(inputs[0], file);
          reportProgress(port, `✅ 已向 Facebook 唯一图片输入框注入：${file.name}。`);
        } else if (inputs.length > 1) {
          throw new Error(`封面编辑面板存在 ${inputs.length} 个图片输入框，无法唯一判断。`);
        } else {
          const uploadButton = findUniqueAction('上传图片', { exact: false, contains: true, required: false }) ||
            findUniqueAction('上传照片', { exact: false, contains: true, required: false });
          if (!uploadButton) throw new Error('封面编辑面板中没有找到唯一图片输入框或「上传图片/上传照片」按钮。');
          await injectByPicker(file, 'image', uploadButton, port);
        }
      }
    } catch (error) {
      firstCapture.cancel(error?.message || String(error));
      throw error;
    }

    // Facebook opens a distinct thumbnail editor titled「编辑缩略图」after
    // the JPG is injected. The Reels caption editor remains behind this modal
    // and is not interactable until the modal's own「保存」button is clicked.
    const coverDialog = await waitUntil(() => {
      const matches = visibleDialogs().filter(el => /编辑缩略图/.test(textOf(el)));
      if (matches.length > 1) {
        throw new Error(`Facebook「编辑缩略图」弹窗出现 ${matches.length} 个，无法安全选择。`);
      }
      return matches.length === 1 ? matches[0] : null;
    }, 15000, 200, 'Facebook「编辑缩略图」保存窗口');

    const saveButton = findUniqueAction('保存', { exact: true, required: true, root: coverDialog });
    if (saveButton.disabled || saveButton.getAttribute('aria-disabled') === 'true') {
      throw new Error('Facebook「编辑缩略图」的保存按钮当前不可操作；尚未触发保存。');
    }

    // The file may be present in the editor before Facebook has finished
    // decoding/rendering its thumbnail. Let the preview settle before saving.
    reportProgress(port, '已定位封面弹窗内唯一的「保存」按钮；等待 Facebook 完成封面预览处理。');
    await sleep(1500);
    if (!saveButton.isConnected || !isVisible(saveButton)) {
      throw new Error('等待封面预览处理期间，「保存」按钮已消失；未执行保存。');
    }
    if (saveButton.disabled || saveButton.getAttribute('aria-disabled') === 'true') {
      throw new Error('封面预览处理后「保存」按钮仍不可操作；未执行保存。');
    }

    let saveClickEventSeen = false;
    const onSaveClick = event => {
      if (event.target === saveButton || saveButton.contains(event.target)) saveClickEventSeen = true;
    };
    saveButton.addEventListener('click', onSaveClick, true);
    try {
      clickElement(saveButton, '封面缩略图「保存」');
    } finally {
      saveButton.removeEventListener('click', onSaveClick, true);
    }
    if (!saveClickEventSeen) {
      throw new Error('已调用封面「保存」按钮，但未观察到按钮 click 事件；停止，不继续填写文案。');
    }
    reportProgress(port, '已触发封面「保存」按钮 click 事件；等待 Facebook 完成保存并关闭弹窗（最长 30 秒）。');

    // Do not use the thumbnail dialog's mounted/visible state as a success
    // criterion. Facebook can leave a stale dialog node behind even after Save
    // has applied the new cover and restored the Reels settings page.
    const captionEditorAfterSave = await waitUntil(() => {
      try { return findCaptionEditor(); } catch { return null; }
    }, 30000, 250, '封面保存后 Reels 描述编辑框重新显示');
    reportProgress(port, '✅ 封面保存后 Reels 描述编辑框已恢复；不再检查缩略图弹窗是否仍存在，继续填写文案。');

    // The preview signature is diagnostic only. It must not block the workflow:
    // Facebook may update the visible preview without changing the DOM attributes
    // used by coverSignature(). The user can still visually verify before submit.
    await sleep(1200);
    const updatedEdit = findUniqueAction('编辑', { exact: true, required: false });
    const after = coverSignature(updatedEdit || editButton);
    if (!before || !after) {
      reportProgress(port, '封面保存后描述编辑框已恢复；页面未提供可比较的封面预览指纹，请在最终提交前人工核对封面画面。');
    } else if (before === after) {
      reportProgress(port, '⚠️ 描述编辑框已恢复，但封面预览指纹未变化；不阻断流程，请在最终提交前人工确认封面确实为 01.jpg。');
    } else {
      reportProgress(port, '✅ 封面预览指纹已更新；继续填写文案，最终提交前仍可人工核对封面画面。');
    }
  }

  function setNativeValue(el, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('无法取得 input.value 原生 setter。');
    setter.call(el, String(value));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function parentContext(el) {
    let node = el;
    for (let i = 0; i < 6 && node; i++, node = node.parentElement) {
      const text = textOf(node);
      if (text.length && text.length < 180) return text;
    }
    return '';
  }
  function modalForSchedule() {
    const candidates = visibleDialogs().filter(el => /定时发布/.test(textOf(el)) && /日期/.test(textOf(el)) && /时间/.test(textOf(el)));
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) return candidates[candidates.length - 1];
    throw new Error('没有唯一定位到包含「定时发布 / 日期 / 时间」的排期弹窗。');
  }
  async function configureSchedule(schedule, port) {
    const scheduleButton = visibleActions().filter(el => textOf(el).includes('时间预设选项'));
    if (scheduleButton.length !== 1) throw new Error(`排期入口「时间预设选项」定位到 ${scheduleButton.length} 个。`);
    clickElement(scheduleButton[0], '时间预设选项');
    const modal = await waitUntil(() => {
      try { return modalForSchedule(); } catch { return null; }
    }, 10000, 200, 'Reels 排期弹窗');

    const laterRadios = [...modal.querySelectorAll('input[type="radio"]')].filter(el => el.value === 'SCHEDULE_FOR_LATER');
    if (laterRadios.length !== 1) throw new Error(`「定时发布」单选项定位到 ${laterRadios.length} 个。`);
    if (!laterRadios[0].checked) {
      laterRadios[0].click();
      await sleep(250);
    }
    if (!laterRadios[0].checked) throw new Error('未能选中「定时发布」。');

    const combos = [...modal.querySelectorAll('input[role="combobox"]')].filter(isVisible);
    const dateInputs = combos.filter(el => /日期/.test(parentContext(el)));
    const timeInputs = combos.filter(el => /时间/.test(parentContext(el)));
    if (dateInputs.length !== 1 || timeInputs.length !== 1) {
      throw new Error(`排期日期/时间控件不能唯一识别（日期 ${dateInputs.length}，时间 ${timeInputs.length}）。`);
    }
    const dateInput = dateInputs[0], timeInput = timeInputs[0];
    const dateValue = `${schedule.year}年${schedule.month}月${schedule.day}日`;
        const timeValue = `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;
    dateInput.focus();
    setNativeValue(dateInput, dateValue);
    dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    dateInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    dateInput.blur();
    await sleep(250);
    if (normalize(dateInput.value) !== dateValue) throw new Error(`日期字段回读不一致：实际「${dateInput.value}」，预期「${dateValue}」。`);

    // Match the successful manual path: focus the time field, select its
    // pre-filled value (Ctrl+A), enter the target time, then explicitly
    // confirm the exact suggestion with Enter. If Enter leaves the suggestion
    // open, click the unique exact option as a fallback. Never proceed merely
    // because the text box displays the requested value.
    if (!timeInput.isConnected || !isVisible(timeInput)) {
      throw new Error('设置时间前，时间输入框已失效或不可见；停止保存。');
    }
    timeInput.focus();
    timeInput.click();
    await sleep(100);

    // Reproduce Ctrl+A selection. Synthetic keyboard events cannot be trusted
    // browser-native events, so set the selection range explicitly as well.
    timeInput.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true
    }));
    timeInput.setSelectionRange(0, timeInput.value.length);
    timeInput.dispatchEvent(new KeyboardEvent('keyup', {
      key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true
    }));

    const timeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!timeSetter) throw new Error('无法取得时间输入框的原生 value setter。');
    timeSetter.call(timeInput, timeValue);
    timeInput.dispatchEvent(new InputEvent('input', {
      bubbles: true, composed: true, inputType: 'insertText', data: timeValue
    }));

    const normalizeTimeToken = token => {
      const [hour, minute] = token.split(':').map(Number);
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    };
    const readOptionDetails = el => {
      const fields = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
        .filter(Boolean).map(normalize);
      const tokens = fields.flatMap(value => [...value.matchAll(/(?:^|\D)(\d{1,2}:\d{2})(?!\d)/g)].map(match => normalizeTimeToken(match[1])));
      const rect = el.getBoundingClientRect();
      return {
        element: el,
        fields,
        matches: tokens.includes(timeValue),
        connected: el.isConnected,
        rect: `${Math.round(rect.width)}x${Math.round(rect.height)}`
      };
    };
    const findExactTimeOption = () => {
      const expanded = timeInput.getAttribute('aria-expanded') === 'true';
      const candidates = [...document.querySelectorAll('[role="listbox"] [role="option"], [role="option"]')]
        .filter(el => el.isConnected)
        .map(readOptionDetails)
        .filter(item => item.matches && (expanded || isVisible(item.element.closest('[role="listbox"]')) || isVisible(item.element)));
      if (candidates.length === 1) return { element: candidates[0].element, count: 1 };
      return { element: null, count: candidates.length };
    };
    const describeObservedOptions = () => [...document.querySelectorAll('[role="listbox"] [role="option"], [role="option"]')]
      .filter(el => el.isConnected).slice(0, 8).map(el => {
        const details = readOptionDetails(el);
        return `{text:${JSON.stringify(details.fields[0] || '')}, aria:${JSON.stringify(normalize(el.getAttribute('aria-label')))}, title:${JSON.stringify(normalize(el.getAttribute('title')))}, rect:${details.rect}}`;
      }).join('; ') || '(未检测到 role=option)';

    if (normalize(timeInput.value) !== timeValue) {
      throw new Error(`输入目标时间后回读不一致：实际「${normalize(timeInput.value)}」，预期「${timeValue}」。`);
    }
    reportProgress(port, `已模拟点击时间框并执行 Ctrl+A，再输入「${timeValue}」；等待 Facebook 弹出精确时间候选项。`);

    let option = null;
    let observedOptions = '(尚无候选项)';
    const optionDeadline = Date.now() + 6000;
    while (Date.now() < optionDeadline) {
      const found = findExactTimeOption();
      if (found.count > 1) throw new Error(`时间候选列表中「${timeValue}」匹配到 ${found.count} 个选项，无法安全确认。`);
      if (found.element) { option = found.element; break; }
      observedOptions = describeObservedOptions();
      await sleep(150);
    }
    if (!option) {
      throw new Error(`Facebook 未弹出精确时间候选项「${timeValue}」；输入框虽然显示「${normalize(timeInput.value)}」，但不能证明 Facebook 已接收时间。观察到的候选项：${observedOptions}。停止保存。`);
    }
    if (timeInput.getAttribute('aria-expanded') !== 'true' && !isVisible(option.closest('[role="listbox"]')) && !isVisible(option)) {
      throw new Error(`精确时间候选项「${timeValue}」已找到，但候选列表未处于可见状态；停止保存。`);
    }
    if (!option.isConnected || !isVisible(option)) {
      throw new Error(`精确时间候选项「${timeValue}」在确认前已失效或不可见；停止保存。`);
    }

    reportProgress(port, `✅ Facebook 已弹出精确时间候选项「${timeValue}」。先模拟人工按下 Enter 确认。`);
    const enterInit = {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true
    };
    timeInput.dispatchEvent(new KeyboardEvent('keydown', enterInit));
    timeInput.dispatchEvent(new KeyboardEvent('keypress', enterInit));
    timeInput.dispatchEvent(new KeyboardEvent('keyup', enterInit));

    // Give Facebook's combobox time to accept Enter and collapse its list.
    await sleep(500);
    const listClosedAfterEnter = timeInput.getAttribute('aria-expanded') !== 'true' &&
      [...modal.querySelectorAll('[role="listbox"]')].filter(isVisible).length === 0;
    if (listClosedAfterEnter) {
      if (normalize(timeInput.value) !== timeValue) {
        throw new Error(`Enter 确认后时间输入框值发生变化：实际「${normalize(timeInput.value)}」，预期「${timeValue}」；停止保存。`);
      }
      reportProgress(port, `✅ Enter 后候选列表已关闭，时间框仍为「${timeValue}」；继续核验「完成」按钮。`);
    } else {
      const fresh = findExactTimeOption();
      if (fresh.count !== 1 || !fresh.element || !fresh.element.isConnected || !isVisible(fresh.element)) {
        throw new Error(`Enter 后候选列表仍未关闭，且无法唯一定位精确候选项「${timeValue}」；停止保存。`);
      }
      reportProgress(port, `Enter 未关闭候选列表；改用鼠标点击唯一精确候选项「${timeValue}」。`);
      clickElement(fresh.element, `时间候选项「${timeValue}」`);
      await sleep(400);
      const listClosedAfterClick = timeInput.getAttribute('aria-expanded') !== 'true' &&
        [...modal.querySelectorAll('[role="listbox"]')].filter(isVisible).length === 0;
      if (!listClosedAfterClick) {
        throw new Error(`点击精确时间候选项「${timeValue}」后，Facebook 候选列表仍未关闭；停止保存。`);
      }
      if (normalize(timeInput.value) !== timeValue) {
        throw new Error(`点击候选项后时间输入框值发生变化：实际「${normalize(timeInput.value)}」，预期「${timeValue}」；停止保存。`);
      }
      reportProgress(port, `✅ 鼠标点击候选项后列表已关闭，时间确认值为「${timeValue}」。`);
    }

    const complete = await waitUntil(() => {
      const buttons = [...modal.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(el => textOf(el) === '完成' || el.getAttribute('aria-label') === '完成');
      if (buttons.length !== 1) return null;
      const button = buttons[0];
      if (button.disabled || button.getAttribute('aria-disabled') === 'true' || button.getAttribute('tabindex') === '-1') return null;
      return button;
    }, 10000, 200, '排期弹窗「完成」按钮解锁');
    if (!dateInput.isConnected || !timeInput.isConnected || !isVisible(dateInput) || !isVisible(timeInput) ||
        normalize(dateInput.value) !== dateValue || normalize(timeInput.value) !== timeValue) {
      throw new Error(`点击「完成」前再次核验失败：日期「${normalize(dateInput.value)}」（预期 ${dateValue}），时间「${normalize(timeInput.value)}」（预期 ${timeValue}）。未点击完成。`);
    }
    reportProgress(port, `✅ 排期字段再次回读一致：${dateValue} ${timeValue}；「完成」按钮已解锁。`);
    clickElement(complete, '排期弹窗「完成」');
    reportProgress(port, `已点击「完成」；不再等待排期弹窗关闭，直接核验主页面时间摘要「${timeValue}」。`);
    const summary = await waitUntil(() => {
      const matches = visibleActions().filter(el =>
        textOf(el).includes('时间预设选项') && textOf(el).includes(timeValue)
      );
      return matches.length === 1 ? matches[0] : null;
    }, 15000, 250, '主页面排期摘要目标时间回读');
    reportProgress(port, `✅ 主页面排期摘要已核验目标时间：${textOf(summary)}。`);
  }

  function findCaptionEditor() {
    const scope = findReelsSettingsScope();
    if (!scope) throw new Error('当前没有可见的 Facebook Reels 设置表单。');
    const editors = [...scope.querySelectorAll('[role="textbox"][contenteditable="true"][aria-label="描述一下你的 Reels..."]')].filter(isVisible);
    if (editors.length !== 1) throw new Error(`最终 Reels 描述框定位到 ${editors.length} 个，无法继续。`);
    return editors[0];
  }
  async function waitForStage(pattern, label) {
    return await waitUntil(() => {
      const root = findComposerRoot();
      const text = textOf(root) || bodyText();
      return pattern.test(text) ? root : null;
    }, 90000, 400, label);
  }

  async function runFacebook(payload, videoFile, coverFile, port) {
    let finalSubmitClicked = false;
    try {
      if (location.hostname !== 'www.facebook.com') throw new Error(`当前域名不是 www.facebook.com：${location.href}`);
      if (Intl.DateTimeFormat().resolvedOptions().timeZone !== 'Asia/Shanghai') throw new Error(`浏览器时区为 ${Intl.DateTimeFormat().resolvedOptions().timeZone}，预期 Asia/Shanghai。`);
      if (!(videoFile instanceof File) || !/\.mp4$/i.test(videoFile.name) || !videoFile.size) throw new Error('没有收到有效 MP4 File 对象。');
      if (!(coverFile instanceof File) || !/\.jpe?g$/i.test(coverFile.name) || !coverFile.size) throw new Error('没有收到有效 JPG File 对象。');
      if (!String(payload.caption || '').trim()) throw new Error('CSV 描述为空。');
      if (!payload.schedule || !Number.isInteger(payload.schedule.year)) throw new Error('排期数据无效。');
      const state = inspectComposer();
      if (!state.composerReady) {
        throw new Error(`当前不是 Facebook 原生 Reels「创建 Reels」第一页。每次任务都从第一页重新上传；请关闭当前弹窗，刷新 Facebook 页面，再打开新的空白 Reels 创建弹窗。当前页面：${state.diagnostics}`);
      }
      reportProgress(port, `已确认 Facebook 原生 Reels 创建弹窗：${state.diagnostics}`);

      // Page 1: every run starts with a fresh, blank Reels composer and uploads
      // the selected MP4 once. Do not process an in-progress editor from a later step.
      const videoContext = reelsUploadContext(getActiveComposerRoot());
      if (videoContext.forms.length !== 1 || videoContext.inputs.length !== 1) {
        throw new Error(`Facebook 的 [role="form"][aria-label="Reels"] 中 MP4 输入框定位到 ${videoContext.inputs.length} 个（Reels 表单 ${videoContext.forms.length} 个）；拒绝选择首页创建帖子、辅助上传或页面级输入框。`);
      }
      const videoInput = videoContext.inputs[0];
      reportProgress(port, `✅ 已唯一定位 Reels 专用视频输入框：role=form aria-label=Reels；accept=${videoInput.accept || '(empty)'}。开始注入：${videoFile.name}（${(videoFile.size / 1024 / 1024).toFixed(2)} MB）。`);
      setFileOnInput(videoInput, videoFile);
      reportProgress(port, `✅ MP4 文件已写入 Facebook 文件输入框并触发 input/change：${videoFile.name}。等待上传及安全检查。`);
      await waitUntil(() => /你的 Reels 可以安全发布了[！!]?/.test(bodyText()), 8 * 60 * 1000, 600, '视频上传与安全检查提示「你的 Reels 可以安全发布了」');
      reportProgress(port, '✅ Facebook 已显示「你的 Reels 可以安全发布了！」；进入视频编辑页。');
      clickElement(findUniqueAction('下一页', { exact: true }), '第一页下一页');

      // Page 2: do not trim or modify the uploaded video. Explicitly keep
      // Meta's automatic-caption switch OFF as requested; no SRT is uploaded.
      await waitForStage(/编辑 Reels/, '编辑 Reels 页面');
      reportProgress(port, '已进入「编辑 Reels」页；不修剪视频、不上传 SRT、不改变画面。正在核验自动字幕开关。');
      await ensureAutoCaptionsOff(port);
      clickElement(findUniqueAction('下一页', { exact: true }), '视频编辑页下一页');

      // Page 3: native caption, custom thumbnail, default visibility and selected settings.
      await waitForStage(/Reels 设置/, 'Reels 设置页面');
      await ensureSwitchOff('添加 AI 标签', port);
      await ensureSwitchOff('速推 Reels 开关', port);
      reportProgress(port, '受众保持公开默认值；合作、合拍/原声、群组和快拍保持页面默认设置。');
      await uploadCustomCover(coverFile, port);
      const editorAfterCoverSave = await waitUntil(() => {
        try { return findCaptionEditor(); } catch { return null; }
      }, 25000, 250, '封面保存后 Reels 描述编辑框');
      await fillCaption(editorAfterCoverSave, payload.caption, port);

      // Keep all the user-selected defaults and verify the two switches that must stay OFF.
      await ensureSwitchOff('添加 AI 标签', port);
      await ensureSwitchOff('速推 Reels 开关', port);
      const captionCheck = readEditableText(findCaptionEditor());
      if (captionCheck !== String(payload.caption).replace(/\r\n?/g, '\n').trim()) throw new Error('最终提交前文案回读与 CSV 不一致。');
      reportProgress(port, `准备排期：${payload.schedule.date} ${String(payload.schedule.hour).padStart(2, '0')}:${String(payload.schedule.minute).padStart(2, '0')}（Asia/Shanghai）。`);
      await configureSchedule(payload.schedule, port);

      // Final pre-submit verification: the exact native caption remains; switches remain OFF.
      if (readEditableText(findCaptionEditor()) !== String(payload.caption).replace(/\r\n?/g, '\n').trim()) throw new Error('排期设置后文案发生变化；未提交。');
      await ensureSwitchOff('添加 AI 标签', port);
      await ensureSwitchOff('速推 Reels 开关', port);
      const finalButton = findUniqueAction('定时', { exact: true, required: true });
      reportProgress(port, `最终预检通过：文案 ${captionCheck.length} 字符；排期 ${payload.schedule.raw}；封面文件 ${coverFile.name} 已注入。`);

      const approved = await new Promise(resolve => {
        let settled = false;
        const timer = setTimeout(() => finish(false), 120000);
        const finish = value => { if (settled) return; settled = true; clearTimeout(timer); port.onMessage.removeListener(onAuthorize); resolve(value); };
        const onAuthorize = message => { if (message?.type === 'authorize-submit') finish(message.approved === true); };
        port.onMessage.addListener(onAuthorize);
        try { port.postMessage({ type: 'before-submit', localId: payload.localId, schedule: payload.schedule.raw, captionLength: captionCheck.length, coverName: coverFile.name }); }
        catch { finish(false); }
      });
      if (!approved) return { success: false, finalSubmitClicked: false, uncertain: false, reason: '最终提交未获用户确认；没有点击「定时」。' };

      // The final scheduling action is deliberately clicked once only.
      const baseline = bodyText();
      clickElement(finalButton, '最终「定时」提交');
      finalSubmitClicked = true;
      try { port.postMessage({ type: 'final-submit-clicked' }); } catch {}
      reportProgress(port, '已点击最终「定时」按钮一次；正在等待 Facebook 返回明确的预约成功提示，不会再次点击。');
      const success = await waitUntil(() => {
        const current = bodyText();
        const newText = current.replace(baseline, '');
        if (/预约成功|已安排|已排期|已定时|安排成功|已添加到计划|已添加到日程|Scheduled|Your reel is scheduled|Your Reel has been scheduled/i.test(newText)) return { evidence: newText.slice(-500) };
        return null;
      }, 35000, 700, 'Facebook 最终预约成功提示').catch(() => null);
      if (success) return { success: true, finalSubmitClicked: true, evidence: success.evidence };
      return {
        success: false,
        finalSubmitClicked: true,
        uncertain: true,
        reason: '最终「定时」按钮已点击一次，但 Facebook 没有返回可唯一识别的成功提示。请到 Facebook 计划内容/日程本核对；不要重新提交。'
      };
    } catch (error) {
      return { success: false, finalSubmitClicked, clicked: finalSubmitClicked, uncertain: finalSubmitClicked, reason: error?.message || String(error) };
    }
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'facebook-reels-workflow') return;
    const state = inspectComposer();
    try {
      port.postMessage({
        type: 'ready',
        scriptVersion: '0.1.5',
        href: location.href,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        stage: state.stage,
        composerReady: state.composerReady,
        diagnostics: state.diagnostics
      });
    } catch { return; }
    let busy = false;
    port.onMessage.addListener(async message => {
      if (message?.type !== 'run-facebook-v0.1.5') return;
      if (busy || window.__LRX_FACEBOOK_REELS_PAGE_TASK_ACTIVE__) {
        // A duplicate listener must stay silent: sending a second `done` could
        // close the side-panel connection while the first listener is working.
        return;
      }
      busy = true;
      window.__LRX_FACEBOOK_REELS_PAGE_TASK_ACTIVE__ = true;
      try {
        const result = await runFacebook(message.payload || {}, message.videoFile, message.coverFile, port);
        port.postMessage({ type: 'done', result });
      } catch (error) {
        port.postMessage({ type: 'done', result: { success: false, reason: error?.message || String(error) } });
      } finally {
        busy = false;
        window.__LRX_FACEBOOK_REELS_PAGE_TASK_ACTIVE__ = false;
      }
    });
  });
})();