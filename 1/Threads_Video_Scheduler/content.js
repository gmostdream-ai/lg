(() => {
  'use strict';

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const normalizeText = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const bodyText = () => normalize(document.body?.innerText || '');
  const isVisible = element => {
    if (!element?.isConnected) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0' && element.getClientRects().length > 0;
  };
  const reportProgress = (report, message) => report({ type: 'progress', message });
  const BRIDGE = 'LRX_THREADS_FILE_BRIDGE_V1';

  async function waitUntil(test, timeout = 10000, interval = 200, label = '页面状态') {
    const end = Date.now() + timeout;
    let lastError;
    while (Date.now() < end) {
      try {
        const value = await test();
        if (value) return value;
      } catch (error) { lastError = error; }
      await sleep(interval);
    }
    if (lastError) throw lastError;
    throw new Error(`等待${label}超时（${Math.round(timeout / 1000)} 秒）`);
  }

  function clickElement(element, label) {
    if (!element || !isVisible(element)) throw new Error(`${label}不可见，未点击。`);
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') throw new Error(`${label}当前不可用，未点击。`);
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    element.click();
  }

  function visibleElements(selector, root = document) {
    return [...root.querySelectorAll(selector)].filter(isVisible);
  }
  function exactText(element) {
    return normalize(element?.innerText || element?.textContent || '');
  }
  function findByExactText(root, selector, names) {
    const wanted = new Set(names.map(value => normalize(value).toLowerCase()));
    const matches = visibleElements(selector, root).filter(element => wanted.has(exactText(element).toLowerCase()));
    return matches.filter(element => !matches.some(other => other !== element && element.contains(other)));
  }
  function getComposerDialog() {
    const dialogs = visibleElements('[role="dialog"]');
    const matches = dialogs.filter(dialog => dialog.querySelector('[contenteditable="true"][role="textbox"][data-lexical-editor="true"]'));
    if (matches.length > 1) throw new Error(`Threads 页面有 ${matches.length} 个发帖窗口，无法唯一定位。`);
    return matches[0] || null;
  }
  function getCaptionEditor(dialog = getComposerDialog()) {
    if (!dialog) throw new Error('当前没有打开 Threads 发帖窗口。');
    const editors = visibleElements('[contenteditable="true"][role="textbox"][data-lexical-editor="true"]', dialog);
    if (editors.length !== 1) throw new Error(`Threads 正文编辑框定位不唯一：${editors.length} 个。`);
    return editors[0];
  }
  function readEditor(editor) { return normalizeText(editor?.innerText ?? editor?.textContent ?? ''); }

  const NEW_THREAD_LABELS = [
    'New thread', 'New Thread', '新帖子', '新建帖子', '新串文', '新建串文',
    '发起帖子', '发布新帖子', '发帖', '开始发帖', '创建帖子', '创建新帖子',
    '发起新话题', '新话题', '建立串文', '新增串文', '發起串文', '新增串文',
    '建立主題', '新增主題', '開始串文', '發文', '新增貼文', '建立貼文', '發起貼文'
  ];
  function getAccessibleLabels(element) {
    const values = [
      element?.getAttribute('aria-label'), element?.getAttribute('title'),
      element?.innerText, element?.textContent
    ];
    try {
      values.push(...[...element.querySelectorAll('svg title,[title]')].map(node => node.textContent || node.getAttribute('title')));
    } catch {}
    return values.map(value => normalize(value).toLowerCase()).filter(Boolean);
  }
  function findNewThreadCandidates() {
    const selector = 'button,[role="button"],[aria-label],[title]';
    const wanted = new Set(NEW_THREAD_LABELS.map(value => normalize(value).toLowerCase()));
    const all = visibleElements(selector).filter(element => getAccessibleLabels(element).some(value => wanted.has(value)));
    const isClickable = element => element.matches('button,[role="button"]');
    // Keep the outer clickable control if a nested label/icon also matched.
    return all.filter(element => {
      if (!isClickable(element)) return false;
      return !all.some(other => other !== element && isClickable(other) && other.contains(element));
    });
  }
  function findNewThreadButton() {
    const candidates = findNewThreadCandidates();
    if (candidates.length !== 1) {
      const visibleLabels = visibleElements('button,[role="button"]').map(element => getAccessibleLabels(element)[0] || '(无文字)').slice(0, 24);
      throw new Error(`无法唯一定位 Threads「New thread」按钮：${candidates.length} 个。当前可见按钮样本：${visibleLabels.join(' | ') || '无'}。`);
    }
    return candidates[0];
  }
  function findAttachMediaButton(dialog) {
    const byLabel = visibleElements('[aria-label="Attach media"],[aria-label="添加媒体"],[aria-label="附加媒体"]', dialog);
    if (byLabel.length === 1) return byLabel[0];
    const byText = findByExactText(dialog, 'button,[role="button"]', ['Attach media', '添加媒体', '附加媒体']);
    if (byText.length !== 1) throw new Error(`无法唯一定位 Threads「Attach media」按钮：${byLabel.length + byText.length} 个。`);
    return byText[0];
  }
  function findMoreButton(dialog) {
    const byLabel = visibleElements('[aria-label="More"],[aria-label="更多"]', dialog);
    if (byLabel.length === 1) return byLabel[0];
    const byText = findByExactText(dialog, 'button,[role="button"]', ['More', '更多']);
    if (byText.length !== 1) throw new Error(`无法唯一定位发帖窗口内的 More 按钮：${byLabel.length + byText.length} 个。`);
    return byText[0];
  }

  function inspectHome() {
    const editors = visibleElements('[contenteditable="true"][role="textbox"][data-lexical-editor="true"]');
    const dialogs = visibleElements('[role="dialog"]');
    const composerDialogs = dialogs.filter(dialog => dialog.querySelector('[contenteditable="true"][role="textbox"][data-lexical-editor="true"]'));
    const newThreadCount = findNewThreadCandidates().length;

    // A user may already have opened a fresh, empty composer after the first
    // attempt. Reuse it instead of rejecting the page or opening another one.
    if (composerDialogs.length === 1 && editors.length === 1) {
      const editor = editors[0];
      const text = readEditor(editor);
      const removeButtons = findByExactText(composerDialogs[0], 'button,[role="button"]', ['Remove', '移除', '删除附件', '移除附件', '刪除附件']);
      const clean = !text && removeButtons.length === 0;
      return {
        ready: clean,
        startMode: 'existing-composer',
        diagnostics: `已有发帖窗口=${composerDialogs.length}；正文为空=${!text}；媒体附件移除按钮=${removeButtons.length}；其他弹窗=${dialogs.length - composerDialogs.length}`
      };
    }

    const cleanHome = editors.length === 0 && dialogs.length === 0 && newThreadCount === 1;
    const buttons = visibleElements('button,[role="button"]').map(element => getAccessibleLabels(element)[0] || '(无文字)').slice(0, 18);
    return {
      ready: cleanHome,
      startMode: cleanHome ? 'home' : null,
      diagnostics: `正文编辑框=${editors.length}；打开弹窗=${dialogs.length}；包含正文框的发帖窗口=${composerDialogs.length}；New thread 按钮=${newThreadCount}；页面=${location.href}；可见按钮样本=${buttons.join(' | ') || '无'}`
    };
  }

  function armFilePicker(file, report, timeout = 25000) {
    let readyResolve, readyReject, resultResolve, resultReject;
    let readyDone = false, resultDone = false, captured = false;
    const requestId = `threads-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const result = new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
    result.catch(() => {});
    const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMessage); };
    const fail = error => {
      if (!readyDone) { readyDone = true; readyReject(error); }
      if (!resultDone) { resultDone = true; cleanup(); resultReject(error); }
    };
    const timer = setTimeout(() => fail(new Error(`等待 Threads 视频文件控件超时：${captured ? '文件已注入但页面 change 回报未完成' : '没有触发视频文件控件'}。`)), timeout);

    function onMessage(event) {
      if (event.source !== window || event.origin !== location.origin) return;
      const message = event.data;
      if (!message || message.channel !== BRIDGE || message.source !== 'page' || message.requestId !== requestId) return;
      if (message.type === 'armed' && !readyDone) {
        readyDone = true;
        readyResolve(true);
        reportProgress(report, 'Threads 视频文件桥接已就绪，准备触发媒体选择控件。');
      } else if (message.type === 'captured') {
        captured = true;
        reportProgress(report, `已捕获 Threads 视频文件控件：${file.name}；准备注入原始 File。`);
      } else if (message.type === 'dispatched' && !resultDone) {
        resultDone = true;
        cleanup();
        reportProgress(report, `✅ MP4 已注入并触发 Threads 文件 change：${file.name}`);
        resultResolve({ file, accept: message.accept || '', multiple: !!message.multiple });
      } else if (message.type === 'error') {
        fail(new Error(message.message || 'Threads 视频文件注入失败。'));
      }
    }

    window.addEventListener('message', onMessage);
    window.postMessage({ channel: BRIDGE, source: 'extension', type: 'arm', requestId, kind: 'video', file }, location.origin);
    return {
      ready,
      result,
      cancel(reason) {
        window.postMessage({ channel: BRIDGE, source: 'extension', type: 'cancel', requestId }, location.origin);
        fail(new Error(reason || 'Threads 文件注入取消。'));
      }
    };
  }

  async function attachVideo(file, report) {
    if (!(file instanceof File) || !file.size || !/\.mp4$/i.test(file.name)) {
      throw new Error('传入的 Threads 视频不是有效 MP4 File 对象。');
    }
    const dialog = getComposerDialog();
    if (!dialog) throw new Error('上传视频前没有 Threads 发帖窗口。');
    const attachButton = findAttachMediaButton(dialog);
    const pending = armFilePicker(file, report);
    try {
      await pending.ready;
      clickElement(attachButton, 'Threads「Attach media」按钮');
      await pending.result;
    } catch (error) {
      pending.cancel(error.message);
      throw error;
    }

    // This only verifies the chosen file is attached to the composer. It does not
    // inspect upload percentage, network completion, or media-processing state.
    const currentDialog = await waitUntil(() => getComposerDialog(), 12000, 200, 'Threads 发帖窗口');
    const removeButtons = findByExactText(currentDialog, 'button,[role="button"]', ['Remove', '移除', '删除附件']);
    if (removeButtons.length !== 1) {
      await waitUntil(() => {
        const d = getComposerDialog();
        return d && findByExactText(d, 'button,[role="button"]', ['Remove', '移除', '删除附件']).length === 1;
      }, 30000, 300, '视频附件预览');
    }
    reportProgress(report, '✅ 已确认视频作为附件出现在发帖窗口；按要求不检测上传进度或上传完成状态。');
  }

  function requestSystemClipboard(port, text) {
    return new Promise((resolve, reject) => {
      const requestId = `threads-clip-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        port.onMessage.removeListener(onMessage);
        port.onDisconnect.removeListener(onDisconnect);
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        error ? reject(error) : resolve(value);
      };
      const onMessage = message => {
        if (message?.type !== 'clipboard-write-result' || message.requestId !== requestId) return;
        if (message.success) finish(null, true);
        else finish(new Error(message.error || '扩展侧写入系统剪贴板失败。'));
      };
      const onDisconnect = () => finish(new Error('侧栏连接中断，未能写入系统剪贴板。'));
      const timer = setTimeout(() => finish(new Error('等待侧栏写入系统剪贴板超时。')), 15000);
      port.onMessage.addListener(onMessage);
      port.onDisconnect.addListener(onDisconnect);
      try { port.postMessage({ type: 'clipboard-write-request', requestId, text }); }
      catch (error) { finish(new Error(`请求写入系统剪贴板失败：${error.message || String(error)}`)); }
    });
  }

  function requestTrustedBrowserPaste(x, y) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'LRX_THREADS_TRUSTED_PASTE', x, y }, response => {
        const lastError = chrome.runtime.lastError;
        if (lastError) { reject(new Error(`浏览器级 Ctrl+V 调用失败：${lastError.message}`)); return; }
        if (!response?.ok) { reject(new Error(response?.error || '浏览器级 Ctrl+V 未成功执行。')); return; }
        resolve(response);
      });
    });
  }

  async function fillCaption(caption, report, port) {
    const target = normalizeText(caption);
    if (!target) throw new Error('删除最后一行标签后，Threads 正文变为空。');
    if (Array.from(target).length > 500) throw new Error(`Threads 正文超过 500 字符：${Array.from(target).length}。`);
    let editor = getCaptionEditor();
    if (!editor.isContentEditable) throw new Error('Threads 正文编辑框不可编辑。');
    const before = readEditor(editor);
    if (before) throw new Error(`Threads 正文框不是空白（已有 ${Array.from(before).length} 字符），拒绝覆盖。`);

    await requestSystemClipboard(port, target);
    reportProgress(report, `✅ 系统剪贴板已准备 Threads 正文（${Array.from(target).length}/500 字符）；准备真实鼠标点击与 Ctrl+V。`);
    editor.scrollIntoView({ block: 'center', inline: 'nearest' });
    await sleep(180);
    editor = getCaptionEditor();
    const rect = editor.getBoundingClientRect();
    const visibleLeft = Math.max(0, rect.left);
    const visibleTop = Math.max(0, rect.top);
    const visibleRight = Math.min(window.innerWidth, rect.right);
    const visibleBottom = Math.min(window.innerHeight, rect.bottom);
    const visibleWidth = visibleRight - visibleLeft;
    const visibleHeight = visibleBottom - visibleTop;
    const geometry = [rect.left, rect.top, rect.right, rect.bottom, rect.width, rect.height,
      window.innerWidth, window.innerHeight, visibleWidth, visibleHeight];
    if (!geometry.every(Number.isFinite) || rect.width < 24 || rect.height < 8 || visibleWidth < 12 || visibleHeight < 8) {
      throw new Error(`Threads 正文框没有足够的可点击区域（元素 ${Math.round(rect.width)}×${Math.round(rect.height)} px；可见 ${Math.round(visibleWidth)}×${Math.round(visibleHeight)} px）。`);
    }
    const x = Math.round(visibleLeft + Math.min(28, Math.max(4, visibleWidth * 0.08)));
    const y = Math.round(visibleTop + visibleHeight / 2);
    const hit = document.elementFromPoint(x, y);
    if (!hit || (hit !== editor && !editor.contains(hit))) {
      const hitInfo = hit ? `${hit.tagName.toLowerCase()}[role=${hit.getAttribute('role') || ''}]` : 'null';
      throw new Error(`Threads 正文框点击位置被其他页面元素遮挡（${hitInfo}），未执行粘贴。`);
    }

    const trusted = { mouseDown: false, paste: false, input: false };
    const inEditor = event => {
      try { return event.composedPath().includes(editor) || editor.contains(event.target); }
      catch { return editor.contains(event.target); }
    };
    const onMouseDown = event => { if (event.isTrusted && inEditor(event)) trusted.mouseDown = true; };
    const onPaste = event => { if (event.isTrusted && inEditor(event)) trusted.paste = true; };
    const onInput = event => { if (event.isTrusted && inEditor(event)) trusted.input = true; };
    editor.addEventListener('mousedown', onMouseDown, true);
    editor.addEventListener('paste', onPaste, true);
    editor.addEventListener('input', onInput, true);
    try {
      await requestTrustedBrowserPaste(x, y);
      const pasted = await waitUntil(() => {
        const current = getCaptionEditor();
        const text = readEditor(current);
        return text === target ? text : false;
      }, 20000, 200, 'Threads 正文完整粘贴');
      await sleep(350);
      const reread = readEditor(getCaptionEditor());
      if (reread !== target) throw new Error(`Threads 正文回读不一致：预期 ${Array.from(target).length} 字符，实际 ${Array.from(reread).length} 字符。`);
      if (!trusted.mouseDown || !trusted.paste || !trusted.input) {
        reportProgress(report, `⚠️ 正文内容回读一致，但可信事件观测不完整（mouseDown=${trusted.mouseDown}, paste=${trusted.paste}, input=${trusted.input}）；仍以正文回读为准。`);
      } else {
        reportProgress(report, '✅ 已观察到可信鼠标点击、paste 和 input 事件，正文回读与 CSV 清理后内容完全一致。');
      }
      return pasted;
    } finally {
      editor.removeEventListener('mousedown', onMouseDown, true);
      editor.removeEventListener('paste', onPaste, true);
      editor.removeEventListener('input', onInput, true);
    }
  }

  function findScheduleMenuItem() {
    const names = ['Schedule...', 'Schedule…', '安排时间...', '安排时间…', '定时发布...', '定时发布', '预约...'];
    const matches = findByExactText(document, '[role="menuitem"]', names);
    if (matches.length !== 1) throw new Error(`More 菜单中的 Schedule 项定位不唯一：${matches.length} 个。`);
    return matches[0];
  }
  function findDateInput(name) {
    const selector = `input[type="text"][placeholder="${name}"]`;
    const found = visibleElements(selector);
    if (found.length !== 1) throw new Error(`Threads 日期时间弹窗的 ${name} 输入框定位不唯一：${found.length} 个。`);
    return found[0];
  }
  function monthIndex(monthName) {
    const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const index = names.findIndex(name => name.toLowerCase() === String(monthName).toLowerCase());
    return index < 0 ? -1 : index;
  }
  function getDisplayedMonth() {
    const visibleDialogs = visibleElements('[role="dialog"]');
    const haystack = visibleDialogs.map(dialog => dialog.innerText || dialog.textContent || '').join('\n');
    const english = haystack.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i);
    if (english) return { year: Number(english[2]), month: monthIndex(english[1]) + 1 };
    const chinese = haystack.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月/);
    if (chinese) return { year: Number(chinese[1]), month: Number(chinese[2]) };
    return null;
  }
  function addMonths(year, month, amount) {
    const date = new Date(year, month - 1 + amount, 1);
    return { year: date.getFullYear(), month: date.getMonth() + 1 };
  }
  function sameMonth(a, b) { return !!a && !!b && a.year === b.year && a.month === b.month; }
  function findMonthNavButton(direction) {
    const labels = direction === 'next'
      ? ['Next Month', '下个月', '下一月']
      : ['Previous Month', '上个月', '上一月'];
    const matches = visibleElements('button[aria-label],button[title]')
      .filter(button => labels.some(label => normalize(button.getAttribute('aria-label') || button.title).toLowerCase() === label.toLowerCase()));
    if (matches.length !== 1) throw new Error(`Threads 日历${direction === 'next' ? '下' : '上'}月按钮定位不唯一：${matches.length} 个。`);
    return matches[0];
  }
  function readCellDay(cell) {
    const attrs = [cell.getAttribute('aria-label'), cell.getAttribute('title'), cell.getAttribute('data-date'), cell.getAttribute('datetime')].filter(Boolean).join(' ');
    const full = `${attrs} ${cell.innerText || ''} ${cell.textContent || ''}`.trim();
    const monthMatch = full.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,?\s+20\d{2})?/i);
    if (monthMatch) return Number(monthMatch[2]);
    const iso = full.match(/20\d{2}-\d{2}-(\d{2})/);
    if (iso) return Number(iso[1]);
    const text = normalize(cell.innerText || cell.textContent || '');
    if (/^\d{1,2}$/.test(text)) return Number(text);
    const spanTexts = [...cell.querySelectorAll('span')].map(span => normalize(span.innerText || span.textContent || '')).filter(v => /^\d{1,2}$/.test(v));
    if (spanTexts.length === 1) return Number(spanTexts[0]);
    const numbers = full.match(/\b\d{1,2}\b/g) || [];
    return numbers.length === 1 ? Number(numbers[0]) : null;
  }
  function findDayCell(schedule, shownMonth) {
    const cells = visibleElements('[role="gridcell"]');
    if (!cells.length) throw new Error('Threads 日历没有可见的日期单元格。');
    const fullDate = `${schedule.year}-${String(schedule.month).padStart(2, '0')}-${String(schedule.day).padStart(2, '0')}`;
    const explicit = cells.filter(cell => {
      const attrs = [cell.getAttribute('aria-label'), cell.getAttribute('title'), cell.getAttribute('data-date'), cell.getAttribute('datetime')].join(' ');
      return attrs.includes(fullDate);
    });
    if (explicit.length === 1) return explicit[0];
    if (explicit.length > 1) throw new Error(`Threads 日历中完整日期 ${fullDate} 出现多次，拒绝猜测。`);

    const dayMatches = cells.filter(cell => readCellDay(cell) === schedule.day);
    if (dayMatches.length === 1) return dayMatches[0];
    if (dayMatches.length > 1 && sameMonth(shownMonth, schedule)) {
      // Infer the calendar's week-start convention from the first visible cell.
      // This avoids selecting a duplicate day number from the adjacent month.
      const firstDay = readCellDay(cells[0]);
      const firstOfMonth = new Date(schedule.year, schedule.month - 1, 1);
      const weekday = firstOfMonth.getDay();
      const possibleOffsets = [weekday, (weekday + 6) % 7]; // Sunday-first, Monday-first
      for (const offset of possibleOffsets) {
        const expectedFirstCell = new Date(schedule.year, schedule.month - 1, 1 - offset).getDate();
        if (firstDay === expectedFirstCell) {
          const index = offset + schedule.day - 1;
          if (cells[index] && readCellDay(cells[index]) === schedule.day) return cells[index];
        }
      }
    }
    throw new Error(`Threads 日历中日期 ${schedule.date} 无法唯一定位（同日数字匹配 ${dayMatches.length} 个）；拒绝选择错误日期。`);
  }

  function setNativeInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, String(value)); else input.value = String(value);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.blur();
  }

  async function setScheduleDateTime(schedule, report) {
    const more = findMoreButton(getComposerDialog());
    clickElement(more, 'Threads 发帖窗口 More');
    const menuItem = await waitUntil(() => {
      const names = ['Schedule...', 'Schedule…', '安排时间...', '安排时间…', '定时发布...', '定时发布', '预约...'];
      const found = findByExactText(document, '[role="menuitem"]', names);
      return found.length === 1 ? found[0] : false;
    }, 10000, 200, 'More 菜单的 Schedule 项');
    clickElement(menuItem, 'Threads More 菜单 Schedule...');
    reportProgress(report, '已打开 Threads 排期日历。');

    await waitUntil(() => visibleElements('[role="gridcell"]').length >= 28, 10000, 200, 'Threads 日历日期网格');
    let shown = getDisplayedMonth() || { year: new Date().getFullYear(), month: new Date().getMonth() + 1 };
    let guard = 0;
    while (!sameMonth(shown, schedule) && guard < 36) {
      const currentIndex = shown.year * 12 + shown.month;
      const targetIndex = schedule.year * 12 + schedule.month;
      const direction = targetIndex > currentIndex ? 'next' : 'previous';
      const button = findMonthNavButton(direction);
      clickElement(button, `Threads 日历${direction === 'next' ? '下' : '上'}月`);
      await sleep(250);
      shown = getDisplayedMonth() || addMonths(shown.year, shown.month, direction === 'next' ? 1 : -1);
      guard++;
    }
    if (!sameMonth(shown, schedule)) throw new Error(`Threads 日历月份无法切换到 ${schedule.year}-${String(schedule.month).padStart(2, '0')}；当前识别 ${shown.year}-${String(shown.month).padStart(2, '0')}。`);

    const dayCell = findDayCell(schedule, shown);
    clickElement(dayCell, `Threads 日历日期 ${schedule.date}`);
    reportProgress(report, `已选择日历日期：${schedule.date}。`);
    await waitUntil(() => {
      const hour = visibleElements('input[type="text"][placeholder="hh"]');
      const minute = visibleElements('input[type="text"][placeholder="mm"]');
      return hour.length === 1 && minute.length === 1;
    }, 10000, 200, 'Threads 小时和分钟输入框');

    const hour = findDateInput('hh');
    const minute = findDateInput('mm');
    setNativeInputValue(hour, String(schedule.hour).padStart(2, '0'));
    setNativeInputValue(minute, String(schedule.minute).padStart(2, '0'));
    const hourValue = normalize(hour.value), minuteValue = normalize(minute.value);
    if (hourValue !== String(schedule.hour).padStart(2, '0') || minuteValue !== String(schedule.minute).padStart(2, '0')) {
      throw new Error(`Threads 日期时间输入回读不一致：${hourValue}:${minuteValue}，预期 ${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}。`);
    }

    const doneButtons = findByExactText(getComposerDialog(), 'button,[role="button"]', ['Done', '完成']);
    if (doneButtons.length !== 1) throw new Error(`Threads 日期时间弹窗的 Done 按钮定位不唯一：${doneButtons.length} 个。`);
    clickElement(doneButtons[0], 'Threads 日历 Done');
    await waitUntil(() => {
      const dialog = getComposerDialog();
      return dialog && visibleElements('input[placeholder="hh"],input[placeholder="mm"]', dialog).length === 0;
    }, 10000, 200, 'Threads 日期时间弹窗关闭');
    reportProgress(report, `✅ 日期时间已设置并回读：${schedule.date} ${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}（GMT+8）。`);
  }

  function expectedToastSubstring(schedule) {
    const date = new Date(schedule.year, schedule.month - 1, schedule.day, schedule.hour, schedule.minute, 0, 0);
    const month = new Intl.DateTimeFormat('en-US', { month: 'short' }).format(date);
    const hour12 = date.getHours() % 12 || 12;
    const minute = String(date.getMinutes()).padStart(2, '0');
    const ampm = date.getHours() >= 12 ? 'PM' : 'AM';
    return `${month} ${date.getDate()} at ${hour12}:${minute} ${ampm}`;
  }
  function getVisibleAlertTexts() {
    return visibleElements('[role="alert"]').map(element => normalize(element.innerText || element.textContent || '')).filter(Boolean);
  }
  async function waitForSuccessToast(schedule, preexistingAlerts, report) {
    const expected = expectedToastSubstring(schedule);
    const previous = new Set(preexistingAlerts);
    const end = Date.now() + 90000;
    let lastAlert = '';
    while (Date.now() < end) {
      const alerts = getVisibleAlertTexts();
      for (const alert of alerts) {
        lastAlert = alert;
        if (/Posting on/i.test(alert) || /已预约|预约成功|已安排|定时发布成功/.test(alert)) {
          if (alert.toLowerCase().includes(expected.toLowerCase())) {
            reportProgress(report, `✅ 检测到 Threads 预约成功提示：${alert}`);
            return alert;
          }
          if (!previous.has(alert)) {
            throw new Error(`检测到 Threads 预约提示，但日期时间与 CSV 不一致。提示：${alert}；预期包含：${expected}。停止批次，禁止重试。`);
          }
        }
        if (/couldn.t schedule|unable to schedule|failed to schedule|something went wrong|预约失败|排期失败|无法预约/i.test(alert)) {
          throw new Error(`Threads 返回失败提示：${alert}`);
        }
      }
      await sleep(300);
    }
    throw new Error(`点击最终 Schedule 后 90 秒内没有找到匹配预约日期时间的成功提示。最后看到的提示：${lastAlert || '无'}。`);
  }

  async function waitScheduleButtonEnabled(report) {
    const end = Date.now() + 120000;
    let lastNote = 0;
    while (Date.now() < end) {
      const dialog = getComposerDialog();
      if (!dialog) throw new Error('Threads 发帖窗口在最终预约前意外关闭；没有点击提交。');
      const buttons = findByExactText(dialog, 'button,[role="button"]', ['Schedule', '预约', '定时发布']);
      if (buttons.length > 1) throw new Error(`Threads 发帖窗口内存在 ${buttons.length} 个最终 Schedule 按钮，拒绝猜测。`);
      if (buttons.length === 1 && !buttons[0].disabled && buttons[0].getAttribute('aria-disabled') !== 'true') return buttons[0];
      if (Date.now() - lastNote > 10000) {
        reportProgress(report, '最终 Schedule 按钮暂不可点击，继续等待 Threads 自身允许预约；不读取上传百分比或媒体完成状态。');
        lastNote = Date.now();
      }
      await sleep(500);
    }
    throw new Error('选定日期时间并等待后，Threads 最终 Schedule 按钮仍未启用；没有点击最终提交。');
  }

  async function runThreads(payload, videoFile, report, port) {
    let finalSubmitClicked = false;
    try {
      if (!(videoFile instanceof File) || !videoFile.size || !/\.mp4$/i.test(videoFile.name)) throw new Error('没有收到有效 MP4 File 对象。');
      if (!payload.caption || !payload.caption.trim()) throw new Error('Threads 正文为空。');
      if (Array.from(payload.caption).length > 500) throw new Error('Threads 正文超过 500 字符。');
      if (!payload.schedule || !Number.isInteger(payload.schedule.year)) throw new Error('Threads 排期数据无效。');
      if (location.hostname !== 'www.threads.com' && location.hostname !== 'threads.com') throw new Error(`当前不是 Threads 页面：${location.href}`);
      if (new Date().getTimezoneOffset() !== -480) throw new Error('当前浏览器时区不是 GMT+8，停止以免排期偏移。');

      reportProgress(report, `当前 Threads 页面：${location.href}`);
      reportProgress(report, `本条视频：${videoFile.name}；文件大小 ${(videoFile.size / 1024 / 1024).toFixed(1)} MB。`);
      let composer = getComposerDialog();
      if (composer) {
        const editor = getCaptionEditor(composer);
        const existingText = readEditor(editor);
        const existingRemove = findByExactText(composer, 'button,[role="button"]', ['Remove', '移除', '删除附件', '移除附件', '刪除附件']);
        if (existingText || existingRemove.length) {
          throw new Error(`Threads 已有非空发帖窗口（正文 ${Array.from(existingText).length} 字符；媒体移除控件 ${existingRemove.length} 个）。为防止覆盖或重复预约，请关闭该窗口并刷新 Threads 首页后重试。`);
        }
        reportProgress(report, '✅ 检测到一个已经打开且内容为空的 Threads 发帖窗口；直接复用，不再点击 New thread。');
      } else {
        const newThread = findNewThreadButton();
        clickElement(newThread, 'Threads New thread');
        composer = await waitUntil(() => {
          const dialog = getComposerDialog();
          return dialog && getCaptionEditor(dialog) ? dialog : false;
        }, 20000, 250, 'Threads 新建发帖窗口');
        reportProgress(report, '✅ 已打开 Threads 发帖窗口。');
      }

      await attachVideo(videoFile, report);
      await fillCaption(payload.caption, report, port);
      await setScheduleDateTime(payload.schedule, report);

      reportProgress(report, '日期和时间已经选择并回读，按设定等待 15 秒，再继续预约。');
      await sleep(15000);

      const scheduleButton = await waitScheduleButtonEnabled(report);
      // The final scheduling action is deliberately performed exactly once.
      const preexistingAlerts = getVisibleAlertTexts();
      clickElement(scheduleButton, 'Threads 最终预约 Schedule');
      finalSubmitClicked = true;
      report({ type: 'stage', stage: 'final-submit-clicked' });
      const evidence = await waitForSuccessToast(payload.schedule, preexistingAlerts, report);
      return { success: true, finalSubmitClicked: true, evidence };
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
    if (port.name !== 'threads-workflow') return;
    let busy = false;
    port.postMessage({
      type: 'ready',
      href: location.href,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      utcOffsetMinutes: new Date().getTimezoneOffset() * -1
    });
    port.onMessage.addListener(async message => {
      if (message?.type === 'probe-home') {
        if (busy) { port.postMessage({ type: 'composer-probe', result: { ready: false, reason: '页面正在运行任务。' } }); return; }
        port.postMessage({ type: 'composer-probe', result: inspectHome() });
        return;
      }
      if (message?.type !== 'run-threads') return;
      if (busy) {
        port.postMessage({ type: 'done', result: { success: false, clicked: false, uncertain: false, reason: '页面已有任务运行，拒绝并发操作。' } });
        return;
      }
      busy = true;
      try {
        const result = await runThreads(message.payload || {}, message.videoFile, event => {
          try { port.postMessage(event); } catch {}
        }, port);
        port.postMessage({ type: 'done', result });
      } catch (error) {
        port.postMessage({ type: 'done', result: { success: false, clicked: false, uncertain: false, reason: error.message || String(error) } });
      } finally { busy = false; }
    });
  });
})();
