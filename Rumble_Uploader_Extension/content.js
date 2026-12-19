(() => {
  'use strict';

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const uiPause = () => sleep(350 + Math.floor(Math.random() * 500));
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const textOf = el => normalize(el?.innerText || el?.textContent || '');
  const isVisible = el => {
    if (!el) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
  };
  const one = (items, label) => {
    if (items.length !== 1) throw new Error(`${label}定位不唯一：找到 ${items.length} 个候选`);
    return items[0];
  };
  function clickElement(el, label) {
    if (!el || !isVisible(el)) throw new Error(`${label}不可见，未点击`);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error(`${label}当前不可用，未点击`);
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    el.click();
  }
  async function waitUntil(test, timeoutMs = 10000, intervalMs = 200) {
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
    return null;
  }
  function assertUploadPage() {
    if (!/^https:\/\/(www\.)?rumble\.com\/upload\.php(?:[?#]|$)/i.test(location.href)) {
      throw new Error(`当前不是 Rumble 经典上传页面：${location.href}`);
    }
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timezone !== 'Asia/Shanghai') {
      throw new Error(`浏览器时区为 ${timezone}，预期 Asia/Shanghai。为避免预约偏移，本次没有继续。`);
    }
  }
  function fireInputEvents(el, value) {
    if (!el) throw new Error('表单元素不存在');
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, String(value)); else el.value = String(value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function setFileInput(input, file) {
    if (!(file instanceof File)) throw new Error('收到的媒体不是有效 File 对象');
    if (!input || input.disabled) throw new Error('文件输入框不存在或已禁用');
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
    if (setter) setter.call(input, transfer.files); else input.files = transfer.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function getVisibleInput(selector, label) {
    return one([...document.querySelectorAll(selector)].filter(isVisible), label);
  }
  function fileMatches(input, expected) {
    const actual = input?.files?.length === 1 ? input.files[0] : null;
    return !!actual && actual.name === expected.name && actual.size === expected.size &&
      (!expected.type || !actual.type || actual.type === expected.type);
  }
  async function ensureFileInput(selector, label, expected, log) {
    let input = getField(selector, label);
    if (!input.isConnected) input = getField(selector, label);

    if (!input.files?.length) {
      log(`⚠️ ${label}在表单操作后变为空；从原始 File 对象重新注入：${expected.name}`);
      setFileInput(input, expected);
      await uiPause();
      input = getField(selector, label);
    }

    const actual = input.files?.length === 1 ? input.files[0] : null;
    if (!actual) throw new Error(`${label}仍然没有文件；未点击第一阶段 Upload`);
    if (!fileMatches(input, expected)) {
      throw new Error(`${label}当前文件与预期不一致（当前：${actual.name}，${actual.size} bytes；预期：${expected.name}，${expected.size} bytes）；未覆盖未知文件，也未点击第一阶段 Upload`);
    }
    return input;
  }
  function getField(selector, label) {
    const el = document.querySelector(selector);
    if (!el) throw new Error(`${label}不存在：${selector}`);
    return el;
  }
  function logErrorText() {
    const selectors = ['#error_video', '#error_title', '#error_description', '#error_scheduler_datetime'];
    const messages = selectors.map(selector => {
      const el = document.querySelector(selector);
      return isVisible(el) ? textOf(el) : '';
    }).filter(Boolean);
    return messages.join(' | ');
  }

  const PRIMARY_IDS = {
    'Automotive': 9,
    'Cooking': 2,
    'Entertainment': 15,
    'Finance & Crypto': 16,
    'Gaming': 4,
    'Health & Science': 6,
    'HowTo': 10,
    'Music': 12,
    'News': 5,
    'Podcasts': 14,
    'Sports': 3,
    'Technology': 7,
    'Travel': 11,
    'Viral': 1,
    'Vlogs': 13
  };
  const SECONDARY_IDS = {
    'TV & Movies': 234,
    'Full Throttle Cars': 13,
    'Christian Gospel': 1484,
    'Faith and Religion': 298,
    'Education': 142,
    'Readings & Audiobooks': 2874,
    'Film & Movies': 892,
    'Arts & Crafts': 304,
    'World Travel': 58,
    'Wild Wildlife': 39,
    'Camping & Outdoors': 2247,
    'Ambiance & Nature Sounds': 1587
  };
  function lookupCategoryId(name, map, label) {
    const key = Object.keys(map).find(item => item.toLowerCase() === name.toLowerCase());
    if (!key) throw new Error(`${label}「${name}」没有已核验的分类 ID；停止，不猜测分类`);
    return String(map[key]);
  }
  async function setCategory(name, kind, log, optional = false) {
    const target = normalize(name);
    const isPrimary = kind === 'primary';
    const visibleSelector = isPrimary ? 'input[name="primary-category"]' : 'input[name="secondary-category"]';
    const hiddenSelector = isPrimary ? '#category_primary' : '#category_secondary';
    const label = isPrimary ? '主分类' : '次分类';
    if (!target && optional) {
      const visible = document.querySelector(visibleSelector);
      const hidden = document.querySelector(hiddenSelector);
      if (visible) fireInputEvents(visible, '');
      if (hidden) fireInputEvents(hidden, '');
      log('次分类为空；按 Rumble 页面规则保留空值');
      return { name: '', id: '' };
    }
    if (!target) throw new Error(`${label}为空`);
    const map = isPrimary ? PRIMARY_IDS : SECONDARY_IDS;
    const id = lookupCategoryId(target, map, label);
    const visible = getVisibleInput(visibleSelector, `${label}搜索框`);
    const hidden = getField(hiddenSelector, `${label}隐藏 ID`);

    fireInputEvents(visible, target);
    visible.blur();
    await uiPause();

    // Rumble stores the actual category ID in a hidden field. The visible
    // autocomplete label and hidden ID are both set and then read back.
    fireInputEvents(visible, target);
    fireInputEvents(hidden, id);
    hidden.blur?.();
    await uiPause();
    if (visible.value !== target || String(hidden.value) !== id) {
      throw new Error(`${label}写入后回读不一致：可见值「${visible.value}」，隐藏 ID「${hidden.value}」，预期「${target} / ${id}」`);
    }
    log(`✅ ${label}已填写并核验：${target}（ID ${id}）`);
    return { name: target, id };
  }

  function normalizeTags(raw) {
    const items = String(raw ?? '').split(/[\s,;，；]+/)
      .map(item => item.trim().replace(/^#+/, '').replace(/^,+|,+$/g, ''))
      .filter(Boolean);
    return [...new Set(items)].join(', ');
  }
  async function fillTextField(selector, value, label, required = true) {
    const target = String(value ?? '');
    if (required && !target.trim()) throw new Error(`${label}为空`);
    const field = getField(selector, label);
    fireInputEvents(field, target);
    field.blur();
    await uiPause();
    if (field.value !== target) throw new Error(`${label}写入后回读不一致`);
    return field;
  }

  function formatSchedulerDateTime(schedule) {
    const month = String(schedule.month).padStart(2, '0');
    const day = String(schedule.day).padStart(2, '0');
    const hour12 = schedule.hour % 12 || 12;
    const hh = String(hour12).padStart(2, '0');
    const mm = String(schedule.minute).padStart(2, '0');
    const ampm = schedule.hour < 12 ? 'am' : 'pm';
    return `${month}/${day}/${schedule.year} - ${hh}:${mm} ${ampm}`;
  }
  function setSelectByText(select, expected, label) {
    if (!(select instanceof HTMLSelectElement)) throw new Error(`${label}下拉框不存在`);
    const wanted = String(expected).trim().toLowerCase();
    const numericWanted = /^\d+$/.test(wanted) ? Number(wanted) : null;
    const option = [...select.options].find(item => {
      const text = item.textContent.trim().toLowerCase();
      const value = item.value.trim().toLowerCase();
      return text === wanted || value === wanted || (numericWanted !== null && (Number(text) === numericWanted || Number(value) === numericWanted));
    });
    if (!option) throw new Error(`${label}中没有目标选项「${expected}」`);
    select.value = option.value;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
    if (select.value !== option.value) throw new Error(`${label}选项回读不一致`);
  }
  async function setDateWithPicker(field, schedule, expectedValue) {
    field.click();
    const picker = await waitUntil(() => {
      const matches = [...document.querySelectorAll('.daterangepicker.dropdown-menu.single')].filter(isVisible);
      if (matches.length > 1) throw new Error(`Rumble 日期时间选择器不唯一：${matches.length} 个`);
      return matches[0] || null;
    }, 5000, 120);
    if (!picker) throw new Error('scheduler_datetime 为只读/未接受直接写入，且未能打开 Rumble 日期时间选择器');

    const targetMonth = schedule.month - 1;
    const getDisplayedMonth = () => {
      const text = textOf(picker.querySelector('th.month'));
      const parsed = new Date(`${text} 1`);
      if (!text || Number.isNaN(parsed.getTime())) throw new Error(`无法解析日期选择器当前月份：${text || '空'}`);
      return { year: parsed.getFullYear(), month: parsed.getMonth() };
    };
    for (let i = 0; i < 24; i++) {
      const current = getDisplayedMonth();
      const delta = (schedule.year - current.year) * 12 + targetMonth - current.month;
      if (delta === 0) break;
      const selector = delta > 0 ? 'th.next.available, th.next, .next.available' : 'th.prev.available, th.prev, .prev.available';
      const nav = [...picker.querySelectorAll(selector)].filter(isVisible);
      clickElement(one(nav, delta > 0 ? '日期选择器下一月' : '日期选择器上一月'), '切换预约月份');
      await sleep(100);
      if (i === 23) throw new Error('切换预约月份超过 24 次，停止');
    }

    const dayCells = [...picker.querySelectorAll('td.available:not(.off)')].filter(el => textOf(el) === String(schedule.day));
    clickElement(one(dayCells, `日期 ${schedule.year}-${String(schedule.month).padStart(2, '0')}-${String(schedule.day).padStart(2, '0')}`), '选择预约日期');
    setSelectByText(picker.querySelector('select.hourselect'), String(schedule.hour % 12 || 12), '小时');
    setSelectByText(picker.querySelector('select.minuteselect'), String(schedule.minute).padStart(2, '0'), '分钟');
    setSelectByText(picker.querySelector('select.ampmselect'), schedule.hour < 12 ? 'AM' : 'PM', 'AM/PM');
    const apply = [...picker.querySelectorAll('.applyBtn')].filter(isVisible);
    clickElement(one(apply, '日期时间选择器 Apply 按钮'), '应用预约时间');
    const updated = await waitUntil(() => field.value === expectedValue ? field : null, 5000, 100);
    if (!updated) throw new Error(`应用日期时间后回读不一致：${field.value}，预期 ${expectedValue}`);
  }
  async function setScheduledVisibility(schedule, log) {
    // Rumble hides the native visibility radio inputs with display:none.
    // The associated label is the actual visible and accessible click target.
    const radio = getField('#scheduler', 'Scheduled 单选框');
    if (radio.disabled) throw new Error('Scheduled 单选框已禁用；未切换可见性');
    if (!radio.checked) {
      const labels = [...document.querySelectorAll('label[for="scheduler"]')].filter(isVisible);
      const label = one(labels, 'Scheduled 可见选项标签');
      if (!/^Scheduled\b/i.test(textOf(label))) {
        throw new Error(`Scheduled 标签文字异常：${textOf(label)}；未点击`);
      }
      clickElement(label, 'Scheduled 可见性标签');
      const selected = await waitUntil(() => {
        const current = getField('#scheduler', 'Scheduled 单选框');
        return current.checked ? current : null;
      }, 5000, 100);
      if (!selected) throw new Error('点击 Scheduled 可见标签后，页面没有确认预约模式');
    }
    const expectedValue = formatSchedulerDateTime(schedule);
    const field = await waitUntil(() => {
      const el = document.querySelector('#scheduler_datetime');
      return el && isVisible(el) ? el : null;
    }, 5000, 100);
    if (!field) throw new Error('选择 Scheduled 后未出现 #scheduler_datetime');

    if (!field.readOnly && !field.disabled) {
      fireInputEvents(field, expectedValue);
      field.blur();
      await sleep(250);
    }
    if (field.value !== expectedValue) {
      await setDateWithPicker(field, schedule, expectedValue);
    }
    const error = document.querySelector('#error_scheduler_datetime');
    if (isVisible(error) && textOf(error)) throw new Error(`Rumble 预约时间错误：${textOf(error)}`);
    if (!radio.checked || field.value !== expectedValue) {
      throw new Error(`预约设置回读失败：Scheduled=${radio.checked}，时间=${field.value}，预期=${expectedValue}`);
    }
    log(`✅ 可见性与预约时间已核验：Scheduled | ${expectedValue}（Asia/Shanghai）`);
    return { value: expectedValue };
  }

  async function fillUploadForm(payload, videoFile, coverFile, log) {
    assertUploadPage();
    if (!document.querySelector('#submitForm')) throw new Error('经典上传第一阶段按钮 #submitForm 不存在；停止');
    if (!payload.title || !payload.description || !payload.link || !payload.primaryCategory || !payload.schedule) {
      throw new Error('CSV 当前记录缺少标题、描述、商品链接、主分类或预约时间');
    }
    if (!(videoFile instanceof File) || !(coverFile instanceof File)) throw new Error('MP4/JPG File 对象无效');
    if (!/\.mp4$/i.test(videoFile.name)) throw new Error(`视频不是 MP4：${videoFile.name}`);
    if (!/\.jpe?g$/i.test(coverFile.name)) throw new Error(`自定义封面不是 JPG：${coverFile.name}`);

    const videoInput = getField('#Filedata', '视频文件输入框');
    const coverInput = getField('#customThumb', '自定义封面输入框');
    setFileInput(videoInput, videoFile);
    setFileInput(coverInput, coverFile);
    await uiPause();
    if (videoInput.files.length !== 1 || videoInput.files[0].name !== videoFile.name || videoInput.files[0].size !== videoFile.size) {
      throw new Error('Rumble 视频文件输入框未能回读预期的完整 File 对象');
    }
    if (coverInput.files.length !== 1 || coverInput.files[0].name !== coverFile.name || coverInput.files[0].size !== coverFile.size) {
      throw new Error('Rumble 自定义封面输入框未能回读预期的 JPG File 对象');
    }
    log(`✅ 已注入完整媒体 File：${videoFile.name}（${(videoFile.size / 1024 / 1024).toFixed(2)}MB）+ ${coverFile.name}`);

    await fillTextField('#title', payload.title, '视频标题', true);
    log(`✅ 标题已填写并回读核验（${payload.title.length} 字符）`);
    await fillTextField('#description', payload.description, '视频描述', true);
    log(`✅ 描述已填写并回读核验（${payload.description.length} 字符）；不删改正文或商品链接`);
    await setCategory(payload.primaryCategory, 'primary', log, false);
    await setCategory(payload.secondaryCategory, 'secondary', log, true);

    const tags = normalizeTags(payload.tags);
    await fillTextField('#tags', tags, 'Tags', false);
    log(tags ? `✅ Tags 已转换为逗号分隔并回读核验：${tags}` : 'Tags 为空；该字段为可选项，保持空白');

    const related = getField('#related_video_url', 'Related Video 字段');
    if (related.value) fireInputEvents(related, '');
    for (const selector of ['#featuredForUser', '#sendPush']) {
      const checkbox = document.querySelector(selector);
      if (checkbox?.checked) clickElement(checkbox, `${selector}取消勾选`);
      if (checkbox?.checked) throw new Error(`${selector} 未能保持关闭`);
    }
    const youtubeSwitch = document.querySelector('#youtube_switch_0');
    if (youtubeSwitch && /\bOn\b/.test(youtubeSwitch.className)) {
      throw new Error('Additional Syndication 的 YouTube 开关当前为 On；为避免额外分发，停止本条任务');
    }
    await setScheduledVisibility(payload.schedule, log);

    const errors = logErrorText();
    if (errors) throw new Error(`上传前页面显示错误：${errors}`);

    // Selecting Scheduled can cause Rumble to refresh part of the upload form.
    // Reacquire the current inputs and restore only an empty input from the
    // original File objects. Never overwrite a different, unexpected file.
    const finalVideoInput = await ensureFileInput('#Filedata', '视频文件输入框', videoFile, log);
    const finalCoverInput = await ensureFileInput('#customThumb', '自定义封面输入框', coverFile, log);
    if (!fileMatches(finalVideoInput, videoFile) || !fileMatches(finalCoverInput, coverFile)) {
      throw new Error('最终预检时媒体输入框内容发生变化；未点击第一阶段 Upload');
    }
    log('✅ 最终媒体核验通过：MP4 与 JPG 均在当前表单输入框中，名称和文件大小与原始 File 对象一致');
    log('✅ 第一阶段预检通过：媒体、标题、完整描述、分类、标签、Scheduled 时间均已填写；Feature/Push/YouTube Syndication 保持关闭');
  }

  async function waitForLicenseStage(log, timeoutMs = 360000) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let lastState = '';
    log('开始第一阶段上传；等待上传完成并切换到 License 页面。100% 进度本身不作为完成证据。');
    while (Date.now() < deadline) {
      const step2 = [...document.querySelectorAll('.upload-form-step2')].filter(isVisible);
      const license = [...document.querySelectorAll('.licensingOptions')].filter(isVisible);
      const submit2 = document.querySelector('#submitForm2');
      if (step2.length === 1 && license.length === 1 && isVisible(submit2)) {
        log('✅ Rumble 已切换到第二阶段 License 页面，上传阶段完成');
        return true;
      }
      const progress = textOf(document.querySelector('.num_percent'));
      const width = document.querySelector('.green_percent')?.style?.width || '';
      const uploading = textOf(document.querySelector('.uploading_text'));
      const state = `${progress}|${width}|${uploading}`;
      if (state !== lastState && (progress || width || uploading)) {
        log(`Rumble 上传状态：${progress || width || uploading}`);
        lastState = state;
      }
      const errors = logErrorText();
      if (errors) throw new Error(`Rumble 第一阶段上传出现页面错误：${errors}`);
      await sleep(500);
    }
    throw new Error(`等待 Rumble License 页面超过 ${Math.round(timeoutMs / 1000)} 秒；尚未点击最终 Submit。请检查页面，不会自动重传`);
  }

  async function ensureCheckbox(selector, label, expectedLabelPattern) {
    const checkbox = getField(selector, label);
    if (!(checkbox instanceof HTMLInputElement) || checkbox.type !== 'checkbox') {
      throw new Error(`${label}不是 checkbox`);
    }

    const labelSelector = `label[for="${checkbox.id}"]`;
    const labels = [...document.querySelectorAll(labelSelector)].filter(isVisible);
    const visibleLabel = one(labels, `${label}可见标签`);
    if (visibleLabel.control !== checkbox) {
      throw new Error(`${label}的可见标签没有关联到预期 checkbox；停止勾选`);
    }
    const labelText = textOf(visibleLabel);
    if (!(expectedLabelPattern instanceof RegExp) || !expectedLabelPattern.test(labelText)) {
      throw new Error(`${label}声明文字与预期不一致：「${labelText}」；未点击`);
    }

    if (!checkbox.checked) {
      // Rumble hides the native checkbox with display:none. Its associated
      // visible label is the real user-facing activation target.
      clickElement(visibleLabel, `${label}可见标签`);
      await uiPause();
    }

    const checked = await waitUntil(() => {
      const current = getField(selector, label);
      return current.checked ? current : null;
    }, 3000, 100);
    if (!checked) throw new Error(`${label}点击可见标签后仍未确认勾选`);
    return checked;
  }
  async function ensureRumbleOnlyLicense(payload, log) {
    if (payload.consent?.rights !== true || payload.consent?.terms !== true) {
      throw new Error('批次没有明确授权 Rights 声明与 Terms 勾选；停止，不自动接受');
    }
    const option = one([...document.querySelectorAll('.licensingOptions a[crcval="6"]')].filter(isVisible), 'Rumble Only (non-exclusive) 选项');
    const box = option.closest('.wight-box');
    if (!box || !/Rumble Only/i.test(textOf(box))) throw new Error('crcval=6 的授权卡片文本不是 Rumble Only；停止');
    if (!box.classList.contains('active-wight-box')) {
      clickElement(option, 'Rumble Only (non-exclusive) 授权');
      const active = await waitUntil(() => box.classList.contains('active-wight-box'), 5000, 150);
      if (!active) throw new Error('点击 Rumble Only 后页面未确认 active-wight-box');
    }
    log('✅ License 已选择并核验：Rumble Only (non-exclusive, crcval=6)');

    await ensureCheckbox(
      '#crights',
      '未签署其他独家协议声明',
      /exclusive agreement/i
    );
    await ensureCheckbox(
      '#cterms',
      'Rumble Terms of Service 同意框',
      /terms of service/i
    );
    log('✅ 两项提交声明已按批次授权勾选并回读核验');

    const youtubeSwitch = document.querySelector('#youtube_switch_0');
    if (youtubeSwitch && /\bOn\b/.test(youtubeSwitch.className)) throw new Error('YouTube Syndication 开关不是 Off；停止最终提交');
    const submit = getField('#submitForm2', 'License 页最终 Submit 按钮');
    if (submit.disabled) throw new Error('License 页最终 Submit 当前不可用');
    return submit;
  }

  function getSuccessEvidence() {
    const headings = [...document.querySelectorAll('.upload-video-wrap h3.title')].filter(isVisible).map(textOf);
    const successHeading = headings.find(value => /video upload complete/i.test(value));
    const view = document.querySelector('#view a[href]');
    if (!successHeading || !view) return null;
    const url = new URL(view.getAttribute('href'), location.origin);
    if (url.hostname !== 'rumble.com' && url.hostname !== 'www.rumble.com') return null;
    return { heading: successHeading, videoUrl: url.href };
  }

  async function runRumble(payload, videoFile, coverFile, report) {
    let finalSubmitClicked = false;
    const log = message => report({ type: 'progress', message });
    try {
      assertUploadPage();
      await fillUploadForm(payload, videoFile, coverFile, log);
      await uiPause();
      const firstSubmit = getField('#submitForm', '第一阶段 Upload 按钮');
      clickElement(firstSubmit, '第一阶段 Upload');
      log('已点击一次第一阶段 Upload；接下来只等待上传完成与 License 页面，不重复点击');
      await waitForLicenseStage(log, 360000);
      await uiPause();
      const finalSubmit = await ensureRumbleOnlyLicense(payload, log);
      await uiPause();
      const errors = logErrorText();
      if (errors) throw new Error(`最终提交前页面显示错误：${errors}`);
      log('✅ License 阶段最终预检通过：Rumble Only、Rights、Terms 均确认；Scheduled 时间已在第一阶段上传前核验');

      // The final Submit is irreversible. Report the stage before the single click
      // so the side panel can treat a subsequent disconnect as an uncertain result.
      clickElement(finalSubmit, 'License 页最终 Submit');
      finalSubmitClicked = true;
      report({ type: 'stage', stage: 'final-submit-clicked' });
      log('⚠️ 已点击一次最终 Submit；只等待本次提交新产生的 Video Upload Complete 证据，不会再次点击');

      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        const evidence = getSuccessEvidence();
        if (evidence) {
          await sleep(1200);
          const stable = getSuccessEvidence();
          if (stable && stable.videoUrl === evidence.videoUrl) {
            log(`✅ Rumble 返回 Video Upload Complete!；已取得视频链接：${stable.videoUrl}`);
            return {
              success: true,
              finalSubmitClicked: true,
              videoUrl: stable.videoUrl,
              evidence: stable.heading,
              scheduledValue: formatSchedulerDateTime(payload.schedule)
            };
          }
        }
        const errorsAfter = logErrorText();
        if (errorsAfter) throw new Error(`最终 Submit 后页面显示错误：${errorsAfter}`);
        await sleep(400);
      }
      throw new Error('最终 Submit 已点击，但 120 秒内没有捕获到 Video Upload Complete! 与 View 视频链接；请到 Scheduled Videos 核验，不要重新提交');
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
    if (port.name !== 'rumble-workflow') return;
    let busy = false;
    try {
      port.postMessage({ type: 'ready', href: location.href, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    } catch { return; }
    port.onMessage.addListener(async message => {
      if (message?.type !== 'run-rumble') return;
      if (busy) {
        port.postMessage({ type: 'done', result: { success: false, reason: '当前 Rumble 页面已有任务，拒绝并发操作' } });
        return;
      }
      busy = true;
      try {
        const result = await runRumble(message.payload || {}, message.videoFile, message.coverFile, event => {
          try { port.postMessage(event); } catch { /* Port may have closed. */ }
        });
        port.postMessage({ type: 'done', result });
      } catch (error) {
        port.postMessage({ type: 'done', result: { success: false, clicked: false, uncertain: false, reason: error?.message || String(error) } });
      } finally { busy = false; }
    });
  });
})();
