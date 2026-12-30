(() => {
  'use strict';

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const textOf = el => normalize(el?.innerText || el?.textContent || '');
  const bodyText = () => normalize(document.body?.innerText || '');
  const isVisible = el => {
    if (!el?.isConnected) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0' && el.getClientRects().length > 0;
  };
  const reportProgress = (report, message) => report({ type: 'progress', message });
  const pause = () => sleep(350);
  const BRIDGE = 'LRX_INSTAGRAM_FILE_BRIDGE_V1';

  async function waitUntil(test, timeout = 10000, interval = 150, label = '页面状态') {
    const end = Date.now() + timeout;
    let lastError;
    while (Date.now() < end) {
      try { const value = await test(); if (value) return value; } catch (error) { lastError = error; }
      await sleep(interval);
    }
    if (lastError) throw lastError;
    throw new Error(`等待${label}超时（${Math.round(timeout / 1000)} 秒）`);
  }
  function clickElement(el, label) {
    if (!el || !isVisible(el)) throw new Error(`${label}不可见，未点击。`);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error(`${label}当前不可用，未点击。`);
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
  }

  function assertMetaPage() {
    if (location.hostname !== 'business.facebook.com') throw new Error(`当前不是 Meta Business Suite：${location.href}`);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz !== 'Asia/Shanghai') throw new Error(`浏览器时区为 ${tz}，预期 Asia/Shanghai。为避免日期偏移，本次停止。`);
    if (!/Reels|短视频/i.test(bodyText()) || !/创建|发布|分享/i.test(bodyText())) throw new Error('当前页面不像 Meta Reels 创建流程。');
  }

  function findUploadVideoButton() {
    const candidates = [...document.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(el => {
      const value = textOf(el) || el.getAttribute('aria-label') || el.getAttribute('title') || '';
      return /^(添加视频|add video)$/i.test(normalize(value));
    });
    const reduced = candidates.filter(el => !candidates.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) throw new Error(`无法唯一定位「添加视频」按钮：${reduced.length} 个。`);
    return reduced[0];
  }
  function visibleFileInputs(kind) {
    return [...document.querySelectorAll('input[type="file"]')].filter(el => el.isConnected && !el.disabled).filter(el => {
      const accept = String(el.accept || '').toLowerCase();
      return !accept || (kind === 'image' ? accept.includes('image') : accept.includes('video') || accept.includes('mp4'));
    });
  }
  function assignFile(input, file) {
    if (!(file instanceof File) || !input || input.type !== 'file' || input.disabled || input.multiple) throw new Error('Meta 文件输入框或媒体文件不符合要求。');
    const dt = new DataTransfer(); dt.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(input, dt.files); else input.files = dt.files;
    const actual = input.files?.[0];
    if (!actual || actual.name !== file.name || actual.size !== file.size || input.files.length !== 1) throw new Error('Meta 文件输入框回读与预期不一致。');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return actual;
  }
  function armFilePicker(file, kind, report, timeout = 20000) {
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
    const timer = setTimeout(() => fail(new Error(`等待 Meta ${kind === 'video' ? '视频' : '图片'}文件控件超时：${captured ? '已捕获但 change 回报未完成' : '没有触发文件控件'}。`)), timeout);
    function onMessage(event) {
      if (event.source !== window || event.origin !== location.origin) return;
      const msg = event.data;
      if (!msg || msg.channel !== BRIDGE || msg.source !== 'page' || msg.requestId !== requestId) return;
      if (msg.type === 'armed' && !readyDone) { readyDone = true; readyResolve(true); reportProgress(report, `文件桥接已就绪，等待 Meta ${kind}控件。`); }
      else if (msg.type === 'captured') { captured = true; reportProgress(report, `已捕获 Meta 文件控件：${file.name}，准备注入原始 File。`); }
      else if (msg.type === 'dispatched' && !resultDone) {
        resultDone = true; cleanup();
        reportProgress(report, `✅ 文件已注入并触发 change：${file.name}`);
        resultResolve({ file, accept: msg.accept || '' });
      } else if (msg.type === 'error') fail(new Error(msg.message || 'Meta 文件注入失败'));
    }
    window.addEventListener('message', onMessage);
    window.postMessage({ channel: BRIDGE, source: 'extension', type: 'arm', requestId, kind, file }, location.origin);
    return {
      ready, result,
      cancel(reason) {
        window.postMessage({ channel: BRIDGE, source: 'extension', type: 'cancel', requestId }, location.origin);
        fail(new Error(reason || '文件注入取消'));
      }
    };
  }
  async function injectThroughTrigger(file, kind, trigger, report, forcePicker = false) {
    const existing = forcePicker ? [] : visibleFileInputs(kind);
    if (existing.length === 1) {
      const actual = assignFile(existing[0], file);
      reportProgress(report, `已向现有 file input 注入 ${actual.name}`);
      return actual;
    }
    if (existing.length > 1) throw new Error(`Meta 页面有 ${existing.length} 个 ${kind} 文件输入框，无法唯一判断用途。`);
    const pending = armFilePicker(file, kind, report);
    try { await pending.ready; clickElement(trigger, kind === 'video' ? '添加视频' : '封面上传链接'); return (await pending.result).file; }
    catch (error) { pending.cancel(error.message); throw error; }
  }

  function findCaptionEditor() {
    const selectors = ['[role="textbox"][aria-label*="输入内容"]', '[role="textbox"][contenteditable="true"]', '[contenteditable="true"][role="textbox"]'];
    const found = [];
    for (const selector of selectors) for (const el of document.querySelectorAll(selector)) if (isVisible(el) && !found.includes(el)) found.push(el);
    if (found.length !== 1) throw new Error(`Reels 描述框定位不唯一：${found.length} 个可见编辑框。`);
    return found[0];
  }
  function readEditor(el) {
    return String(el?.innerText ?? el?.textContent ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function normalizedCaption(value) { return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); }
  function captionHash(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  async function fillCaption(caption, report) {
    const target = normalizedCaption(caption);
    if (!target) throw new Error('CSV 的 tiktok视频描述 为空。');
    const editor = findCaptionEditor();
    if (!editor.isContentEditable) throw new Error('Meta 描述编辑框不可编辑。');
    const before = readEditor(editor);
    if (before) throw new Error(`当前描述框不是空白（已有 ${before.length} 字符），拒绝覆盖。`);
    editor.focus();
    if (document.activeElement !== editor) throw new Error('Meta 描述编辑框未能获得焦点。');
    const selection = window.getSelection();
    if (!selection) throw new Error('无法取得 Meta 文本选区。');
    const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
    selection.removeAllRanges(); selection.addRange(range);
    const transfer = new DataTransfer(); transfer.setData('text/plain', target);
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer });
    editor.dispatchEvent(paste);
    if (!paste.defaultPrevented) throw new Error('Meta 未接管 Paste 事件；停止，不回退到 insertText。');
    let stable = 0, previous = '';
    const visibleEditors = () => [...document.querySelectorAll('[role="textbox"][aria-label*="输入内容"],[role="textbox"][contenteditable="true"],[contenteditable="true"][role="textbox"]')].filter(isVisible);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const editors = visibleEditors();
      if (editors.length !== 1) throw new Error(`Paste 后可见编辑框数量异常：${editors.length}。`);
      const current = readEditor(editors[0]);
      const signature = `${current}\n${editors[0].innerHTML}`;
      if (current === target && signature === previous) stable++; else stable = 0;
      previous = signature;
      if (stable >= 4) break;
      await sleep(150);
    }
    if (stable < 4) throw new Error('Meta 描述 Paste 后没有达到连续稳定回读四次；停止，不进入下一页。');
    const finalEditor = findCaptionEditor();
    const actual = readEditor(finalEditor);
    const hashesMatch = captionHash(actual) === captionHash(target);
    if (actual !== target || !hashesMatch) throw new Error(`Meta 描述校验失败：实际 ${actual.length}/${target.length} 字符，hash=${captionHash(actual)}/${captionHash(target)}。`);
    finalEditor.blur(); await sleep(350);
    const afterBlur = readEditor(findCaptionEditor());
    if (afterBlur !== target) throw new Error(`Meta 描述失焦后变化：实际 ${afterBlur.length}/${target.length} 字符。停止，不进入下一页。`);
    reportProgress(report, `✅ 完整描述已粘贴并失焦回读确认：${afterBlur.length} 字符，hash=${captionHash(afterBlur)}，hashtags=${(afterBlur.match(/#[\p{L}\p{N}_]+/gu) || []).length}。`);
  }

  function thumbnailGroups() {
    return [...document.querySelectorAll('[role="group"]')].filter(isVisible).filter(group => {
      const t = textOf(group);
      return t.includes('选择推荐图片') && t.includes('选择效果框') && t.includes('上传图片');
    }).filter(group => ![...document.querySelectorAll('[role="group"]')].some(other => other !== group && group.contains(other) && isVisible(other)));
  }
  function thumbnailModeButton(required = true) {
    const groups = thumbnailGroups();
    if (groups.length !== 1) { if (!required && !groups.length) return null; throw new Error(`缩略图上传区域数量异常：${groups.length}。`); }
    const buttons = [...groups[0].querySelectorAll('button,[role="button"]')].filter(isVisible).filter(el => textOf(el) === '上传图片');
    const reduced = buttons.filter(el => !buttons.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) { if (!required && !reduced.length) return null; throw new Error(`封面上传模式按钮数量异常：${reduced.length}。`); }
    return reduced[0];
  }
  function previewCandidates() {
    const group = thumbnailGroups()[0];
    if (!group) return [];
    let root = group.parentElement || group;
    for (let n = 0; n < 2 && root.parentElement && textOf(root.parentElement).length < 2600; n++) root = root.parentElement;
    const items = [];
    for (const el of root.querySelectorAll('img,canvas,[style]')) {
      if (!isVisible(el)) continue;
      const img = el instanceof HTMLImageElement, canvas = el instanceof HTMLCanvasElement;
      const rect = el.getBoundingClientRect();
      const bg = !img && !canvas ? getComputedStyle(el).backgroundImage : '';
      if (!img && !canvas && (!bg || bg === 'none' || !/url\(/i.test(bg))) continue;
      const width = img ? el.naturalWidth : canvas ? el.width : Math.round(rect.width);
      const height = img ? el.naturalHeight : canvas ? el.height : Math.round(rect.height);
      const src = img ? (el.currentSrc || el.src || '') : bg;
      if (width < 100 || height < 160 || width / height < 0.48 || width / height > 0.66) continue;
      const ready = img ? el.complete && width > 0 && height > 0 : width > 0 && height > 0;
      if (!ready) continue;
      const key = `${src}|${width}x${height}`;
      items.push({ key, width, height, src });
    }
    return [...new Map(items.map(x => [x.key, x])).values()];
  }
  async function uploadCover(coverFile, report) {
    const mode = thumbnailModeButton(true);
    const state = mode.getAttribute('aria-pressed');
    if (state === 'false') clickElement(mode, '封面「上传图片」模式');
    else if (state !== 'true') throw new Error(`封面上传模式 aria-pressed 状态无法核验：${state}`);
    await waitUntil(() => thumbnailModeButton(false)?.getAttribute('aria-pressed') === 'true', 10000, 150, '封面上传模式选中状态');
    const uploadLink = await waitUntil(() => {
      const links = [...document.querySelectorAll('a[role="link"]')].filter(isVisible).filter(el => textOf(el) === '上传图片');
      if (links.length > 1) throw new Error(`实际封面上传链接出现多个候选：${links.length}。`);
      return links.length === 1 ? links[0] : null;
    }, 90000, 400, 'Meta 实际封面上传链接');
    const baseline = new Set(previewCandidates().map(x => x.key));
    const actual = await injectThroughTrigger(coverFile, 'image', uploadLink, report, true);
    if (actual.name !== coverFile.name || actual.size !== coverFile.size) throw new Error('封面注入文件与预期不一致。');
    await waitUntil(() => {
      const fresh = previewCandidates().filter(x => !baseline.has(x.key));
      return fresh.length === 1 ? fresh[0] : null;
    }, 90000, 500, '唯一新增的竖版封面预览');
    reportProgress(report, `✅ 指定 JPG 已注入；Meta 出现唯一新增竖版封面预览：${coverFile.name}。`);
  }

  async function uploadVideo(videoFile, report) {
    const text = bodyText();
    const same = text.includes(videoFile.name);
    if (!same) {
      const other = text.match(/[A-Za-z0-9 _&()'’-]+\.mp4/i);
      if (other && !text.includes('上传视频或照片来创建 Reels')) throw new Error(`页面已有其他视频 ${other[0]}，预期 ${videoFile.name}；拒绝覆盖。`);
      const inputs = visibleFileInputs('video');
      if (inputs.length > 1) throw new Error(`发现 ${inputs.length} 个视频输入框，无法唯一确定。`);
      if (inputs.length === 1) assignFile(inputs[0], videoFile);
      else await injectThroughTrigger(videoFile, 'video', findUploadVideoButton(), report);
    }
    reportProgress(report, `等待视频传输完成：${videoFile.name}`);
    const end = Date.now() + 8 * 60 * 1000;
    let stable = 0;
    while (Date.now() < end) {
      const textNow = bodyText();
      if (/上传失败|无法上传/.test(textNow)) throw new Error(`Meta 视频上传异常：${textNow.slice(-400)}`);
      const progress = [...document.querySelectorAll('[role="progressbar"],[aria-valuenow]')].filter(isVisible).map(el => Number(el.getAttribute('aria-valuenow'))).filter(Number.isFinite);
      const complete = textNow.includes(videoFile.name) && (/100\s*%/.test(textNow) || progress.some(x => x >= 100));
      stable = complete ? stable + 1 : 0;
      if (stable >= 2) { reportProgress(report, `✅ 视频文件达到 100%，连续回读两次：${videoFile.name}`); return; }
      await sleep(700);
    }
    throw new Error('等待视频上传 100% 超时；未重传、未进入下一页。');
  }

  async function waitCopyrightCheck(videoFile, report) {
    const end = Date.now() + 8 * 60 * 1000;
    let lastLog = 0;
    while (Date.now() < end) {
      const text = bodyText();
      if (/检测到版权问题|存在版权问题|版权检查失败|无法发布/.test(text)) throw new Error(`Meta 版权检查出现问题：${text.slice(-500)}`);
      const safe = /安全发布/.test(text) && /(未发现版权问题|未发现问题|没有发现问题|no issues)/i.test(text);
      if (safe) { reportProgress(report, `✅ Meta 版权检查通过：${videoFile.name}`); return; }
      if (Date.now() - lastLog > 10000) { reportProgress(report, '视频传输已完成，仍在等待 Meta 版权检查结果……'); lastLog = Date.now(); }
      await sleep(600);
    }
    throw new Error('等待 Meta 版权检查通过超时；未点击下一页。');
  }

  function readSwitch(el) {
    if (el instanceof HTMLInputElement) return el.checked || el.getAttribute('aria-checked') === 'true';
    return el.getAttribute('aria-checked') === 'true';
  }
  async function ensureSwitch(label, expected, required = false, report = () => {}) {
    const find = () => [...document.querySelectorAll('input[role="switch"],[role="switch"]')].filter(isVisible).filter(el => normalize(el.getAttribute('aria-label')) === normalize(label));
    let matches = find();
    if (!matches.length && !required) { reportProgress(report, `可选开关「${label}」不存在，保持默认。`); return; }
    if (matches.length !== 1) throw new Error(`开关「${label}」定位数量异常：${matches.length}。`);
    if (readSwitch(matches[0]) !== expected) clickElement(matches[0], `开关「${label}」`);
    await waitUntil(() => { const current = find(); return current.length === 1 && readSwitch(current[0]) === expected; }, 5000, 150, `开关 ${label} 回读`);
    reportProgress(report, `✅ 已确认开关 ${label}=${expected ? '开启' : '关闭'}`);
  }

  function findAccountCombo() {
    const labels = [...document.querySelectorAll('label')].filter(isVisible).filter(el => textOf(el) === '发布位置');
    if (labels.length !== 1) throw new Error(`「发布位置」标签数量异常：${labels.length}。`);
    const labelId = labels[0].id;
    const combos = [...document.querySelectorAll('[role="combobox"][aria-haspopup="listbox"]')].filter(isVisible).filter(el =>
      (el.getAttribute('aria-labelledby') || '').split(/\s+/).includes(labelId)
    );
    if (combos.length !== 1) throw new Error(`发布位置下拉框数量异常：${combos.length}。`);
    return combos[0];
  }
  function getAccountOption(name) {
    const listbox = [...document.querySelectorAll('[role="listbox"]')].filter(isVisible);
    if (listbox.length !== 1) throw new Error(`发布位置列表数量异常：${listbox.length}。`);
    const found = [...listbox[0].querySelectorAll('[role="option"]')].filter(isVisible).filter(el => textOf(el) === name);
    if (found.length !== 1) throw new Error(`账号选项「${name}」数量异常：${found.length}。当前选项：${[...listbox[0].querySelectorAll('[role="option"]')].map(textOf).join(' / ')}`);
    return found[0];
  }
  function optionSelected(option) {
    const selected = option.getAttribute('aria-selected');
    if (selected === 'true') return true;
    if (selected === 'false') return false;
    const checked = option.getAttribute('aria-checked');
    if (checked === 'true') return true;
    if (checked === 'false') return false;
    throw new Error(`账号选项「${textOf(option)}」缺少可核验的选中状态。`);
  }
  async function ensureInstagramOnly(report, payload) {
    const combo = findAccountCombo();
    if (combo.getAttribute('aria-expanded') !== 'true') clickElement(combo, '发布位置下拉框');
    await waitUntil(() => { try { getAccountOption(payload.facebookAccount || 'ZBookHub'); getAccountOption(payload.instagramAccount || 'logicroomxpress'); return findAccountCombo().getAttribute('aria-expanded') === 'true'; } catch { return false; } }, 6000, 150, '发布位置账号列表');
    const fbName = payload.facebookAccount || 'ZBookHub';
    const igName = payload.instagramAccount || 'logicroomxpress';
    let fb = getAccountOption(fbName), ig = getAccountOption(igName);
    let fbOn = optionSelected(fb), igOn = optionSelected(ig);
    reportProgress(report, `发布目标初始状态：Facebook ${fbName}=${fbOn ? '已选' : '未选'}；Instagram ${igName}=${igOn ? '已选' : '未选'}。`);
    if (fbOn) {
      clickElement(fb, `取消 Facebook 账号 ${fbName}`);
      await waitUntil(() => !optionSelected(getAccountOption(fbName)), 5000, 150, 'Facebook 取消勾选回读');
    }
    if (!optionSelected(getAccountOption(igName))) {
      clickElement(getAccountOption(igName), `选择 Instagram 账号 ${igName}`);
      await waitUntil(() => optionSelected(getAccountOption(igName)), 5000, 150, 'Instagram 勾选回读');
    }
    fbOn = optionSelected(getAccountOption(fbName));
    igOn = optionSelected(getAccountOption(igName));
    if (fbOn || !igOn) throw new Error(`发布目标最终核验失败：Facebook=${fbOn}，Instagram=${igOn}。未上传视频。`);
    const currentCombo = findAccountCombo();
    if (currentCombo.getAttribute('aria-expanded') === 'true') clickElement(currentCombo, '关闭发布位置下拉框');
    await waitUntil(() => findAccountCombo().getAttribute('aria-expanded') !== 'true', 3000, 100, '关闭账号列表');
    reportProgress(report, `✅ 发布目标已确认：仅 Instagram（${igName}）；Facebook（${fbName}）未选中。`);
  }

  function findNextButton() {
    const matches = [...document.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(el => ['下一页', '下一步'].includes(textOf(el)));
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) throw new Error(`主流程「下一页」按钮数量异常：${reduced.length}。`);
    return reduced[0];
  }
  function findVisibleHeading(name) {
    return [...document.querySelectorAll('[role="heading"],h1,h2,h3,h4')].filter(isVisible).filter(el => textOf(el) === name);
  }
  function getScheduleFields() {
    const instagramHeadings = findVisibleHeading('Instagram');
    if (instagramHeadings.length !== 1) throw new Error(`排期页 Instagram 标题数量异常：${instagramHeadings.length}。`);
    const dateFields = [...document.querySelectorAll('input:not([type="hidden"])')].filter(isVisible).filter(el => {
      const placeholder = normalize(el.getAttribute('placeholder'));
      return String(el.type || '').toLowerCase() === 'date' || /年\s*[-/]\s*月|年-月-日|yyyy|mm\s*[-/]\s*dd/i.test(placeholder);
    });
    // Meta time spinbuttons may have zero client rects. Their visible parent
    // application widget is the reliable visibility boundary; pair the date
    // field and time widget through their shared aria-labelledby token.
    const apps = [...document.querySelectorAll('[role="application"][aria-labelledby]')].filter(isVisible).map(app => {
      const spins = [...app.querySelectorAll('input[role="spinbutton"]')].filter(el => el.isConnected && el.getAttribute('aria-disabled') !== 'true');
      const hours = spins.filter(el => normalize(el.getAttribute('aria-label')) === '小时');
      const minutes = spins.filter(el => normalize(el.getAttribute('aria-label')) === '分钟');
      return hours.length === 1 && minutes.length === 1 ? { app, hour: hours[0], minute: minutes[0] } : null;
    }).filter(Boolean);
    const uniqueApps = [...new Map(apps.map(x => [`${x.hour.id}|${x.minute.id}`, x])).values()];
    if (dateFields.length !== 1 || uniqueApps.length !== 1) {
      throw new Error(`Instagram 排期控件数量不正确：日期=${dateFields.length}，可见时间容器=${uniqueApps.length}。`);
    }
    const dateTokens = (dateFields[0].getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const appTokens = (uniqueApps[0].app.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    if (!dateTokens.some(token => appTokens.includes(token))) {
      throw new Error(`Instagram 日期与小时/分钟控件无法通过 aria-labelledby 唯一关联。日期标签=${dateTokens.join(',')}；时间标签=${appTokens.join(',')}`);
    }
    return { date: dateFields[0], hour: uniqueApps[0].hour, minute: uniqueApps[0].minute };
  }
  function parseCalendarDate(label) {
    const m = String(label || '').trim().match(/^[A-Za-z]+,\s*(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/i);
    if (!m) return null;
    const months = { january:1,february:2,march:3,april:4,may:5,june:6,july:7,august:8,september:9,october:10,november:11,december:12 };
    const month = months[m[2].toLowerCase()];
    return month ? { day:Number(m[1]), month, year:Number(m[3]) } : null;
  }
  function getCalendar() {
    const grids = [...document.querySelectorAll('[role="grid"]')].filter(isVisible).map(grid => {
      const days = [...grid.querySelectorAll('[role="button"][aria-label]')].map(button => ({ button, date: parseCalendarDate(button.getAttribute('aria-label')) })).filter(x => x.date);
      if (days.length < 20 || days.length > 42) return null;
      const counts = new Map();
      days.forEach(x => { const key = `${x.date.year}-${x.date.month}`; counts.set(key, (counts.get(key)||0)+1); });
      const ranked = [...counts.entries()].sort((a,b)=>b[1]-a[1]);
      if (!ranked.length || (ranked[1] && ranked[0][1] === ranked[1][1])) return null;
      const [year, month] = ranked[0][0].split('-').map(Number);
      return { grid, days, year, month };
    }).filter(Boolean);
    if (grids.length !== 1) throw new Error(`Meta 日期日历数量异常：${grids.length}。`);
    return grids[0];
  }
  function calendarNav(direction) {
    const labels = direction === 'next' ? ['下个月', 'Next month'] : ['上个月', 'Previous month'];
    const matches = [...document.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(el => labels.includes(textOf(el)) || labels.includes(normalize(el.getAttribute('aria-label'))));
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) throw new Error(`日期日历${direction === 'next' ? '下个月' : '上个月'}按钮数量异常：${reduced.length}。`);
    return reduced[0];
  }
  function validateDateValue(value, schedule) {
    const v = String(value || '').trim();
    const m = v.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
    if (m) return Number(m[1]) === schedule.year && Number(m[2]) === schedule.month && Number(m[3]) === schedule.day;
    const us = v.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (us) return Number(us[1]) === schedule.month && Number(us[2]) === schedule.day && Number(us[3]) === schedule.year;
    return false;
  }
  async function setInstagramDate(input, schedule, report) {
    input.scrollIntoView({ block: 'center', inline: 'nearest' });
    clickElement(input, 'Instagram 日期输入框/日历');
    let cal = await waitUntil(() => getCalendar(), 8000, 150, 'Meta 日期日历');
    const targetIndex = schedule.year * 12 + schedule.month - 1;
    let currentIndex = cal.year * 12 + cal.month - 1;
    let steps = 0;
    while (currentIndex !== targetIndex) {
      if (++steps > 24) throw new Error('目标日期需要切换超过 24 个月，停止。');
      clickElement(calendarNav(targetIndex > currentIndex ? 'next' : 'previous'), '切换日期月份');
      cal = await waitUntil(() => {
        const next = getCalendar();
        const index = next.year * 12 + next.month - 1;
        return index !== currentIndex ? next : null;
      }, 5000, 150, '日期月份切换');
      currentIndex = cal.year * 12 + cal.month - 1;
    }
    const days = cal.days.filter(x => x.date.year === schedule.year && x.date.month === schedule.month && x.date.day === schedule.day);
    if (days.length !== 1) throw new Error(`日历中目标日期 ${schedule.date} 匹配到 ${days.length} 个。`);
    clickElement(days[0].button, `选择 Instagram 日期 ${schedule.date}`);
    await waitUntil(() => input.isConnected && validateDateValue(input.value, schedule), 6000, 150, 'Instagram 日期回读');
    reportProgress(report, `✅ Instagram 日期已通过 Meta 日历选择并回读：${schedule.date}`);
  }
  async function setSpinbutton(input, target, label, report) {
    if (!(input instanceof HTMLInputElement) || input.getAttribute('role') !== 'spinbutton') throw new Error(`${label}不是 Meta spinbutton。`);
    const min = Number(input.getAttribute('aria-valuemin')), max = Number(input.getAttribute('aria-valuemax'));
    if (!Number.isInteger(min) || !Number.isInteger(max) || target < min || target > max) throw new Error(`${label}目标值 ${target} 超出范围 ${min}–${max}。`);
    input.focus({ preventScroll: true });
    if (document.activeElement !== input) throw new Error(`${label}未能获得焦点。`);
    const read = () => {
      if (!input.isConnected) throw new Error(`${label}控件被 Meta 页面替换。`);
      const v = Number(input.getAttribute('aria-valuenow'));
      if (!Number.isInteger(v)) throw new Error(`${label} aria-valuenow 无法读取。`);
      return v;
    };
    let current = read();
    if (Math.abs(target - current) > max - min) throw new Error(`${label}需要调整的步数超出控件范围。`);
    const dir = target > current ? 1 : -1;
    while (current !== target) {
      const next = current + dir;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: dir > 0 ? 'ArrowUp' : 'ArrowDown', code: dir > 0 ? 'ArrowUp' : 'ArrowDown', keyCode: dir > 0 ? 38 : 40, which: dir > 0 ? 38 : 40, bubbles: true, cancelable: true, composed: true }));
      await waitUntil(() => read() === next, 2500, 75, `${label}方向键更新 ${current}→${next}`);
      current = next;
    }
    input.blur();
    await waitUntil(() => read() === target, 3000, 100, `${label}失焦回读`);
    reportProgress(report, `✅ ${label}已通过方向键设置并回读：${String(target).padStart(2,'0')}`);
  }

  function scheduleModeGroup() {
    const groups = [...document.querySelectorAll('[role="group"]')].filter(isVisible).filter(g => {
      const t = textOf(g); return t.includes('立即分享') && t.includes('发定时帖') && t.includes('存为草稿');
    });
    return groups.length === 1 ? groups[0] : null;
  }
  function findFinalScheduleButton() {
    const group = scheduleModeGroup();
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(isVisible).filter(el => !group?.contains(el)).filter(el => ['发定时帖','发定时贴'].includes(textOf(el)));
    const reduced = buttons.filter(el => !buttons.some(other => other !== el && el.contains(other)));
    if (reduced.length !== 1) throw new Error(`最终页脚「发定时帖」按钮数量异常：${reduced.length}；没有点击。`);
    return reduced[0];
  }
  function successEvidence(before) {
    const after = bodyText();
    const phrases = ['Reels 已预设发布时间','已预设发布时间','已安排','已排期','已定时','已预约','计划发布','成功安排','scheduled'];
    return phrases.find(p => after.toLowerCase().includes(p.toLowerCase()) && !before.toLowerCase().includes(p.toLowerCase())) || null;
  }
  async function submitOnce(report, markClicked) {
    const button = findFinalScheduleButton();
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') throw new Error('最终排期按钮不可用，未点击。');
    const before = bodyText();
    button.scrollIntoView({ block: 'center', inline: 'nearest' });
    clickElement(button, '最终 Instagram 发定时帖按钮');
    markClicked();
    report({ type: 'stage', stage: 'final-submit-clicked' });
    reportProgress(report, '⚠️ 已点击一次最终排期按钮；接下来只等待成功提示，绝不二次点击。');
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      const evidence = successEvidence(before);
      if (evidence) {
        await sleep(1000);
        const stable = successEvidence(before);
        if (stable) { reportProgress(report, `✅ Meta 出现新的预约成功证据：${stable}`); return { success: true, finalSubmitClicked: true, evidence: stable }; }
      }
      if (/发生错误|无法安排|预约失败|发布失败|出错了/.test(bodyText())) break;
      await sleep(500);
    }
    return { success: false, finalSubmitClicked: true, clicked: true, uncertain: true, reason: '最终排期按钮已经点击，但没有捕获明确的 Instagram 预约成功提示。请到计划内容核验；不要重新提交。' };
  }

  async function configureFirstPage(payload, videoFile, coverFile, report) {
    await ensureInstagramOnly(report, payload);
    reportProgress(report, '✅ 发布目标已确认仅 Instagram；开始上传 MP4。初始页面不检查「自定义 Facebook 和 Instagram 帖子」开关。');
    await uploadVideo(videoFile, report);

    // Start copyright polling immediately after video transfer, but do not block
    // the independent caption and cover preparation while Meta is checking it.
    // Convert rejection to a value so a fast copyright failure is always handled
    // below without creating an unhandled promise rejection.
    const copyrightResult = waitCopyrightCheck(videoFile, report).then(
      () => ({ passed: true }),
      error => ({ passed: false, error })
    );

    const title = document.querySelector('input[placeholder="为你的 Reels 添加标题"]');
    if (title && !title.disabled && title.getAttribute('aria-disabled') !== 'true') throw new Error('Reels 标题字段当前可编辑，与已验证的默认禁用状态不同；停止，不填写标题。');
    reportProgress(report, '视频上传完成；Meta 正在进行版权检查，同时开始填写描述和上传指定 JPG 封面。标题不填写；Threads 独立发布。');
    await fillCaption(payload.caption, report);
    await uploadCover(coverFile, report);
    const finalCaption = readEditor(findCaptionEditor());
    if (finalCaption !== normalizedCaption(payload.caption)) throw new Error('离开创建页前描述完整性校验失败；没有点击下一页。');
    reportProgress(report, `✅ 离开创建页前再次核验描述完整：${finalCaption.length} 字符，hash=${captionHash(finalCaption)}。`);

    const copyright = await copyrightResult;
    if (!copyright.passed) throw copyright.error;
    reportProgress(report, '✅ 版权检查已明确通过；描述和封面也已准备完成，等待 Meta 启用下一页。');
  }

  async function waitForNextButtonEnabled(report) {
    const end = Date.now() + 180000;
    let lastLog = 0;
    while (Date.now() < end) {
      const button = findNextButton();
      const unavailable = !!button.disabled || button.getAttribute('aria-disabled') === 'true' || button.getAttribute('aria-busy') === 'true';
      if (!unavailable) return button;
      if (Date.now() - lastLog >= 10000) {
        reportProgress(report, `描述、封面和版权检查均已完成；Meta「下一页」仍未启用（disabled=${!!button.disabled}，aria-disabled=${button.getAttribute('aria-disabled') || '未设置'}），继续等待，不点击。`);
        lastLog = Date.now();
      }
      await sleep(500);
    }
    const button = findNextButton();
    throw new Error(`等待创建 Reels 主流程「下一页」启用超时；按钮仍不可用（disabled=${!!button.disabled}，aria-disabled=${button.getAttribute('aria-disabled') || '未设置'}，文本=${textOf(button)}）。未点击。`);
  }

  function scheduleModeSelectorGroup() {
    const groups = [...document.querySelectorAll('[role="group"]')].filter(isVisible).filter(group => {
      const t = textOf(group);
      return t.includes('立即分享') && t.includes('发定时帖') && t.includes('存为草稿');
    });
    const reduced = groups.filter(group => !groups.some(other => other !== group && group.contains(other)));
    return reduced.length === 1 ? reduced[0] : null;
  }
  function scheduleModeOption(group) {
    const matches = [...group.querySelectorAll('button,[role="button"],[role="radio"]')].filter(isVisible).filter(el =>
      textOf(el) === '发定时帖' || normalize(el.getAttribute('aria-label')) === '发定时帖'
    );
    const reduced = matches.filter(el => !matches.some(other => other !== el && el.contains(other)));
    return reduced.length === 1 ? reduced[0] : null;
  }
  function selectedControl(el) {
    return el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true' ||
      el.getAttribute('aria-selected') === 'true' || (el instanceof HTMLInputElement && el.checked);
  }
  function instagramScheduleVisible() {
    try { getScheduleFields(); return true; } catch { return false; }
  }
  async function ensureScheduledMode(report) {
    const alreadyVisible = instagramScheduleVisible();
    const group = scheduleModeSelectorGroup();
    if (!group) {
      if (alreadyVisible) { reportProgress(report, 'Instagram 排期字段已直接显示；没有模式组需要切换。'); return; }
      throw new Error('未找到「立即分享 / 发定时帖 / 存为草稿」模式组，也未看到 Instagram 排期控件；没有点击任何发布按钮。');
    }
    const option = scheduleModeOption(group);
    if (!option) {
      if (alreadyVisible) { reportProgress(report, 'Instagram 日期时间字段已显示；模式选项结构无法独立识别，不做额外点击。'); return; }
      throw new Error('找到了排期模式组，但无法唯一定位组内「发定时帖」选项；没有点击。');
    }
    const stateKnown = ['aria-pressed','aria-checked','aria-selected'].some(name => option.hasAttribute(name)) || option instanceof HTMLInputElement;
    if (selectedControl(option)) {
      reportProgress(report, '✅ 排期模式已选中「发定时帖」。');
    } else {
      if (!stateKnown) {
        if (alreadyVisible) { reportProgress(report, 'Instagram 排期字段已显示，模式选项无状态属性；以可见排期表单为准，不切换。'); return; }
        throw new Error('「发定时帖」选项没有可核验的选中状态；为避免误选立即分享，没有点击。');
      }
      clickElement(option, '排期模式组内「发定时帖」');
      reportProgress(report, '已点击模式组内「发定时帖」一次（只切换排期模式，不提交发布）；等待 Instagram 日期时间控件。');
    }
    await waitUntil(() => {
      const currentGroup = scheduleModeSelectorGroup();
      const currentOption = currentGroup ? scheduleModeOption(currentGroup) : null;
      return currentOption && selectedControl(currentOption) && instagramScheduleVisible();
    }, 90000, 350, 'Instagram 排期模式及控件');
  }
  async function waitForInstagramSchedulePage(report) {
    await waitUntil(() => {
      const headings = findVisibleHeading('Instagram');
      if (headings.length !== 1) return false;
      return instagramScheduleVisible();
    }, 90000, 400, '仅 Instagram 排期页面');
    reportProgress(report, '✅ 已进入仅 Instagram 排期页面；跳过 Facebook 专属视频编辑阶段。');
  }

  async function runInstagram(payload, videoFile, coverFile, report) {
    let finalSubmitClicked = false;
    try {
      assertMetaPage();
      if (!(videoFile instanceof File) || !(coverFile instanceof File)) throw new Error('没有收到有效 MP4 与 JPG File 对象。');
      if (!/\.mp4$/i.test(videoFile.name) || !/\.jpe?g$/i.test(coverFile.name)) throw new Error('视频/封面扩展名不符合预期。');
      if (!payload.caption || !payload.caption.trim()) throw new Error('CSV 描述为空。');
      if (!payload.schedule || !Number.isInteger(payload.schedule.year)) throw new Error('Instagram 排期数据无效。');
      reportProgress(report, `当前 Meta 页面：${location.href}`);
      await configureFirstPage(payload, videoFile, coverFile, report);
      const next = await waitForNextButtonEnabled(report);
      clickElement(next, '创建 Reels 主流程下一页');
      reportProgress(report, '已点击创建阶段的「下一页」一次；当前 Instagram-only 流程应跳过 Facebook 编辑页。');
      await ensureScheduledMode(report);
      await waitForInstagramSchedulePage(report);
      await ensureSwitch('加入播单', false, false, report);
      await ensureSwitch('分享到 Threads', false, true, report);
      await ensureSwitch('添加投票', false, false, report);
      await ensureSwitch('追踪', false, false, report);
      const fields = getScheduleFields();
      await setInstagramDate(fields.date, payload.schedule, report);
      await setSpinbutton(fields.hour, payload.schedule.hour, 'Instagram 小时', report);
      await setSpinbutton(fields.minute, payload.schedule.minute, 'Instagram 分钟', report);
      if (!validateDateValue(fields.date.value, payload.schedule)) throw new Error(`Instagram 日期最终回读不一致：${fields.date.value}`);
      if (Number(fields.hour.getAttribute('aria-valuenow')) !== payload.schedule.hour || Number(fields.minute.getAttribute('aria-valuenow')) !== payload.schedule.minute) throw new Error('Instagram 时间最终回读与 CSV 不一致。');
      reportProgress(report, `✅ Instagram 排期核验通过：${payload.schedule.date} ${String(payload.schedule.hour).padStart(2,'0')}:${String(payload.schedule.minute).padStart(2,'0')}（Asia/Shanghai）。`);
      // On this page Meta may no longer expose the Draft editor. The full caption
      // was compared exactly immediately before the single transition above.
      const result = await submitOnce(report, () => { finalSubmitClicked = true; });
      finalSubmitClicked = finalSubmitClicked || !!result.finalSubmitClicked;
      return result;
    } catch (error) {
      return { success: false, finalSubmitClicked, clicked: finalSubmitClicked, uncertain: finalSubmitClicked, reason: error?.message || String(error) };
    }
  }

  function inspectBlankComposer() {
    let addVideo = false, editorCount = 0, empty = false;
    try { findUploadVideoButton(); addVideo = true; } catch {}
    const editors = [...document.querySelectorAll('[role="textbox"][aria-label*="输入内容"],[role="textbox"][contenteditable="true"],[contenteditable="true"][role="textbox"]')].filter(isVisible);
    editorCount = editors.length;
    empty = editorCount === 1 && readEditor(editors[0]) === '';
    return { ready: addVideo && empty, url: location.href, diagnostics: `添加视频按钮=${addVideo}；可见描述框=${editorCount}；描述为空=${empty}` };
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'instagram-workflow') return;
    let busy = false;
    const stage = /创建 Reels/i.test(bodyText()) ? 'Reels composer' : /Reels/i.test(bodyText()) ? 'Reels page' : 'unknown';
    port.postMessage({ type: 'ready', href: location.href, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, stage });
    port.onMessage.addListener(async msg => {
      if (msg?.type === 'probe-composer') {
        if (busy) { port.postMessage({ type: 'composer-probe', result: { ready: false, reason: '页面正在运行任务' } }); return; }
        try {
          const result = await waitUntil(() => { const p = inspectBlankComposer(); return p.ready ? p : false; }, 45000, 350, '新的空白 Reels 创建页');
          port.postMessage({ type: 'composer-probe', result });
        } catch (error) { port.postMessage({ type: 'composer-probe', result: { ...inspectBlankComposer(), ready: false, reason: error.message } }); }
        return;
      }
      if (msg?.type !== 'run-instagram') return;
      if (busy) { port.postMessage({ type: 'done', result: { success: false, reason: '页面已有任务运行，拒绝并发操作。' } }); return; }
      busy = true;
      try {
        const result = await runInstagram(msg.payload || {}, msg.videoFile, msg.coverFile, event => {
          try { port.postMessage(event); } catch {}
        });
        port.postMessage({ type: 'done', result });
      } catch (error) {
        port.postMessage({ type: 'done', result: { success: false, clicked: false, uncertain: false, reason: error.message || String(error) } });
      } finally { busy = false; }
    });
  });
})();
