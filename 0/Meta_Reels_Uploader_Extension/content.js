(() => {
  'use strict';

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const uiPause = () => sleep(350 + Math.floor(Math.random() * 450));
  const PAGE_TRANSITION_TIMEOUT_MS = 90000;
  const PAGE_TRANSITION_POLL_MS = 500;
  const PAGE_TRANSITION_LOG_INTERVAL_MS = 5000;
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const textOf = el => normalize(el?.innerText || el?.textContent || '');
  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' &&
      style.opacity !== '0' && el.getClientRects().length > 0;
  };
  const sleepText = () => normalize(document.body?.innerText || '');

  function reportProgress(report, message) {
    report({ type: 'progress', message });
  }

  function assertMetaPage() {
    if (location.hostname !== 'business.facebook.com') {
      throw new Error(`当前域名不是 business.facebook.com：${location.href}`);
    }
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timezone !== 'Asia/Shanghai') {
      throw new Error(`浏览器时区为 ${timezone}，预期 Asia/Shanghai。为避免 Meta 排期偏移，本次没有继续。`);
    }
    const text = sleepText();
    if (!/Reels|短视频/i.test(text) || !/创建|发布|分享/i.test(text)) {
      throw new Error('当前页面不像 Meta Reels 创建流程。请先打开「创建 Reels」页面，再启动插件。');
    }
  }

  async function waitUntil(test, timeoutMs = 10000, intervalMs = 200, label = '页面状态') {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await test();
        if (value) return value;
      } catch (error) { lastError = error; }
      await sleep(intervalMs);
    }
    if (lastError) throw lastError;
    throw new Error(`等待${label}超时（${Math.round(timeoutMs / 1000)} 秒）`);
  }

  function clickElement(el, label) {
    if (!el || !isVisible(el)) throw new Error(`${label}不可见，未点击`);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      throw new Error(`${label}当前不可用，未点击`);
    }
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
  }

  function visibleActionElements() {
    return [...document.querySelectorAll('button,[role="button"],[role="menuitem"],label')]
      .filter(isVisible);
  }

  function findActionByText(target, { exact = true, required = true } = {}) {
    const wanted = normalize(target);
    const matches = visibleActionElements().filter(el => {
      const text = textOf(el) || normalize(el.getAttribute('aria-label'));
      return exact ? text === wanted : text.includes(wanted);
    });
    // Prefer the most specific/lowest-level target when nested wrappers expose the same label.
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other) &&
      (textOf(other) === wanted || normalize(other.getAttribute('aria-label')) === wanted)));
    if (reduced.length === 1) return reduced[0];
    if (reduced.length > 1) {
      reduced.sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
      const first = reduced[0], second = reduced[1];
      const a = first.getBoundingClientRect(), b = second.getBoundingClientRect();
      if (Math.abs(a.width * a.height - b.width * b.height) > 4) return first;
    }
    if (!reduced.length && !required) return null;
    throw new Error(`${labelForAction(target)}定位不唯一或不存在：找到 ${reduced.length} 个可见候选`);
  }

  function labelForAction(target) { return `「${target}」`; }

  function allVisibleSwitches(label) {
    return [...document.querySelectorAll('input[role="switch"], [role="switch"]')]
      .filter(isVisible)
      .filter(el => normalize(el.getAttribute('aria-label')) === normalize(label));
  }

  function switchDomDiagnostics(label) {
    const matches = [...document.querySelectorAll('input[role="switch"], [role="switch"]')]
      .filter(el => normalize(el.getAttribute('aria-label')) === normalize(label));
    if (!matches.length) return '同名 DOM 节点=0';
    return `同名 DOM 节点=${matches.length}；` + matches.map(el => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return `${el.tagName}#${el.id || '-'} 可见=${isVisible(el)} aria-checked=${el.getAttribute('aria-checked') || ''} opacity=${style.opacity} rect=${Math.round(rect.width)}x${Math.round(rect.height)}`;
    }).join(' / ');
  }

  async function waitForUniqueVisibleSwitch(label, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const matches = allVisibleSwitches(label);
      if (matches.length > 1) {
        throw new Error(`开关「${label}」定位不唯一：${matches.length} 个`);
      }
      if (matches.length === 1) return matches[0];
      await sleep(200);
    }
    throw new Error(`等待开关「${label}」出现超时（${Math.round(timeoutMs / 1000)} 秒）；${switchDomDiagnostics(label)}`);
  }

  async function ensureSwitch(label, expected, { required = true, report = () => {} } = {}) {
    let matches = allVisibleSwitches(label);
    if (matches.length > 1) throw new Error(`开关「${label}」定位不唯一：${matches.length} 个`);
    let control = matches[0] || null;
    if (!control) {
      if (!required) {
        reportProgress(report, `可选开关「${label}」当前页面不存在，保持页面默认设置。`);
        return null;
      }
      const startedAt = Date.now();
      control = await waitForUniqueVisibleSwitch(label);
      const waitedMs = Date.now() - startedAt;
      if (waitedMs >= 600) {
        reportProgress(report, `开关「${label}」延迟 ${Math.round(waitedMs / 1000)} 秒出现，已重新定位。`);
      }
    }

    const read = target => target.getAttribute('aria-checked') === 'true' ||
      (target instanceof HTMLInputElement && target.checked);
    if (read(control) !== expected) {
      if (control.disabled || control.getAttribute('aria-disabled') === 'true') {
        throw new Error(`开关「${label}」状态不符合要求，且当前不可操作`);
      }
      control.click();
      await uiPause();
    }
    // Meta may replace switch nodes during a React render; always reacquire the
    // current node before confirming its state instead of reading a stale node.
    const ok = await waitUntil(() => {
      const current = allVisibleSwitches(label);
      if (current.length !== 1) return false;
      control = current[0];
      return read(control) === expected;
    }, 3000, 120, `开关「${label}」回读`).catch(() => false);
    if (!ok) throw new Error(`开关「${label}」状态回读不一致，预期 ${expected ? '开启' : '关闭'}；${switchDomDiagnostics(label)}`);
    reportProgress(report, `✅ 开关已核验：${label}=${expected ? '开启' : '关闭'}`);
    return control;
  }

  function getFileAcceptKind(input) {
    const accept = String(input.accept || '').toLowerCase();
    if (!accept) return 'unknown';
    if (accept.includes('image')) return 'image';
    if (accept.includes('video') || accept.includes('mp4')) return 'video';
    return 'other';
  }

  function assignFileToInput(input, file) {
    if (!(file instanceof File)) throw new Error('收到的媒体对象不是 File');
    if (!input || input.type !== 'file' || input.disabled) throw new Error('Meta 文件输入框不存在或不可用');
    if (input.multiple) throw new Error('Meta 当前文件输入框允许多选；为避免额外媒体混入，本次停止');
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(input, transfer.files);
    else input.files = transfer.files;
    const actual = input.files?.length === 1 ? input.files[0] : null;
    if (!actual || actual.name !== file.name || actual.size !== file.size) {
      throw new Error(`Meta 文件输入框回读不一致：预期 ${file.name} / ${file.size} bytes`);
    }
    return actual;
  }

  // The Meta composer may create a detached <input type="file"> and call
  // input.click()/showPicker(). A document click listener cannot see events
  // from a detached node, so the MAIN-world bridge intercepts the native method
  // and injects the original File before Meta's picker is opened.
  const FILE_BRIDGE_CHANNEL = 'LRX_META_FILE_BRIDGE_V1';

  function armFilePicker(file, expectedKind, report, timeoutMs = 20000) {
    let readyResolve, readyReject, resultResolve, resultReject;
    let armedSettled = false, resultSettled = false;
    let sawCapture = false;
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const result = new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
    // The result may reject before the caller reaches `await result` (for example,
    // if MAIN-world bridge initialization fails); attach a handler to avoid a
    // transient unhandled-rejection warning while preserving the original promise.
    result.catch(() => {});

    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
    };
    const fail = error => {
      if (!armedSettled) {
        armedSettled = true;
        readyReject(error);
      }
      if (!resultSettled) {
        resultSettled = true;
        cleanup();
        resultReject(error);
      }
    };
    const timer = setTimeout(() => {
      const detail = sawCapture
        ? '文件输入框已被捕获，但 Meta change 事件没有完成回报'
        : '20 秒内没有观察到 Meta 调用文件输入框 click()/showPicker()；未确认文件注入，未继续上传流程';
      fail(new Error(`等待 Meta ${expectedKind === 'image' ? '图片' : '视频'}文件控件超时：${detail}`));
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window || event.origin !== location.origin) return;
      const message = event.data;
      if (!message || message.channel !== FILE_BRIDGE_CHANNEL ||
          message.source !== 'page' || message.requestId !== requestId) return;

      if (message.type === 'armed') {
        if (!armedSettled) {
          armedSettled = true;
          readyResolve(true);
          reportProgress(report, `MAIN 页面桥接已就绪，等待 Meta ${expectedKind === 'image' ? '图片' : '视频'}文件输入框调用。`);
        }
        return;
      }
      if (message.type === 'captured') {
        sawCapture = true;
        reportProgress(report,
          `已捕获 Meta ${expectedKind === 'image' ? '图片' : '视频'}文件控件：accept=${message.accept || '(empty)'}，multiple=${message.multiple}，connected=${message.connected}。正在注入 ${file.name}。`);
        return;
      }
      if (message.type === 'dispatched') {
        if (resultSettled) return;
        resultSettled = true;
        cleanup();
        reportProgress(report, `✅ 已将原始 File 注入 Meta 文件控件并触发 change：${file.name}。`);
        resultResolve({ input: null, accept: message.accept || '', multiple: !!message.multiple, file });
        return;
      }
      if (message.type === 'error') {
        fail(new Error(message.message || `Meta ${expectedKind}文件控件注入失败`));
      }
    }

    window.addEventListener('message', onMessage);
    try {
      window.postMessage({
        channel: FILE_BRIDGE_CHANNEL,
        source: 'extension',
        type: 'arm',
        requestId,
        kind: expectedKind,
        file
      }, location.origin);
    } catch (error) {
      fail(new Error(`无法把 ${file.name} 传递给 Meta 页面桥接：${error.message}`));
    }

    return {
      ready,
      result,
      cancel(reason = 'Meta 文件注入已取消') {
        try {
          window.postMessage({
            channel: FILE_BRIDGE_CHANNEL,
            source: 'extension',
            type: 'cancel',
            requestId
          }, location.origin);
        } catch {}
        fail(new Error(reason));
      }
    };
  }

  function uploadTargetDiagnostics() {
    const keywords = /上传|视频|照片|影音内容|媒体内容|upload|video|photo/i;
    const controls = [...document.querySelectorAll('button,[role="button"],[tabindex],[aria-label],[data-testid],input[type="file"],label')]
      .filter(isVisible)
      .map(el => {
        const rect = el.getBoundingClientRect();
        const text = normalize(textOf(el) || el.getAttribute('aria-label') || el.getAttribute('title'));
        if (!keywords.test(text) && !keywords.test(String(el.getAttribute('aria-label') || '')) &&
            !keywords.test(String(el.getAttribute('data-testid') || ''))) return null;
        return {
          tag: el.tagName,
          role: el.getAttribute('role') || '',
          aria: normalize(el.getAttribute('aria-label')),
          testId: normalize(el.getAttribute('data-testid')),
          text: text.slice(0, 90),
          rect: `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`
        };
      })
      .filter(Boolean)
      .slice(0, 12);
    const lines = (document.body?.innerText || '').split(/\n+/).map(normalize)
      .filter(line => keywords.test(line)).slice(0, 12);
    return `页面相关文字：${lines.join(' | ') || '(无)'}；控件：${controls.map(x =>
      `${x.tag}[${x.role || '-'}] ${x.aria || x.testId || x.text || '-'} @${x.rect}`
    ).join('；') || '(无)'}`;
  }

  function findUploadVideoTrigger({ throwOnFailure = true } = {}) {
    // The explanatory text "上传视频或照片来创建 Reels" is not a control.
    // The actual action is the exact "添加视频" button (Meta renders it as
    // a DIV[role="button"] in the currently observed composer).
    const candidates = [...document.querySelectorAll('button,[role="button"]')]
      .filter(isVisible)
      .filter(el => {
        const text = normalize(textOf(el));
        const aria = normalize(el.getAttribute('aria-label'));
        const title = normalize(el.getAttribute('title'));
        return /^(添加视频|add video)$/i.test(text) ||
          /^(添加视频|add video)$/i.test(aria) ||
          /^(添加视频|add video)$/i.test(title);
      });

    // If Meta nests equivalent action wrappers, retain the innermost actual
    // button. Never fall back to clicking the surrounding explanatory text.
    const reduced = candidates.filter(el => !candidates.some(other =>
      other !== el && el.contains(other)
    ));

    if (reduced.length === 1) {
      const button = reduced[0];
      if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
        if (!throwOnFailure) return null;
        throw new Error('Meta「添加视频」按钮当前不可用，未点击。');
      }
      return button;
    }

    if (!throwOnFailure) return null;
    throw new Error(
      `无法唯一定位 Meta「添加视频」按钮：找到 ${reduced.length} 个可见精确匹配。` +
      uploadTargetDiagnostics()
    );
  }

  async function waitForUploadVideoTrigger(report, timeoutMs = 12000) {
    reportProgress(report, '正在等待 Meta Reels「添加视频」按钮加载…');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const trigger = findUploadVideoTrigger({ throwOnFailure: false });
      if (trigger) {
        reportProgress(report, '已唯一定位 Meta Reels「添加视频」按钮。');
        return trigger;
      }
      await sleep(350);
    }
    const trigger = findUploadVideoTrigger({ throwOnFailure: true });
    reportProgress(report, '已唯一定位 Meta Reels「添加视频」按钮。');
    return trigger;
  }

  function visibleFileInputs(kind) {
    return [...document.querySelectorAll('input[type="file"]')]
      .filter(el => el.isConnected && !el.disabled)
      .filter(el => {
        const accept = getFileAcceptKind(el);
        return accept === 'unknown' || accept === kind;
      });
  }

  async function triggerAndInjectFile({ file, kind, trigger, report, forcePickerTrigger = false }) {
    const existing = forcePickerTrigger ? [] : visibleFileInputs(kind);
    if (existing.length === 1) {
      const input = existing[0];
      const actual = assignFileToInput(input, file);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      reportProgress(report, `已向当前可用的 Meta ${kind === 'image' ? '图片' : '视频'}输入框注入：${actual.name}`);
      return { input, file: actual, accept: input.accept, multiple: input.multiple };
    }
    if (existing.length > 1) {
      throw new Error(`Meta 页面存在 ${existing.length} 个可用文件输入框，无法安全判断用途`);
    }
    const capture = armFilePicker(file, kind, report);
    try {
      // Wait for the MAIN-world method hook before clicking the React-managed
      // upload area; otherwise a transient detached input could open the OS picker.
      await capture.ready;
      clickElement(trigger, kind === 'image' ? '上传图片' : '视频上传区域');
      return await capture.result;
    } catch (error) {
      capture.cancel(error?.message || String(error));
      throw error;
    }
  }

  function textHasUploadedVideo(fileName) {
    const text = sleepText();
    return text.includes(fileName) && /100\s*%/.test(text);
  }

  async function uploadVideoIfNeeded(videoFile, report) {
    const currentText = sleepText();
    const sameVideoAlreadyPresent = currentText.includes(videoFile.name);
    if (!sameVideoAlreadyPresent) {
      const anyUploadedVideo = currentText.match(/[A-Za-z0-9 _&()'’-]+\.mp4/i);
      if (anyUploadedVideo && !currentText.includes('上传视频或照片来创建 Reels')) {
        throw new Error(`页面已存在其他视频「${anyUploadedVideo[0]}」，与本条预期 ${videoFile.name} 不同；没有覆盖或重新上传。`);
      }

      const existingInputs = visibleFileInputs('video');
      if (existingInputs.length > 1) {
        throw new Error(`Meta 页面当前有 ${existingInputs.length} 个可用视频文件输入框，无法安全判断用途。`);
      }
      const trigger = existingInputs.length === 1 ? null : await waitForUploadVideoTrigger(report);
      reportProgress(report, `开始上传视频：${videoFile.name}（${(videoFile.size / 1024 / 1024).toFixed(2)}MB）`);
      await triggerAndInjectFile({ file: videoFile, kind: 'video', trigger, report });
    } else {
      reportProgress(report, `页面已存在本条视频文件：${videoFile.name}；不重新注入，继续观察上传进度。`);
    }

    let lastProgress = '';
    let stableCompleteCount = 0;
    const deadline = Date.now() + 8 * 60 * 1000;
    while (Date.now() < deadline) {
      const text = sleepText();
      const progressValues = [...document.querySelectorAll('[role="progressbar"], [aria-valuenow]')]
        .filter(isVisible)
        .map(el => Number(el.getAttribute('aria-valuenow')))
        .filter(Number.isFinite);
      const hasText100 = /100\s*%/.test(text);
      const hasProgress100 = progressValues.some(value => value >= 100);
      const state = `${progressValues.join(',')}|${hasText100 ? 'text=100%' : ''}`;
      if (state !== lastProgress && state.trim()) {
        reportProgress(report, `Meta 视频上传进度观察：${state}`);
        lastProgress = state;
      }
      if (/(上传失败|无法上传)/.test(text)) {
        throw new Error(`Meta 视频上传显示异常：${text.slice(-500)}`);
      }

      const complete = text.includes(videoFile.name) && (hasText100 || hasProgress100);
      stableCompleteCount = complete ? stableCompleteCount + 1 : 0;
      if (stableCompleteCount >= 2) {
        reportProgress(report, `✅ 视频文件传输已达到 100% 并连续确认两次：${videoFile.name}。版权检查可能仍在后台进行，先处理描述和封面。`);
        return;
      }
      await sleep(700);
    }
    throw new Error('等待 Meta 视频文件传输达到 100% 超时。没有点击下一页或最终预约按钮，也不会自动重传。');
  }

  async function waitForVideoCopyrightCheck(videoFile, report) {
    reportProgress(report, `描述和封面处理完成；现在等待 Meta 版权检查结果：${videoFile.name}`);
    const startedAt = Date.now();
    const deadline = startedAt + 8 * 60 * 1000;
    let nextLogAt = startedAt + PAGE_TRANSITION_LOG_INTERVAL_MS;
    while (Date.now() < deadline) {
      const text = sleepText();
      if (/(检测到版权问题|存在版权问题|版权检查失败|无法发布)/.test(text)) {
        throw new Error(`Meta 版权检查未通过或出现异常：${text.slice(-600)}。没有进入下一页。`);
      }
      if (text.includes(videoFile.name) && text.includes('你的视频可以安全发布') && text.includes('未发现版权问题')) {
        reportProgress(report, `✅ Meta 视频版权检查通过：${videoFile.name}（未发现版权问题）。`);
        return;
      }
      if (Date.now() >= nextLogAt) {
        reportProgress(report, `仍在等待 Meta 版权检查（${Math.round((Date.now() - startedAt) / 1000)} 秒）；视频传输已完成，不会重新上传。`);
        nextLogAt = Date.now() + PAGE_TRANSITION_LOG_INTERVAL_MS;
      }
      await sleep(500);
    }
    throw new Error('等待 Meta 版权检查通过超时（8 分钟）。视频和封面均不会重新上传；未点击下一页。');
  }

  function findCaptionEditor() {
    const selectors = [
      '[role="textbox"][aria-label*="输入内容"]',
      '[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]'
    ];
    const found = [];
    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        if (isVisible(el) && !found.includes(el)) found.push(el);
      }
    }
    if (found.length !== 1) throw new Error(`Reels 描述框定位不唯一：找到 ${found.length} 个可见编辑框`);
    return found[0];
  }

  function readEditableText(el) {
    // Meta's Draft-style editor serializes an empty paragraph as <div><br></div>.
    // Chromium innerText can expose that visual blank line as three newlines,
    // while the CSV source stores the intended paragraph gap as two. Normalize
    // only this extra block-boundary newline; do not collapse ordinary line breaks.
    return String(el.innerText ?? el.textContent ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function captionAuditHash(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function captionAudit(expectedCaption, stage, report) {
    const expected = readEditableText({ innerText: String(expectedCaption ?? '') });
    const normalizedExpected = normalize(expected);
    const prefix = normalizedExpected.slice(0, Math.min(24, normalizedExpected.length));
    const suffix = normalizedExpected.slice(-Math.min(16, normalizedExpected.length));
    const bodyVisible = normalize(document.body?.innerText || '');
    const bodyRaw = normalize(document.body?.textContent || '');
    const selectors = [
      '[role="textbox"]',
      'textarea',
      '[contenteditable="true"]'
    ];
    const nodes = new Set();
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach(el => {
        if (el.isConnected) nodes.add(el);
      });
    }
    const controls = [...nodes].map(el => {
      const value = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
        ? String(el.value ?? '')
        : readEditableText(el);
      const normalizedValue = normalize(value);
      return {
        visible: isVisible(el),
        tag: el.tagName,
        role: el.getAttribute('role') || '',
        label: normalize(el.getAttribute('aria-label') || el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '').slice(0, 36),
        length: value.length,
        exact: value === expected,
        prefix: !!prefix && normalizedValue.includes(prefix),
        valueStart: normalizedValue.slice(0, 32)
      };
    });
    const visibleExact = controls.some(item => item.visible && item.exact);
    const visiblePrefix = controls.some(item => item.visible && item.prefix);
    const anyExact = controls.some(item => item.exact);
    const anyPrefix = controls.some(item => item.prefix);
    const bodyVisibleHasPrefix = !!prefix && bodyVisible.includes(prefix);
    const bodyRawHasPrefix = !!prefix && bodyRaw.includes(prefix);
    const compactControls = controls.slice(0, 8).map(item =>
      `${item.tag}[${item.role || '-'}]${item.visible ? ':visible' : ':hidden'} len=${item.length} exact=${item.exact} prefix=${item.prefix} label=${item.label || '-'} start=${item.valueStart || '-'}`
    ).join(' | ') || '(无文本控件)';
    reportProgress(report,
      `[文案诊断/${stage}] CSV文案长度=${expected.length} hash=${captionAuditHash(expected)} 首段「${prefix}」末段「${suffix}」；` +
      `文本控件=${controls.length} 可见控件精确匹配=${visibleExact} 可见控件含首段=${visiblePrefix} ` +
      `任意控件精确匹配=${anyExact} 任意控件含首段=${anyPrefix} ` +
      `页面可见文本含首段=${bodyVisibleHasPrefix} 页面DOM文本含首段=${bodyRawHasPrefix}；控件=${compactControls}`
    );
    return {
      expectedLength: expected.length,
      expectedHash: captionAuditHash(expected),
      visibleExact,
      visiblePrefix,
      anyExact,
      anyPrefix,
      bodyVisibleHasPrefix,
      bodyRawHasPrefix,
      controls
    };
  }

  async function verifyCaptionAfterBlur(expectedCaption, report) {
    const expected = readEditableText({ innerText: String(expectedCaption ?? '') });
    let editor = findCaptionEditor();
    const before = readEditableText(editor);
    if (before !== expected) {
      captionAudit(expected, '第一页失焦前不一致', report);
      throw new Error(`Meta 描述失焦前已变化：实际 ${before.length} 字符，预期 ${expected.length} 字符；停止，不进入下一页。`);
    }
    editor.blur();
    await sleep(350);
    editor = findCaptionEditor();
    const after = readEditableText(editor);
    captionAudit(expected, '第一页失焦后', report);
    if (after !== expected) {
      throw new Error(`Meta 描述失焦后发生变化：实际 ${after.length} 字符，预期 ${expected.length} 字符；停止，不进入下一页。`);
    }
    reportProgress(report, `✅ 文案失焦后仍保持完整：${after.length} 字符；hash=${captionAuditHash(after)}。`);
  }

  function inspectEmptyComposer() {
    const addVideo = findUploadVideoTrigger({ throwOnFailure: false });
    const selectors = [
      '[role="textbox"][aria-label*="输入内容"]',
      '[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]'
    ];
    const editors = new Set();
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach(el => { if (isVisible(el)) editors.add(el); });
    }
    const editor = editors.size === 1 ? [...editors][0] : null;
    const captionEmpty = !!editor && readEditableText(editor) === '';
    return {
      ready: !!addVideo && captionEmpty,
      addVideoButton: !!addVideo,
      visibleCaptionEditors: editors.size,
      captionEmpty,
      url: location.href,
      diagnostics: `添加视频按钮=${!!addVideo}；可见描述框=${editors.size}；描述为空=${captionEmpty}`
    };
  }

  function hasVisibleCaptionPlaceholder(editor) {
    const promptPattern = /^(让观众了解你的\s*Reels\s*内容|describe your reel(?: content)?|tell people about your reel)$/i;
    const editorRect = editor.getBoundingClientRect();
    return [...document.querySelectorAll('div')].some(el => {
      if (el === editor || editor.contains(el) || !isVisible(el)) return false;
      const label = normalize(el.innerText || el.textContent || '');
      if (!promptPattern.test(label)) return false;
      const rect = el.getBoundingClientRect();
      // The current Meta composer renders its prompt as a sibling overlay above
      // the contenteditable. Only count a matching prompt that overlaps editor.
      return rect.left < editorRect.right && rect.right > editorRect.left &&
        rect.top < editorRect.bottom && rect.bottom > editorRect.top;
    });
  }

  async function fillCaption(editor, caption, report) {
    // Meta's Draft-style composer correctly handles a single ClipboardEvent paste
    // (verified in the live composer). execCommand('insertText') caused the editor
    // to duplicate/reconcile content incorrectly and sometimes unmount the editor.
    // Use one plain-text paste only; never fall back to execCommand.
    const rawTarget = String(caption ?? '').replace(/\r\n?/g, '\n').trim();
    const target = readEditableText({ innerText: rawTarget });
    if (!target) throw new Error('CSV 的 tiktok视频描述 为空');
    if (!editor?.isContentEditable || !isVisible(editor)) {
      throw new Error('Meta 描述编辑框当前不可编辑或不可见；没有尝试写入。');
    }

    // The workflow must start from a fresh, blank composer. Do not select/delete
    // existing content: that can desynchronize Draft's selection and editor state.
    const initialText = readEditableText(editor);
    if (initialText) {
      throw new Error(
        `Meta 描述编辑框并非空白（已有 ${initialText.length} 字符）；为避免覆盖现有内容，本次停止。`
      );
    }

    const visibleEditors = () => [...document.querySelectorAll(
      '[role="textbox"][aria-label*="输入内容"], [role="textbox"][contenteditable="true"], [contenteditable="true"][role="textbox"]'
    )].filter((el, index, all) =>
      isVisible(el) && all.indexOf(el) === index
    );

    editor.focus();
    if (document.activeElement !== editor) {
      throw new Error('Meta 描述编辑框未能获得焦点；没有尝试写入。');
    }

    // Put the caret in the empty Draft block. This mirrors the successful live
    // diagnostic rather than using a synthetic input/change event.
    const selection = window.getSelection();
    if (!selection) throw new Error('无法取得 Meta 描述编辑器选区；没有尝试写入。');
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);

    const transfer = new DataTransfer();
    transfer.setData('text/plain', target);
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: transfer
    });

    // dispatchEvent() returns false when Meta correctly prevents the browser's
    // default paste and handles it in Draft. The meaningful signal is
    // defaultPrevented === true, which the live test confirmed.
    editor.dispatchEvent(pasteEvent);
    if (!pasteEvent.defaultPrevented) {
      throw new Error(
        'Meta 编辑器没有接管 Paste 事件（defaultPrevented=false）；没有继续，也不会回退到 insertText。'
      );
    }
    reportProgress(report,
      'Meta 已接管完整描述的 Paste 事件；正在等待 Draft.js 文本与段落结构稳定。'
    );

    const deadline = Date.now() + 7000;
    let previousSignature = null;
    let stableCount = 0;
    let lastActual = '';
    let stableEditor = null;

    while (Date.now() < deadline) {
      const currentEditors = visibleEditors();
      if (currentEditors.length !== 1) {
        throw new Error(
          `Paste 后 Meta 描述编辑器数量异常：当前可见 ${currentEditors.length} 个；停止，不进入下一步。`
        );
      }

      const current = currentEditors[0];
      if (!current.isContentEditable) {
        throw new Error('Paste 后 Meta 描述编辑器已不可编辑；停止。');
      }

      const actual = readEditableText(current);
      const html = current.innerHTML;
      lastActual = actual;
      const signature = JSON.stringify([actual, html]);

      if (actual === target && signature === previousSignature) {
        stableCount += 1;
      } else {
        stableCount = 0;
      }

      if (stableCount >= 4) {
        stableEditor = current;
        break;
      }

      previousSignature = signature;
      await sleep(150);
    }

    if (!stableEditor) {
      const currentCount = visibleEditors().length;
      throw new Error(
        `Meta 描述 Paste 后未达到稳定状态：实际 ${lastActual.length}/${target.length} 字符；` +
        `当前可见编辑框 ${currentCount} 个。没有继续下一页。` +
        `内容开头：${lastActual.slice(0, 160)}`
      );
    }

    const actual = readEditableText(stableEditor);
    const placeholderStillVisible = hasVisibleCaptionPlaceholder(stableEditor);
    const hashtagCount = (actual.match(/#[\p{L}\p{N}_]+/gu) || []).length;
    const expectedHashtagCount = (target.match(/#[\p{L}\p{N}_]+/gu) || []).length;

    if (actual !== target || placeholderStillVisible || hashtagCount !== expectedHashtagCount) {
      throw new Error(
        `Meta 描述最终核验失败：实际 ${actual.length}/${target.length} 字符；` +
        `Hashtag ${hashtagCount}/${expectedHashtagCount}；` +
        `灰色提示=${placeholderStillVisible ? '仍显示' : '已隐藏'}。没有继续下一页。`
      );
    }

    reportProgress(report,
      `✅ Meta 已接受完整描述：${actual.length} 字符；单次 Paste；Hashtag ${hashtagCount} 个；稳定回读 4 次；保留开头第一句。`
    );
  }

  function thumbnailUploadGroups() {
    const groups = [...document.querySelectorAll('[role="group"]')]
      .filter(isVisible)
      .filter(group => {
        const text = textOf(group);
        return text.includes('选择推荐图片') && text.includes('选择效果框') && text.includes('上传图片');
      });
    // Keep the most specific group if Meta nests group wrappers.
    return groups.filter(group => !groups.some(other => other !== group && group.contains(other)));
  }

  function findThumbnailUploadModeButton({ required = true } = {}) {
    const groups = thumbnailUploadGroups();
    if (groups.length !== 1) {
      if (!required && groups.length === 0) return null;
      throw new Error(`无法唯一定位缩略图上传模式区域：找到 ${groups.length} 个匹配组。${thumbnailUploadDiagnostics()}`);
    }
    const wanted = [...groups[0].querySelectorAll('button,[role="button"]')]
      .filter(isVisible)
      .filter(el => textOf(el) === '上传图片' ||
        normalize(el.getAttribute('aria-label')) === '上传图片');
    const reduced = wanted.filter(el => !wanted.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) {
      if (!required && reduced.length === 0) return null;
      throw new Error(`缩略图「上传图片」模式按钮不唯一：找到 ${reduced.length} 个。${thumbnailUploadDiagnostics()}`);
    }
    return reduced[0];
  }

  function thumbnailUploadDiagnostics() {
    const groups = [...document.querySelectorAll('[role="group"]')]
      .filter(isVisible)
      .filter(el => /选择推荐图片/.test(textOf(el)) && /选择效果框/.test(textOf(el)))
      .map(el => textOf(el).slice(0, 180));
    const links = [...document.querySelectorAll('a[role="link"]')]
      .filter(isVisible)
      .filter(el => textOf(el) === '上传图片')
      .map(el => {
        const rect = el.getBoundingClientRect();
        return `A[role=link] href=${el.getAttribute('href') || ''} @${Math.round(rect.x)},${Math.round(rect.y)}`;
      });
    return `缩略图组=${groups.join(' / ') || '(未识别)'}；实际上传链接=${links.join(' / ') || '(未出现)'}`;
  }

  function thumbnailPreviewRoot() {
    const groups = thumbnailUploadGroups();
    if (groups.length !== 1) throw new Error(`无法唯一定位缩略图预览区域：上传组数量=${groups.length}`);
    // The preview can be a sibling of the upload controls, so inspect the group
    // and a small number of its immediate wrappers, never the whole composer.
    let root = groups[0].parentElement || groups[0];
    for (let depth = 0; depth < 2 && root.parentElement; depth++) {
      const parentText = textOf(root.parentElement);
      if (parentText.length > 2600) break;
      root = root.parentElement;
    }
    return root;
  }

  function thumbnailPreviewCandidates() {
    const root = thumbnailPreviewRoot();
    const nodes = [...root.querySelectorAll('img,canvas,[style]')].filter(isVisible);
    const candidates = [];
    for (const el of nodes) {
      const isImage = el instanceof HTMLImageElement;
      const isCanvas = el instanceof HTMLCanvasElement;
      const rect = el.getBoundingClientRect();
      const bg = !isImage && !isCanvas ? getComputedStyle(el).backgroundImage : '';
      if (!isImage && !isCanvas && (!bg || bg === 'none' || !/url\(/i.test(bg))) continue;
      const width = isImage ? el.naturalWidth : isCanvas ? el.width : Math.round(rect.width);
      const height = isImage ? el.naturalHeight : isCanvas ? el.height : Math.round(rect.height);
      const src = isImage ? (el.currentSrc || el.src || '') : bg;
      const ready = isImage ? (el.complete && width > 0 && height > 0) : width > 0 && height > 0;
      const ratio = width > 0 && height > 0 ? width / height : 0;
      const portrait = ready && width >= 100 && height >= 160 && ratio >= 0.48 && ratio <= 0.66;
      if (!portrait) continue;
      let canvasDigest = '';
      if (isCanvas) {
        try {
          const context = el.getContext('2d', { willReadFrequently: true });
          const points = [[0, 0], [Math.floor(width / 2), Math.floor(height / 2)], [width - 1, height - 1], [Math.floor(width / 3), Math.floor(height / 3)], [Math.floor(width * 2 / 3), Math.floor(height * 2 / 3)]];
          const pixels = points.flatMap(([x, y]) => [...context.getImageData(Math.max(0, x), Math.max(0, y), 1, 1).data]);
          canvasDigest = pixels.join(',');
        } catch { canvasDigest = 'canvas-tainted'; }
      }
      const signature = `${el.tagName}|${src}|${width}x${height}|${Math.round(rect.width)}x${Math.round(rect.height)}|${canvasDigest}`;
      const assetKey = `${src || canvasDigest || el.tagName}|${width}x${height}`;
      candidates.push({ el, portrait, ready, width, height, ratio, src, signature, assetKey, alt: el.getAttribute('alt') || '' });
    }
    // Meta may render one uploaded file as both an image and a background layer.
    return [...new Map(candidates.map(item => [item.assetKey, item])).values()];
  }

  function snapshotThumbnailPreviews() {
    return new Set(thumbnailPreviewCandidates().map(item => item.signature));
  }

  function thumbnailPreviewDiagnostics() {
    try {
      const candidates = thumbnailPreviewCandidates().map(item => ({
        tag: item.el.tagName, alt: item.alt, size: `${item.width}x${item.height}`,
        ratio: Number(item.ratio.toFixed(3)), src: item.src.slice(0, 90),
        signature: item.signature.slice(0, 150)
      }));
      return `缩略图候选=${JSON.stringify(candidates).slice(0, 1200)}`;
    } catch (error) { return `缩略图候选诊断失败=${error.message || String(error)}`; }
  }

  async function waitForThumbnailPreview(report, baseline, coverFile, timeoutMs = 90000) {
    reportProgress(report, `等待 Meta 显示指定封面预览并稳定：${coverFile.name}（最长 90 秒）`);
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let nextLogAt = startedAt + PAGE_TRANSITION_LOG_INTERVAL_MS;
    let lastSignature = '';
    let stableCount = 0;
    let lastDiagnostic = '';
    while (Date.now() < deadline) {
      let fresh = [];
      try {
        fresh = thumbnailPreviewCandidates().filter(item => !baseline.has(item.signature));
      } catch (error) { lastDiagnostic = error.message || String(error); }
      if (fresh.length === 1) {
        const signature = fresh[0].signature;
        if (signature === lastSignature) stableCount += 1;
        else { lastSignature = signature; stableCount = 1; }
        if (stableCount >= 3) {
          reportProgress(report, `✅ Meta 已出现新的纵向封面预览，图像加载完成并连续稳定三次：${coverFile.name}（${fresh[0].width}×${fresh[0].height}）`);
          return fresh[0];
        }
      } else {
        stableCount = 0;
        lastSignature = '';
        if (fresh.length > 1) lastDiagnostic = `出现 ${fresh.length} 个新的竖版预览候选`;
      }
      if (Date.now() >= nextLogAt) {
        reportProgress(report, `仍在等待封面预览（${Math.round((Date.now() - startedAt) / 1000)}/90 秒）；${lastDiagnostic || thumbnailPreviewDiagnostics()}`);
        nextLogAt = Date.now() + PAGE_TRANSITION_LOG_INTERVAL_MS;
      }
      await sleep(700);
    }
    throw new Error(`指定 JPG 已注入，但 90 秒内没有检测到唯一、加载完成且稳定的新增封面预览。为避免带着错误封面继续，停止在第一页；不会再次上传。${lastDiagnostic || thumbnailPreviewDiagnostics()}`);
  }

  async function waitForThumbnailUploadLink(report, timeoutMs = 90000) {
    reportProgress(report, '已选择「上传图片」模式，正在等待 Meta 显示实际的图片上传链接…');
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let nextLogAt = startedAt + PAGE_TRANSITION_LOG_INTERVAL_MS;
    while (Date.now() < deadline) {
      const links = [...document.querySelectorAll('a[role="link"]')]
        .filter(isVisible)
        .filter(el => textOf(el) === '上传图片');
      if (links.length > 1) {
        throw new Error(`实际图片上传链接出现多个候选（${links.length} 个），没有点击任何一个。${thumbnailUploadDiagnostics()}`);
      }
      if (links.length === 1) {
        const link = links[0];
        if (link.getAttribute('aria-disabled') === 'true') {
          throw new Error(`Meta 实际图片上传链接当前 aria-disabled=true。${thumbnailUploadDiagnostics()}`);
        }
        return link;
      }
      if (Date.now() >= nextLogAt) {
        reportProgress(report, `仍在等待 Meta 实际图片上传链接（${Math.round((Date.now() - startedAt) / 1000)}/${Math.round(timeoutMs / 1000)} 秒）；${thumbnailUploadDiagnostics()}`);
        nextLogAt = Date.now() + PAGE_TRANSITION_LOG_INTERVAL_MS;
      }
      await sleep(500);
    }
    throw new Error(`等待 Meta 实际图片上传链接超时（${Math.round(timeoutMs / 1000)} 秒）；没有点击第二个入口，也没有打开文件选择器。${thumbnailUploadDiagnostics()}`);
  }

  async function uploadCustomCover(coverFile, report) {
    // Meta exposes two different controls with the same label:
    // 1) DIV[role=button] selects the upload-image mode;
    // 2) A[role=link] opens the real file picker.
    // Clicking only the first control never invokes input.click()/showPicker().
    const modeButton = findThumbnailUploadModeButton({ required: true });
    const modeState = modeButton.getAttribute('aria-pressed');
    if (modeState === 'false') {
      clickElement(modeButton, '缩略图「上传图片」模式');
      reportProgress(report, '已点击一次缩略图「上传图片」模式，等待 Meta 确认选中状态…');
    } else if (modeState === 'true') {
      reportProgress(report, '缩略图「上传图片」模式已经选中，无需重复点击。');
    } else {
      throw new Error(`缩略图「上传图片」模式按钮没有可核验的 aria-pressed 状态（${modeState ?? '缺失'}）；为避免误点，停止。`);
    }

    await waitUntil(() => {
      const current = findThumbnailUploadModeButton({ required: false });
      return current?.getAttribute('aria-pressed') === 'true' ? current : null;
    }, 10000, 150, '缩略图上传模式选中状态');
    reportProgress(report, '✅ 已确认缩略图「上传图片」模式处于选中状态。');

    // Reacquire the link after the mode switch: Meta may replace this subtree
    // during its SPA render. The anchor, not the mode button, opens the picker.
    const uploadLink = await waitForThumbnailUploadLink(report);
    const previewBaseline = snapshotThumbnailPreviews();
    reportProgress(report, `已唯一定位实际的 A[role="link"]「上传图片」入口；上传前预览基线=${previewBaseline.size} 个。准备注入指定 JPG。`);
    const captured = await triggerAndInjectFile({
      file: coverFile, kind: 'image', trigger: uploadLink, report, forcePickerTrigger: true
    });
    if (!captured.file || captured.file.name !== coverFile.name || captured.file.size !== coverFile.size) {
      throw new Error('Meta 自定义封面文件与预期 JPG 不一致；停止。');
    }

    // Keep the existing mode-state guard, but describe it accurately: this
    // verifies the selected upload mode, while `captured` verifies the exact
    // original File was injected and its change event was dispatched.
    const selected = await waitUntil(() => {
      const current = findThumbnailUploadModeButton({ required: false });
      return current?.getAttribute('aria-pressed') === 'true' ? current : null;
    }, 12000, 200, '自定义封面上传模式保持选中').catch(() => null);
    if (!selected) {
      throw new Error(`指定 JPG 已注入 Meta 并触发 change，但页面未能确认「上传图片」模式仍处于选中状态。${thumbnailUploadDiagnostics()}。停止，不会继续预约。`);
    }
    reportProgress(report, `指定 JPG 已注入 Meta 并触发 change；文件名、大小核验一致；上传图片模式保持选中：${coverFile.name}`);
    await waitForThumbnailPreview(report, previewBaseline, coverFile);
  }

  function findMainNextButton() {
    const byId = document.querySelector('#js_10a');
    if (byId && isVisible(byId)) return byId;
    const matches = visibleActionElements().filter(el => textOf(el) === '下一页' || textOf(el) === '下一步');
    if (!matches.length) throw new Error('当前页面没有找到主流程「下一页/下一步」按钮');
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
    reduced.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.bottom + rb.right) - (ra.bottom + ra.right);
    });
    if (reduced.length > 1) {
      const a = reduced[0].getBoundingClientRect(), b = reduced[1].getBoundingClientRect();
      if (Math.abs((a.bottom + a.right) - (b.bottom + b.right)) < 30) {
        throw new Error(`主流程「下一页」按钮有 ${reduced.length} 个同等候选，无法安全区分缩略图内部按钮`);
      }
    }
    return reduced[0];
  }

  async function moveNextPage(report, stageName) {
    const button = findMainNextButton();
    clickElement(button, `${stageName}主流程下一页`);
    reportProgress(report, `已点击一次${stageName}主流程「下一页」，等待下一阶段界面。`);
    await uiPause();
  }

  async function configureFirstPage(payload, videoFile, coverFile, report) {
    // Separate file transfer from the asynchronous copyright scan. Use the scan
    // window to finish the caption and verified custom-cover preview.
    await uploadVideoIfNeeded(videoFile, report);

    await ensureSwitch('自定义 Facebook 和 Instagram 帖子', false, { required: true, report });
    const title = document.querySelector('#js_z4');
    if (title && !title.disabled && title.getAttribute('aria-disabled') !== 'true') {
      throw new Error('Reels 标题字段当前可编辑，与已探测的默认禁用状态不同；停止，不擅自填写标题。');
    }
    reportProgress(report, '标题字段保持不填写；自定义 Facebook 和 Instagram 帖子保持关闭。');

    const editor = findCaptionEditor();
    await fillCaption(editor, payload.caption, report);
    await uploadCustomCover(coverFile, report);
    await waitForVideoCopyrightCheck(videoFile, report);

    // Diagnostic build: confirm Draft.js text survives blur immediately before leaving page one.
    await verifyCaptionAfterBlur(payload.caption, report);
    await moveNextPage(report, '第一阶段');
    // Page two normally has no caption editor. Record whether Meta exposes any
    // retained caption value in its current visible/connected DOM, without blocking navigation.
    captionAudit(payload.caption, '第二页进入后', report);
  }

  async function waitForPageReady(stageLabel, report, probe, diagnostics) {
    const startedAt = Date.now();
    const deadline = startedAt + PAGE_TRANSITION_TIMEOUT_MS;
    let nextLogAt = startedAt + PAGE_TRANSITION_LOG_INTERVAL_MS;
    let previousSignature = '';
    let stableCount = 0;
    let lastDiagnostic = '';

    while (Date.now() < deadline) {
      let observation = null;
      try { observation = probe(); }
      catch (error) { lastDiagnostic = error?.message || String(error); }

      if (observation && observation.signature) {
        if (observation.signature === previousSignature) stableCount += 1;
        else stableCount = 1;
        previousSignature = observation.signature;
        if (stableCount >= 2) {
          reportProgress(report, `✅ ${stageLabel}已加载，关键控件状态连续两次稳定；等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒。`);
          return observation;
        }
      } else {
        stableCount = 0;
        previousSignature = '';
      }

      if (Date.now() >= nextLogAt) {
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        try { lastDiagnostic = diagnostics(); } catch (error) { lastDiagnostic = error?.message || String(error); }
        reportProgress(report, `仍在等待${stageLabel}加载（${elapsed}/90 秒）；当前状态：${lastDiagnostic || '关键控件尚未就绪'}。`);
        nextLogAt = Date.now() + PAGE_TRANSITION_LOG_INTERVAL_MS;
      }
      await sleep(PAGE_TRANSITION_POLL_MS);
    }

    try { lastDiagnostic = diagnostics(); } catch (error) { lastDiagnostic = error?.message || String(error); }
    throw new Error(`等待${stageLabel}超时（90 秒）。Meta 页面可能仍在加载或页面结构发生变化；未重复点击任何按钮。最后状态：${lastDiagnostic || '无可用诊断'}`);
  }

  function visibleCaptionEditorCount() {
    const selectors = [
      '[role="textbox"][aria-label*="输入内容"]',
      '[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]'
    ];
    const found = new Set();
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach(el => { if (isVisible(el)) found.add(el); });
    }
    return found.size;
  }

  function videoEditorMarkerFamilies() {
    const candidates = [...document.querySelectorAll(
      'button,[role="button"],[role="tab"],[role="heading"],[aria-label],[title]'
    )].filter(isVisible);
    const labels = candidates.map(el => normalize([
      textOf(el), el.getAttribute('aria-label'), el.getAttribute('title')
    ].filter(Boolean).join(' '))).filter(Boolean);
    const families = [];
    const patterns = [
      ['audio', /音频|音乐|添加音频|更改音频|audio|music/i],
      ['trim', /裁剪|修剪|剪辑|剪切|trim|crop/i],
      ['ratio', /纵横比|宽高比|画面比例|aspect\s*ratio/i],
      ['editor', /编辑视频|视频编辑|视频剪辑|edit\s*video|video\s*editor/i]
    ];
    for (const [name, pattern] of patterns) {
      if (labels.some(label => pattern.test(label))) families.push(name);
    }
    return families;
  }

  function visibleExactHeadingMatches(label) {
    const wanted = normalize(label);
    return [...document.querySelectorAll('[role="heading"],h1,h2,h3,h4')]
      .filter(isVisible)
      .filter(el => normalize(textOf(el)) === wanted);
  }

  function videoEditorPageProbe() {
    const captionEditors = visibleCaptionEditorCount();
    const thumbnailGroups = thumbnailUploadGroups().length;
    const markers = videoEditorMarkerFamilies();
    const thirdPageHeadings = visibleExactHeadingMatches('加入播单');
    let nextButton = null;
    try { nextButton = findMainNextButton(); } catch { return null; }
    if (!nextButton || !isVisible(nextButton) || nextButton.disabled ||
        nextButton.getAttribute('aria-disabled') === 'true') return null;

    // The editing screen follows the caption/thumbnail form. Require its first-page
    // controls to be gone and at least one visible editing tool (audio, trim/crop,
    // aspect ratio, or an explicit editor label) before allowing the second Next.
    if (captionEditors !== 0 || thumbnailGroups !== 0 || markers.length === 0) return null;
    // Use the third page's non-share section heading as the stage discriminator.
    // Do not inspect Story/Threads switches to identify the current page.
    if (thirdPageHeadings.length > 0) return null;
    return { signature: `video-editor|${markers.join(',')}|${textOf(nextButton)}` };
  }

  function videoEditorPageDiagnostics() {
    const labels = [...document.querySelectorAll('button,[role="button"],[role="tab"],[role="heading"]')]
      .filter(isVisible)
      .map(el => normalize(textOf(el) || el.getAttribute('aria-label') || el.getAttribute('title')))
      .filter(Boolean).slice(-18);
    return `描述框=${visibleCaptionEditorCount()}；缩略图组=${thumbnailUploadGroups().length}；编辑标志=${videoEditorMarkerFamilies().join(',') || '(未识别)'}；可见操作=${labels.join(' / ') || '(无)'}`;
  }

  async function passThroughVideoEditorPage(report, expectedCaption) {
    await waitForPageReady('第二页短视频编辑页', report, videoEditorPageProbe, videoEditorPageDiagnostics);
    captionAudit(expectedCaption, '第二页点击下一页前', report);
    reportProgress(report, '第二页只做页面通过：不裁剪、不改比例、不加音乐、不加文字；准备点击一次「下一页」。');
    await moveNextPage(report, '第二页短视频编辑页');
    captionAudit(expectedCaption, '第三页进入后', report);
  }

  function publishSettingsPageProbe() {
    // This section heading was observed in the user's real Meta DOM snapshot as
    // role="heading" aria-level="3". It identifies page three without relying
    // on any Story/Threads/share switch or on the Next button being ready.
    const headings = visibleExactHeadingMatches('加入播单');
    if (headings.length !== 1) return null;
    const heading = headings[0];
    return {
      signature: `publish-settings|heading:${textOf(heading)}|level:${heading.getAttribute('aria-level') || ''}`
    };
  }

  function publishSettingsPageDiagnostics() {
    const headings = visibleExactHeadingMatches('加入播单');
    const editorMarkers = videoEditorMarkerFamilies();
    return `第三页标题「加入播单」=${headings.length}；视频编辑标志=${editorMarkers.join(',') || '(无)'}；描述框=${visibleCaptionEditorCount()}；缩略图组=${thumbnailUploadGroups().length}`;
  }

  function mainNextButtonProbe() {
    try {
      const button = findMainNextButton();
      if (!button || !isVisible(button) || button.disabled ||
          button.getAttribute('aria-disabled') === 'true') return null;
      return { signature: `main-next|${button.id || button.tagName}|${textOf(button)}|enabled` };
    } catch { return null; }
  }

  function mainNextButtonDiagnostics() {
    const byId = document.querySelector('#js_10a');
    const candidates = visibleActionElements()
      .filter(el => ['下一页', '下一步'].includes(textOf(el)))
      .map(el => `${el.tagName}[role=${el.getAttribute('role') || ''}] id=${el.id || ''} text=${textOf(el)} disabled=${Boolean(el.disabled)} aria-disabled=${el.getAttribute('aria-disabled') || ''}`);
    const idStatus = byId
      ? `#js_10a visible=${isVisible(byId)} disabled=${Boolean(byId.disabled)} aria-disabled=${byId.getAttribute('aria-disabled') || ''} text=${textOf(byId)}`
      : '#js_10a=(不存在)';
    return `${idStatus}；可见下一页候选=${candidates.join(' / ') || '(无)'}`;
  }

  async function configureThirdPage(report) {
    // Page three is the Share/Schedule page. Its primary readiness signal is the
    // Facebook + Instagram date/hour/minute controls at the top of the page;
    // there is no third-page Next button.
    await ensureScheduledModeWhenNeeded(report);
    await waitForSchedulePage(report);
    reportProgress(report, '✅ 第三页已通过 Facebook 与 Instagram 两组排期控件识别；不查找「下一页」，也不点击底部「分享」。');

    // These settings are checked only after the scheduling form proves this is page three.
    await ensureSwitch('加入播单', false, { required: true, report });
    await ensureSwitch('分享到 Facebook 快拍', true, { required: true, report });
    await ensureSwitch('分享到 Threads', true, { required: true, report });
    await ensureSwitch('添加投票', false, { required: false, report });
    await ensureSwitch('追踪', false, { required: false, report });
    reportProgress(report, '合拍/使用原声选项保持页面默认值，不改动视频原声。');

    // Reacquire all six controls after switch changes / possible React rerenders.
    await waitForSchedulePage(report);
  }

  function scheduleModeSelectorGroup() {
    const groups = [...document.querySelectorAll('[role="group"]')]
      .filter(isVisible)
      .filter(group => {
        const text = textOf(group);
        return text.includes('立即分享') && text.includes('发定时帖') && text.includes('存为草稿');
      });
    const reduced = groups.filter(group => !groups.some(other => other !== group && group.contains(other)));
    if (reduced.length !== 1) return null;
    return reduced[0];
  }

  function scheduleModeOption(group, label) {
    const matches = [...group.querySelectorAll('button,[role="button"],[role="radio"]')]
      .filter(isVisible)
      .filter(el => textOf(el) === label || normalize(el.getAttribute('aria-label')) === label);
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
    return reduced.length === 1 ? reduced[0] : null;
  }

  function isSelectedControl(el) {
    return el.getAttribute('aria-pressed') === 'true' ||
      el.getAttribute('aria-checked') === 'true' ||
      el.getAttribute('aria-selected') === 'true' ||
      (el instanceof HTMLInputElement && el.checked);
  }

  async function ensureScheduledModeWhenNeeded(report) {
    const fieldsAlreadyVisible = !!schedulePageProbe();
    const group = scheduleModeSelectorGroup();
    if (!group) {
      if (fieldsAlreadyVisible) {
        reportProgress(report, 'FB/IG 排期字段已直接显示；当前页面没有单独暴露模式选项组，不做模式切换。');
        return;
      }
      throw new Error(`第三页尚未出现 FB/IG 排期字段，且无法唯一定位「立即分享/发定时帖/存为草稿」模式组。${schedulePageDiagnostics()}`);
    }

    const option = scheduleModeOption(group, '发定时帖');
    if (!option) {
      if (fieldsAlreadyVisible) {
        reportProgress(report, 'FB/IG 排期字段已显示；模式组按钮结构无法独立读取，不做额外点击。');
        return;
      }
      throw new Error('已找到分享模式组，但无法唯一定位「发定时帖」选项；没有点击底部「分享」或其他发布动作。');
    }

    const stateKnown = ['aria-pressed', 'aria-checked', 'aria-selected'].some(name => option.hasAttribute(name)) || option instanceof HTMLInputElement;
    if (isSelectedControl(option)) {
      reportProgress(report, '✅ 分享模式已选中「发定时帖」；等待 FB/IG 排期字段稳定。');
      return;
    }
    if (!stateKnown) {
      if (fieldsAlreadyVisible) {
        reportProgress(report, 'FB/IG 日期时间字段已经显示；「发定时帖」按钮没有状态属性，不切换模式，以可见排期表单为准。');
        return;
      }
      throw new Error('「发定时帖」选项没有可核验的选中状态；为避免误选「立即分享」，没有点击。');
    }

    clickElement(option, '「发定时帖」模式选项');
    reportProgress(report, '已选择一次「发定时帖」模式（仅切换排期模式，不提交发布）；等待 FB/IG 排期字段出现。');
    await waitUntil(() => {
      const currentGroup = scheduleModeSelectorGroup();
      const currentOption = currentGroup ? scheduleModeOption(currentGroup, '发定时帖') : null;
      return currentOption && isSelectedControl(currentOption) && schedulePageProbe() ? currentOption : null;
    }, PAGE_TRANSITION_TIMEOUT_MS, PAGE_TRANSITION_POLL_MS, '排期模式和 FB/IG 日期时间控件加载');
  }

  function schedulePageProbe() {
    try {
      const facebook = locateScheduleFields('Facebook');
      const instagram = locateScheduleFields('Instagram');
      return {
        signature: `schedule-page|${accessibleName(facebook.date)}|${accessibleName(facebook.hour)}|${accessibleName(facebook.minute)}|${accessibleName(instagram.date)}|${accessibleName(instagram.hour)}|${accessibleName(instagram.minute)}`
      };
    } catch { return null; }
  }

  function schedulePageDiagnostics() {
    const controls = scheduleControlDiagnostics();
    let facebook = '未定位', instagram = '未定位';
    try { const f = locateScheduleFields('Facebook'); facebook = `日期=${f.date.id || accessibleName(f.date)}；小时=${f.hour.id || accessibleName(f.hour)}；分钟=${f.minute.id || accessibleName(f.minute)}`; } catch (e) { facebook = e.message; }
    try { const i = locateScheduleFields('Instagram'); instagram = `日期=${i.date.id || accessibleName(i.date)}；小时=${i.hour.id || accessibleName(i.hour)}；分钟=${i.minute.id || accessibleName(i.minute)}`; } catch (e) { instagram = e.message; }
    return `Facebook排期=${facebook}；Instagram排期=${instagram}；可见控件=${controls.length}；${JSON.stringify(controls.slice(0, 8)).slice(0, 900)}`;
  }

  async function waitForSchedulePage(report) {
    await waitForPageReady('排期页面', report, schedulePageProbe, schedulePageDiagnostics);
  }

  function accessibleName(el) {
    const aria = normalize(el.getAttribute('aria-label'));
    if (aria) return aria;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean).map(textOf).join(' ');
      if (text) return normalize(text);
    }
    if (el.id) {
      const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label) return textOf(label);
    }
    return normalize(el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('title') || '');
  }

  function interactiveControlsWithin(root) {
    return [...root.querySelectorAll('input:not([type="hidden"]),select,[role="combobox"],[role="textbox"]')]
      .filter(isVisible)
      .filter(el => !['checkbox','radio','switch'].includes(String(el.type || '').toLowerCase()));
  }

  function getPlatformGroup(control, platform) {
    let node = control.parentElement;
    for (let depth = 0; node && depth < 9; depth++, node = node.parentElement) {
      const text = textOf(node);
      const hasPlatform = platform === 'Facebook' ? /Facebook/i.test(text) : /Instagram/i.test(text);
      const hasOther = platform === 'Facebook' ? /Instagram/i.test(text) : /Facebook/i.test(text);
      const count = interactiveControlsWithin(node).length;
      if (hasPlatform && !hasOther && count >= 3 && count <= 8) return node;
    }
    return null;
  }

  function classifyScheduleField(el, context) {
    const name = `${accessibleName(el)} ${normalize(el.getAttribute('data-testid'))} ${context}`.toLowerCase();
    if (/日期|date|calendar/.test(name)) return 'date';
    if (/小时|hour/.test(name)) return 'hour';
    if (/分钟|minute/.test(name)) return 'minute';
    return '';
  }

  function scheduleControlDiagnostics() {
    const regular = [...document.querySelectorAll('input:not([type="hidden"]),select,[role="combobox"],[role="textbox"]')]
      .filter(isVisible);
    const timeInputs = [...document.querySelectorAll('[role="application"]')]
      .filter(isVisible)
      .flatMap(app => [...app.querySelectorAll('input[role="spinbutton"]')]
        .filter(el => el.isConnected));
    const controls = [...new Set([...regular, ...timeInputs])];
    return controls.map(el => {
      const rect = el.getBoundingClientRect();
      const context = textOf(el.parentElement || el).slice(0, 180);
      return {
        tag: el.tagName,
        type: el.type || '',
        role: el.getAttribute('role') || '',
        name: accessibleName(el),
        value: el.getAttribute('role') === 'spinbutton'
          ? (el.getAttribute('aria-valuenow') ?? el.value ?? textOf(el))
          : (el.value ?? textOf(el)),
        ariaValueNow: el.getAttribute('aria-valuenow') || '',
        ariaDisabled: el.getAttribute('aria-disabled') || '',
        context,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
      };
    });
  }

  function ariaLabelledByTokens(el) {
    return normalize(el?.getAttribute?.('aria-labelledby') || '').split(/\s+/).filter(Boolean);
  }

  function ariaLabelledByText(el) {
    return ariaLabelledByTokens(el)
      .map(id => document.getElementById(id))
      .filter(Boolean)
      .map(node => normalize(textOf(node) || node.getAttribute('aria-label') || node.getAttribute('title') || ''))
      .filter(Boolean)
      .join(' ');
  }

  function locateScheduleFields(platform) {
    // Meta's current composer does NOT put each platform's date + time controls
    // inside one common 3-control parent. The date input is a sibling of a
    // role="application" containing the hour/minute spinbuttons. Their
    // aria-labelledby attributes share one generated label ID. Pair controls
    // by that stable relationship instead of requiring a 3-control ancestor.
    const allInputs = [...document.querySelectorAll('input:not([type="hidden"])')].filter(isVisible);
    const dateControls = allInputs.filter(el => {
      const placeholder = normalize(el.getAttribute('placeholder'));
      const type = String(el.type || '').toLowerCase();
      return type === 'date' || /年\s*[-/]\s*月|年-月-日|yyyy|mm\s*[-/]\s*dd/i.test(placeholder);
    });

    const timeApplications = [...document.querySelectorAll('[role="application"][aria-labelledby]')]
      .filter(isVisible)
      .map(app => {
        // Meta renders the time text inside a visible application widget, but its
        // hour/minute spinbutton inputs can have zero client rects (they are
        // visually represented by the widget's labels). Do not run isVisible()
        // on those child inputs: the parent application is the visible control.
        // Require connected, non-disabled, correctly-labelled descendants instead.
        const spinbuttons = [...app.querySelectorAll('input[role="spinbutton"]')]
          .filter(el => el.isConnected && el.getAttribute('aria-disabled') !== 'true');
        const hours = spinbuttons.filter(el => normalize(el.getAttribute('aria-label')) === '小时');
        const minutes = spinbuttons.filter(el => normalize(el.getAttribute('aria-label')) === '分钟');
        return { app, spinbuttons, hours, minutes, tokens: ariaLabelledByTokens(app) };
      })
      .filter(item => item.hours.length === 1 && item.minutes.length === 1);
    // Avoid duplicate entries if Meta nests multiple application wrappers around
    // the same two spinbuttons. Keep the most specific wrapper per pair.
    const uniqueTimeApplications = [...new Map(timeApplications.map(item =>
      [`${item.hours[0].id}|${item.minutes[0].id}`, item]
    )).values()];

    const pairs = [];
    for (const date of dateControls) {
      const dateTokens = ariaLabelledByTokens(date);
      const matches = uniqueTimeApplications.filter(item =>
        dateTokens.some(token => item.tokens.includes(token))
      );
      if (matches.length === 1) {
        const app = matches[0];
        const commonToken = dateTokens.find(token => app.tokens.includes(token)) || '';
        const labelText = normalize(`${ariaLabelledByText(date)} ${ariaLabelledByText(app.app)}`);
        pairs.push({
          date,
          hour: app.hours[0],
          minute: app.minutes[0],
          app: app.app,
          commonToken,
          labelText
        });
      }
    }

    // If Meta changes generated aria-labelledby IDs, retain a conservative
    // fallback: exactly two visible dates + exactly two distinct time groups,
    // in the same Facebook-then-Instagram DOM order observed in the captured UI.
    if (pairs.length !== 2 && dateControls.length === 2 && uniqueTimeApplications.length === 2) {
      const orderedDates = [...dateControls].sort((a, b) => {
        const relation = a.compareDocumentPosition(b);
        return relation & Node.DOCUMENT_POSITION_FOLLOWING ? -1 :
          relation & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
      });
      const orderedApps = [...uniqueTimeApplications].sort((a, b) => {
        const relation = a.app.compareDocumentPosition(b.app);
        return relation & Node.DOCUMENT_POSITION_FOLLOWING ? -1 :
          relation & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
      });
      pairs.splice(0, pairs.length, ...orderedDates.map((date, index) => ({
        date, hour: orderedApps[index].hours[0], minute: orderedApps[index].minutes[0],
        app: orderedApps[index].app, commonToken: 'DOM-order-fallback', labelText: ''
      })));
    }

    // Prefer explicit accessible names when Meta exposes them. In the observed
    // Chinese composer the DOM order is Facebook first, Instagram second; use
    // that fallback only when both platform names are present and there are
    // exactly two unambiguous date/time pairs.
    const explicit = pairs.map(pair => ({
      ...pair,
      platform: /facebook/i.test(pair.labelText) ? 'Facebook' :
        /instagram/i.test(pair.labelText) ? 'Instagram' : ''
    }));

    let selected;
    if (explicit.length === 2 &&
        explicit.filter(pair => pair.platform === 'Facebook').length === 1 &&
        explicit.filter(pair => pair.platform === 'Instagram').length === 1) {
      selected = explicit;
    } else {
      const bodyText = normalize(document.body?.innerText || document.body?.textContent || '');
      if (pairs.length === 2 && /Facebook/i.test(bodyText) && /Instagram/i.test(bodyText)) {
        selected = [...pairs].sort((a, b) => {
          const relation = a.date.compareDocumentPosition(b.date);
          return relation & Node.DOCUMENT_POSITION_FOLLOWING ? -1 :
            relation & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
        }).map((pair, index) => ({ ...pair, platform: index === 0 ? 'Facebook' : 'Instagram' }));
      }
    }

    const diagnostics = {
      dates: dateControls.map(el => ({
        id: el.id || '', placeholder: el.getAttribute('placeholder') || '',
        labels: ariaLabelledByTokens(el), value: el.value || ''
      })),
      timeApplications: uniqueTimeApplications.map(item => ({
        labels: item.tokens,
        hours: item.hours.map(el => el.getAttribute('aria-label')),
        minutes: item.minutes.map(el => el.getAttribute('aria-label'))
      })),
      pairs: pairs.map(pair => ({
        dateId: pair.date.id || '', sharedLabel: pair.commonToken,
        accessibleText: pair.labelText
      }))
    };

    if (!selected || selected.length !== 2) {
      throw new Error(`${platform} 排期控件无法按 Meta 的 aria-labelledby 关系唯一配对。${JSON.stringify(diagnostics)}`);
    }
    const found = selected.filter(pair => pair.platform === platform);
    if (found.length !== 1) {
      throw new Error(`${platform} 排期区域无法唯一识别（配对结果：${selected.map(pair => `${pair.platform}:${pair.date.id || 'date'} / ${pair.hour.id || 'hour'} / ${pair.minute.id || 'minute'}`).join('; ')}）。${JSON.stringify(diagnostics)}`);
    }
    const pair = found[0];
    return { date: pair.date, hour: pair.hour, minute: pair.minute };
  }

  function setNativeValue(el, value) {
    if (el instanceof HTMLSelectElement) {
      const wanted = String(value).toLowerCase();
      const option = [...el.options].find(item => item.value.toLowerCase() === wanted || item.textContent.trim().toLowerCase() === wanted);
      if (!option) throw new Error(`下拉框无法找到值「${value}」`);
      el.value = option.value;
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, String(value)); else el.value = String(value);
    } else {
      throw new Error(`排期字段不是可写 input/select：${el.tagName} ${el.getAttribute('role') || ''}`);
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setSelectOption(el, options, label) {
    if (!(el instanceof HTMLSelectElement)) return false;
    const option = [...el.options].find(opt => options.some(candidate => {
      const value = String(opt.value).trim().toLowerCase();
      const text = opt.textContent.trim().toLowerCase();
      return value === candidate.toLowerCase() || text === candidate.toLowerCase();
    }));
    if (!option) throw new Error(`${label}下拉框没有匹配选项：${options.join(' / ')}；可用项：${[...el.options].map(x => x.textContent.trim()).join(', ')}`);
    setNativeValue(el, option.value);
    return true;
  }

  function formatDateForInput(el, schedule) {
    if (el instanceof HTMLInputElement && el.type === 'date') return schedule.date;
    const hint = `${el.getAttribute('placeholder') || ''} ${el.value || ''} ${accessibleName(el)}`;
    if (/MM\s*[/-]\s*DD\s*[/-]\s*YYYY/i.test(hint) || /\d{1,2}\/\d{1,2}\/\d{4}/.test(el.value || '')) {
      return `${String(schedule.month).padStart(2, '0')}/${String(schedule.day).padStart(2, '0')}/${schedule.year}`;
    }
    if (/DD\s*[/-]\s*MM\s*[/-]\s*YYYY/i.test(hint) || /\d{1,2}\.\d{1,2}\.\d{4}/.test(el.value || '')) {
      return `${String(schedule.day).padStart(2, '0')}/${String(schedule.month).padStart(2, '0')}/${schedule.year}`;
    }
    if (/年|月|日/.test(hint)) return `${schedule.year}年${schedule.month}月${schedule.day}日`;
    return schedule.date;
  }

  function formatHourOptions(hour) {
    const h12 = hour % 12 || 12;
    const ampm = hour < 12 ? 'AM' : 'PM';
    const h12pad = String(h12).padStart(2, '0');
    return [
      String(hour), String(hour).padStart(2, '0'), String(h12), h12pad,
      `${h12} ${ampm}`, `${h12pad} ${ampm}`, `${h12}${ampm}`, `${h12}:00 ${ampm}`, `${h12pad}:00 ${ampm}`
    ];
  }

  const META_CALENDAR_MONTHS = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
  };

  function parseMetaCalendarDayLabel(label) {
    const match = String(label || '').trim().match(/^[A-Za-z]+,\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/i);
    if (!match) return null;
    const month = META_CALENDAR_MONTHS[match[2].toLowerCase()];
    if (!month) return null;
    return { day: Number(match[1]), month, year: Number(match[3]) };
  }

  function getVisibleMetaCalendar(platform) {
    const grids = [...document.querySelectorAll('[role="grid"]')]
      .filter(isVisible)
      .map(grid => {
        const days = [...grid.querySelectorAll('[role="button"][aria-label]')]
          .map(button => ({ button, date: parseMetaCalendarDayLabel(button.getAttribute('aria-label')) }))
          .filter(item => item.date);
        if (days.length < 20 || days.length > 42) return null;

        const counts = new Map();
        for (const item of days) {
          const key = `${item.date.year}-${item.date.month}`;
          counts.set(key, (counts.get(key) || 0) + 1);
        }
        const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        if (!ranked.length || (ranked[1] && ranked[1][1] === ranked[0][1])) return null;
        const [year, month] = ranked[0][0].split('-').map(Number);
        return { grid, days, year, month };
      })
      .filter(Boolean);

    if (grids.length !== 1) {
      throw new Error(`${platform} 日期日历无法唯一识别：可见日期网格数量=${grids.length}。没有选择日期。`);
    }
    return grids[0];
  }

  function findMetaCalendarMonthButton(direction, platform) {
    const label = direction === 'next' ? '下个月' : '上个月';
    const matches = [...document.querySelectorAll('button,[role="button"]')]
      .filter(isVisible)
      .filter(el => textOf(el).includes(label));
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) {
      throw new Error(`${platform} 日期日历的「${label}」按钮无法唯一识别：找到 ${reduced.length} 个。没有切换月份。`);
    }
    return reduced[0];
  }

  async function chooseDateFromMetaCalendar(el, schedule, platform) {
    if (!(el instanceof HTMLInputElement) || el.type === 'date') {
      throw new Error(`${platform} 日期控件不是已验证的 Meta 文本日期输入框；停止日历选择。`);
    }
    if (el.disabled || el.readOnly) {
      throw new Error(`${platform} 日期输入框当前不可编辑；没有打开日历。`);
    }

    // Meta does not accept a synthetic text value in this React-controlled date
    // input. Open its own picker and select the exact accessible day button.
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
    let calendar = await waitUntil(
      () => getVisibleMetaCalendar(platform),
      8000, 150, `${platform} 日期日历弹层`
    );

    const targetMonthIndex = schedule.year * 12 + (schedule.month - 1);
    let currentMonthIndex = calendar.year * 12 + (calendar.month - 1);
    let monthSteps = 0;
    while (currentMonthIndex !== targetMonthIndex) {
      if (monthSteps >= 24) {
        throw new Error(`${platform} 日期日历需要切换超过 24 个月；为避免误选，已停止。`);
      }
      const direction = targetMonthIndex > currentMonthIndex ? 'next' : 'previous';
      const navButton = findMetaCalendarMonthButton(direction, platform);
      clickElement(navButton, `${platform} 日期日历${direction === 'next' ? '下个月' : '上个月'}`);
      monthSteps += 1;
      calendar = await waitUntil(() => {
        const next = getVisibleMetaCalendar(platform);
        const nextIndex = next.year * 12 + (next.month - 1);
        return nextIndex === targetMonthIndex || nextIndex !== currentMonthIndex ? next : null;
      }, 5000, 150, `${platform} 日期日历月份切换`);
      currentMonthIndex = calendar.year * 12 + (calendar.month - 1);
    }

    const targetButtons = calendar.days.filter(item =>
      item.date.year === schedule.year &&
      item.date.month === schedule.month &&
      item.date.day === schedule.day
    );
    if (targetButtons.length !== 1) {
      throw new Error(`${platform} 日期日历中无法唯一定位 ${schedule.year}-${String(schedule.month).padStart(2, '0')}-${String(schedule.day).padStart(2, '0')}：找到 ${targetButtons.length} 个。没有选择日期。`);
    }

    const targetButton = targetButtons[0].button;
    if (targetButton.getAttribute('aria-disabled') === 'true' || targetButton.disabled) {
      throw new Error(`${platform} 目标日期在 Meta 日历中不可选：${targetButton.getAttribute('aria-label') || textOf(targetButton)}。`);
    }
    clickElement(targetButton, `${platform} 日期 ${schedule.year}-${String(schedule.month).padStart(2, '0')}-${String(schedule.day).padStart(2, '0')}`);

    try {
      await waitUntil(() => {
        if (!el.isConnected) return false;
        try {
          validateDateReadback(el, schedule, platform);
          return true;
        } catch (_) {
          return false;
        }
      }, 6000, 150, `${platform} 日期回写确认`);
    } catch (_) {
      if (!el.isConnected) {
        throw new Error(`${platform} 选择日期后输入框被页面替换，无法安全回读；已停止后续排期填写。`);
      }
      validateDateReadback(el, schedule, platform);
    }

    return String(el.value ?? textOf(el)).trim();
  }

  async function setMetaSpinbuttonValue(el, expected, kind, platform, report) {
    const label = kind === 'hour' ? '小时' : '分钟';
    if (!(el instanceof HTMLInputElement) || el.getAttribute('role') !== 'spinbutton') {
      throw new Error(`${platform} ${label}不是已验证的 Meta spinbutton；停止方向键调整。`);
    }
    if (el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true') {
      throw new Error(`${platform} ${label}控件当前不可编辑；没有发送方向键。`);
    }

    const min = Number(el.getAttribute('aria-valuemin'));
    const max = Number(el.getAttribute('aria-valuemax'));
    if (!Number.isInteger(min) || !Number.isInteger(max) || expected < min || expected > max) {
      throw new Error(`${platform} ${label}目标值 ${expected} 超出 Meta 控件范围 ${el.getAttribute('aria-valuemin')}–${el.getAttribute('aria-valuemax')}。`);
    }

    el.focus({ preventScroll: true });
    if (document.activeElement !== el) {
      throw new Error(`${platform} ${label}输入框未能获得焦点；没有尝试调整。`);
    }

    const readCurrent = () => {
      if (!el.isConnected) throw new Error(`${platform} ${label}输入框在方向键调整期间被页面替换。`);
      const raw = String(el.getAttribute('aria-valuenow') ?? '').trim();
      const value = Number(raw);
      if (!raw || !Number.isInteger(value)) {
        throw new Error(`${platform} ${label}当前 aria-valuenow 无法读取：${raw || '(空)'}`);
      }
      return value;
    };

    let current = readCurrent();
    if (current < min || current > max) {
      throw new Error(`${platform} ${label}当前值 ${current} 超出控件范围 ${min}–${max}；停止调整。`);
    }

    const delta = expected - current;
    if (Math.abs(delta) > (max - min)) {
      throw new Error(`${platform} ${label}需要调整 ${Math.abs(delta)} 格，超过控件范围；停止调整。`);
    }
    reportProgress(report, `${platform} ${label}当前为 ${current}，目标为 ${String(expected).padStart(2, '0')}；将通过 Meta 方向键调整 ${Math.abs(delta)} 格。`);

    const direction = delta > 0 ? 1 : -1;
    const key = direction > 0 ? 'ArrowUp' : 'ArrowDown';
    const keyCode = direction > 0 ? 38 : 40;
    for (let step = 0; step < Math.abs(delta); step += 1) {
      const before = readCurrent();
      const next = before + direction;
      if (next < min || next > max) {
        throw new Error(`${platform} ${label}调整将越过控件边界 ${min}–${max}；已停止。`);
      }

      el.dispatchEvent(new KeyboardEvent('keydown', {
        key,
        code: key,
        keyCode,
        which: keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        repeat: false
      }));

      await waitUntil(() => {
        const actual = readCurrent();
        return actual === next ? actual : null;
      }, 2500, 75, `${platform} ${label}方向键更新 ${before}→${next}`);
      current = next;
    }

    el.blur();
    await waitUntil(() => readCurrent() === expected ? expected : null,
      3000, 100, `${platform} ${label}失焦后回读确认`);

    const actual = readCurrent();
    if (actual !== expected) {
      throw new Error(`${platform} ${label}方向键调整后回读不一致：实际「${actual}」，预期「${String(expected).padStart(2, '0')}」。`);
    }
    return String(actual);
  }

  async function setScheduleField(el, kind, schedule, platform, report) {
    const isMetaTimeSpinbutton = (kind === 'hour' || kind === 'minute') &&
      el instanceof HTMLInputElement && el.getAttribute('role') === 'spinbutton';
    if (isMetaTimeSpinbutton) {
      const expected = kind === 'hour' ? schedule.hour : schedule.minute;
      const actual = await setMetaSpinbuttonValue(el, expected, kind, platform, report);
      reportProgress(report, `${platform} ${kind} 已通过 Meta 方向键设置并回读：${actual}`);
      return actual;
    }
    if (kind === 'date' && el instanceof HTMLInputElement && el.type !== 'date') {
      const actual = await chooseDateFromMetaCalendar(el, schedule, platform);
      reportProgress(report, `${platform} 日期已通过 Meta 日历选择并回读：${actual}`);
      return actual;
    }
    if (el instanceof HTMLSelectElement) {
      if (kind === 'date') {
        throw new Error(`${platform} 日期字段是下拉框，无法在未验证日期选项结构前自动选择。`);
      }
      if (kind === 'hour') setSelectOption(el, formatHourOptions(schedule.hour), `${platform} 小时`);
      if (kind === 'minute') setSelectOption(el, [String(schedule.minute), String(schedule.minute).padStart(2, '0')], `${platform} 分钟`);
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const value = kind === 'date' ? formatDateForInput(el, schedule) :
        kind === 'hour' ? String(schedule.hour).padStart(2, '0') :
        String(schedule.minute).padStart(2, '0');
      const isDateTextInput = kind === 'date' && el instanceof HTMLInputElement;
      const isTimeSpinbutton = (kind === 'hour' || kind === 'minute') &&
        el instanceof HTMLInputElement && el.getAttribute('role') === 'spinbutton';

      // The date field is a React-controlled text input too. It must receive
      // focus before the native value setter + input/change events; immediately
      // blurring an unfocused field can make Meta revert it to an empty value.
      if (isDateTextInput || isTimeSpinbutton) {
        if (el.disabled || el.readOnly ||
            (isTimeSpinbutton && el.getAttribute('aria-disabled') === 'true')) {
          throw new Error(`${platform} ${kind} 输入框当前不可编辑；停止自动填写。`);
        }
        el.focus({ preventScroll: true });
        if (document.activeElement !== el) {
          throw new Error(`${platform} ${kind} 输入框未能获得焦点；没有尝试写入。`);
        }
      }

      setNativeValue(el, value);

      if (isDateTextInput) {
        // Allow Meta's input handler / React render to settle before blur.
        // If the date was not accepted, leave the field focused for inspection.
        await sleep(200);
        const beforeBlur = el.isConnected ? String(el.value ?? '').trim() : '(输入框已被页面替换)';
        if (beforeBlur !== value) {
          throw new Error(`${platform} 日期输入未被页面接受：当前「${beforeBlur}」，预期「${value}」。输入框保持焦点，未继续填写时间或提交。`);
        }
        el.blur();
        await sleep(250);
        const afterBlur = el.isConnected ? String(el.value ?? '').trim() : '(输入框已被页面替换)';
        if (afterBlur !== value) {
          throw new Error(`${platform} 日期失焦后被页面重置：当前「${afterBlur}」，预期「${value}」。未继续填写时间或提交。`);
        }
      } else {
        el.blur();
      }
    } else {
      throw new Error(`${platform} ${kind} 控件不属于 input/select；停止自动填写。`);
    }
    await uiPause();
    const actual = (kind === 'hour' || kind === 'minute') &&
      el instanceof HTMLInputElement && el.getAttribute('role') === 'spinbutton'
      ? String(el.getAttribute('aria-valuenow') ?? '').trim()
      : String(el.value ?? textOf(el)).trim();
    if (!actual) throw new Error(`${platform} ${kind} 写入后为空，未确认成功`);
    if ((kind === 'hour' || kind === 'minute') &&
        el instanceof HTMLInputElement && el.getAttribute('role') === 'spinbutton') {
      const expected = kind === 'hour' ? schedule.hour : schedule.minute;
      const numericActual = Number(actual);
      if (!Number.isInteger(numericActual) || numericActual !== expected) {
        const label = kind === 'hour' ? '小时' : '分钟';
        throw new Error(`${platform} ${label}写入后回读不一致：实际「${actual}」，预期「${String(expected).padStart(2, '0')}」；已暂停，没有继续填写其他排期字段。`);
      }
    }
    reportProgress(report, `${platform} ${kind} 已写入：${actual}`);
    return actual;
  }

  function validateDateReadback(el, schedule, platform) {
    const value = String(el.value ?? textOf(el)).trim();
    if (el instanceof HTMLInputElement && el.type === 'date') {
      if (value !== schedule.date) throw new Error(`${platform} 日期回读不一致：实际「${value}」，预期「${schedule.date}」`);
      return;
    }
    const iso = value.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
    if (iso) {
      if (Number(iso[1]) !== schedule.year || Number(iso[2]) !== schedule.month || Number(iso[3]) !== schedule.day) {
        throw new Error(`${platform} 日期回读不一致：实际「${value}」，预期「${schedule.date}」`);
      }
      return;
    }
    const us = value.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (us) {
      if (Number(us[1]) !== schedule.month || Number(us[2]) !== schedule.day || Number(us[3]) !== schedule.year) {
        throw new Error(`${platform} 日期回读不一致：实际「${value}」，预期「${schedule.date}」`);
      }
      return;
    }
    const eu = value.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
    if (eu) {
      if (Number(eu[1]) !== schedule.day || Number(eu[2]) !== schedule.month || Number(eu[3]) !== schedule.year) {
        throw new Error(`${platform} 日期回读不一致：实际「${value}」，预期「${schedule.date}」`);
      }
      return;
    }
    throw new Error(`${platform} 日期回读格式无法核验：实际「${value}」，预期「${schedule.date}」`);
  }

  function validateTimeReadback(el, expected, kind, platform) {
    const isTimeSpinbutton = el instanceof HTMLInputElement &&
      el.getAttribute('role') === 'spinbutton';
    const value = isTimeSpinbutton
      ? String(el.getAttribute('aria-valuenow') ?? '').trim()
      : String(el.value ?? textOf(el)).trim();
    const match = value.match(/\d{1,2}/);
    if (!match) throw new Error(`${platform} ${kind}回读格式无法核验：实际「${value}」`);
    let actual = Number(match[0]);
    if (kind === '小时' && /PM/i.test(value)) actual = (actual % 12) + 12;
    else if (kind === '小时' && /AM/i.test(value)) actual = actual % 12;
    if (actual !== expected) throw new Error(`${platform} ${kind}回读不一致：实际「${value}」，预期「${String(expected).padStart(2, '0')}」`);
  }

  async function fillPlatformSchedule(platform, schedule, report) {
    const fields = locateScheduleFields(platform);
    await setScheduleField(fields.date, 'date', schedule, platform, report);
    await setScheduleField(fields.hour, 'hour', schedule, platform, report);
    await setScheduleField(fields.minute, 'minute', schedule, platform, report);
    validateDateReadback(fields.date, schedule, platform);
    validateTimeReadback(fields.hour, schedule.hour, '小时', platform);
    validateTimeReadback(fields.minute, schedule.minute, '分钟', platform);
    reportProgress(report, `✅ ${platform} 排期核验通过：${schedule.date} ${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`);
    return fields;
  }

  function findFinalScheduleButton() {
    const modeGroup = scheduleModeSelectorGroup();
    const allButtons = [...document.querySelectorAll('button,[role="button"]')]
      .filter(isVisible)
      .filter(el => !modeGroup || !modeGroup.contains(el));

    // The schedule-mode option is inside the mode selector group and has
    // already been excluded above. The captured Meta DOM showed the final
    // footer action may render as「发定时帖」, while some UI text surfaces show
    //「发定时贴」. Accept either exact label only OUTSIDE the mode selector;
    // never fall back to「分享」or「立即分享」.
    const preferredLabels = ['发定时贴', '发定时帖'];
    for (const label of preferredLabels) {
      const matches = allButtons.filter(el =>
        textOf(el) === label || normalize(el.getAttribute('aria-label')) === label
      );
      const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
      if (reduced.length === 1) return reduced[0];
      if (reduced.length > 1) {
        const details = reduced.map(el => `${el.tagName}[role=${el.getAttribute('role') || ''}] text=${textOf(el)} disabled=${Boolean(el.disabled)} aria-disabled=${el.getAttribute('aria-disabled') || ''}`);
        throw new Error(`最终「${label}」按钮定位不唯一：找到 ${reduced.length} 个候选。没有点击任何按钮。候选=${details.join(' / ')}`);
      }
    }

    const details = allButtons
      .filter(el => /发定时|分享/.test(textOf(el) || normalize(el.getAttribute('aria-label'))))
      .map(el => `${el.tagName}[role=${el.getAttribute('role') || ''}] text=${textOf(el)} disabled=${Boolean(el.disabled)} aria-disabled=${el.getAttribute('aria-disabled') || ''}`);
    throw new Error(`未能唯一定位最终「发定时贴/发定时帖」按钮。没有点击任何按钮。候选=${details.join(' / ') || '(无)'}`);
  }

  function getNewSuccessNotice(beforeText) {
    const baseline = normalize(beforeText);
    const notices = [...document.querySelectorAll('[role="alert"],[role="status"],[aria-live="assertive"],[aria-live="polite"]')]
      .filter(isVisible).map(textOf).filter(Boolean);
    const successPattern = /已预设发布时间|已安排|已排期|已定时|已预约|计划发布|成功安排|帖子已创建|scheduled|successfully scheduled/i;
    const matched = notices.find(text => successPattern.test(text) && !baseline.includes(text));
    if (matched) return matched;

    // Meta's actual successful scheduling confirmation is「Reels 已预设发布时间」.
    // It may be rendered as ordinary page text rather than an aria-live notice,
    // so inspect the post-click body text as well and require a phrase absent
    // from the pre-click snapshot.
    const after = sleepText();
    const phrases = ['Reels 已预设发布时间', '已预设发布时间', '已安排', '已排期', '已定时', '已预约', '计划发布', '成功安排', '帖子已创建'];
    for (const rawPhrase of phrases) {
      const phrase = normalize(rawPhrase);
      const at = after.lastIndexOf(phrase);
      if (at >= 0 && !baseline.includes(phrase)) {
        return after.slice(Math.max(0, at - 80), Math.min(after.length, at + 220));
      }
    }
    return null;
  }

  async function submitScheduleOnce(report, markFinalSubmit, expectedCaption) {
    // Diagnostic build: inspect any caption value still exposed by the final
    // scheduling page before the one allowed submit click.
    captionAudit(expectedCaption, '最终提交前', report);
    const button = findFinalScheduleButton();
    const beforeText = sleepText();
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
      throw new Error(`最终「${textOf(button)}」按钮当前不可用；未点击。`);
    }
    reportProgress(report, `最终预检通过：FB/IG 日期、小时、分钟均已回读核验；现在只点击一次排期模式选项组之外、文字完全等于「${textOf(button)}」的最终提交按钮。`);
    button.scrollIntoView({ block: 'center', inline: 'nearest' });
    button.click();
    if (typeof markFinalSubmit === 'function') markFinalSubmit();
    report({ type: 'stage', stage: 'final-submit-clicked' });
    reportProgress(report, `⚠️ 已点击一次最终「${textOf(button)}」按钮；只等待预约成功证据，不会再次点击。`);

    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const evidence = getNewSuccessNotice(beforeText);
      if (evidence) {
        await sleep(1000);
        const stable = getNewSuccessNotice(beforeText);
        if (stable) {
          reportProgress(report, `✅ Meta 显示新的预约成功提示：${stable}`);
          return { success: true, finalSubmitClicked: true, evidence: stable };
        }
      }
      const text = sleepText();
      if (/(发生错误|无法安排|预约失败|发布失败|出错了)/.test(text)) {
        const tail = text.slice(-700);
        reportProgress(report, `最终按钮点击后页面出现提示：${tail}`);
        // Even with an error-looking page, the request may have reached the backend. Treat this as uncertain.
        break;
      }
      await sleep(500);
    }
    return {
      success: false,
      finalSubmitClicked: true,
      clicked: true,
      uncertain: true,
      reason: `最终「${textOf(button)}」按钮已点击，但 120 秒内没有捕获到明确的新预约成功提示。请检查计划内容中 Facebook 与 Instagram 两边的排期状态；不要重新提交。`,
    };
  }

  async function runMeta(payload, videoFile, coverFile, report) {
    let finalSubmitClicked = false;
    try {
      assertMetaPage();
      if (!(videoFile instanceof File) || !(coverFile instanceof File)) {
        throw new Error('没有收到有效的 MP4 与 JPG File 对象；没有操作页面。');
      }
      if (!/\.mp4$/i.test(videoFile.name)) throw new Error(`视频不是 MP4：${videoFile.name}`);
      if (!/\.jpe?g$/i.test(coverFile.name)) throw new Error(`封面不是 JPG：${coverFile.name}`);
      if (!payload.caption || !payload.caption.trim()) throw new Error('CSV 完整描述为空');
      if (!payload.schedule || !Number.isInteger(payload.schedule.year)) throw new Error('Meta 排期数据无效');

      reportProgress(report, `当前 Meta 页面：${location.href}`);
      await configureFirstPage(payload, videoFile, coverFile, report);
      await passThroughVideoEditorPage(report, payload.caption);
      await configureThirdPage(report);
      captionAudit(payload.caption, '第三页设置完成后', report);

      reportProgress(report, `开始设置 Meta 排期：${payload.schedule.date} ${String(payload.schedule.hour).padStart(2, '0')}:${String(payload.schedule.minute).padStart(2, '0')}（Asia/Shanghai）`);
      await fillPlatformSchedule('Facebook', payload.schedule, report);
      await fillPlatformSchedule('Instagram', payload.schedule, report);

      const result = await submitScheduleOnce(report, () => { finalSubmitClicked = true; }, payload.caption);
      finalSubmitClicked = !!result.finalSubmitClicked || finalSubmitClicked;
      if (result.success) captionAudit(payload.caption, '预约成功提示页', report);
      return result;
    } catch (error) {
      return {
        success: false,
        finalSubmitClicked,
        clicked: finalSubmitClicked,
        uncertain: finalSubmitClicked,
        reason: error?.message || String(error)
      };
    }
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'meta-workflow') return;
    let busy = false;
    try {
      const text = sleepText();
      const stage = /创建 Reels/i.test(text) ? 'Reels composer' : /Reels/i.test(text) ? 'Reels page' : 'unknown';
      port.postMessage({
        type: 'ready',
        href: location.href,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        stage
      });
    } catch { return; }

    port.onMessage.addListener(async message => {
      if (message?.type === 'probe-composer') {
        if (busy) {
          port.postMessage({ type: 'composer-probe', result: { ready: false, diagnostics: 'Meta 页面仍有任务运行' } });
          return;
        }
        try {
          const result = await waitUntil(() => {
            const probe = inspectEmptyComposer();
            return probe.ready ? probe : null;
          }, 45000, 500, '新的空白 Reels 创建页');
          port.postMessage({ type: 'composer-probe', result });
        } catch (error) {
          const probe = inspectEmptyComposer();
          port.postMessage({ type: 'composer-probe', result: { ...probe, ready: false, reason: error?.message || String(error) } });
        }
        return;
      }
      if (message?.type !== 'run-meta') return;
      if (busy) {
        port.postMessage({ type: 'done', result: { success: false, reason: '当前 Meta 页面已有任务，拒绝并发操作。' } });
        return;
      }
      busy = true;
      try {
        const result = await runMeta(message.payload || {}, message.videoFile, message.coverFile, event => {
          try { port.postMessage(event); } catch { /* Port may have closed. */ }
        });
        port.postMessage({ type: 'done', result });
      } catch (error) {
        port.postMessage({ type: 'done', result: { success: false, clicked: false, uncertain: false, reason: error?.message || String(error) } });
      } finally {
        busy = false;
      }
    });
  });
})();
