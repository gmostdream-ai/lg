(() => {
  'use strict';

  const NEW_PRODUCT_PATH = /^\/My-Products\/New\/Digital-Next\/?$/i;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const norm = value => String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const normText = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();

  function isVisible(element) {
    if (!element || !element.isConnected) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
  }

  function one(elements, label) {
    if (elements.length !== 1) throw new Error(`${label}定位不唯一：找到 ${elements.length} 个候选。`);
    return elements[0];
  }

  function exactText(element) {
    return norm(element?.innerText || element?.textContent || '');
  }

  function exactButton(root, label, selector = 'button') {
    const matches = [...root.querySelectorAll(selector)].filter(element =>
      isVisible(element) && exactText(element) === label && !element.disabled
    );
    return one(matches, `按钮「${label}」`);
  }

  function clickElement(element, label) {
    if (!element || !isVisible(element)) throw new Error(`${label}不存在或不可见，未点击。`);
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') {
      throw new Error(`${label}当前不可用，未点击。`);
    }
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    element.click();
  }

  async function waitUntil(test, label, timeoutMs = 5000, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await test();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await sleep(intervalMs);
    }
    if (lastError) throw lastError;
    throw new Error(`${label}等待超时。`);
  }

  function getPageStatus() {
    const selectors = {
      title: '#ItemName',
      description: '[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]',
      price: '#item-price',
      freeResource: '#item-free[role="checkbox"]',
      taxCode: '#taxCode-toggle-button',
      grades: 'button[role="checkbox"][id^="data.Grade.Grade-checkbox_"]',
      subjectArea: '#subject-areas[role="combobox"]',
      tags: '#tags[role="combobox"]',
      format: '#formats[role="combobox"]',
      ccssSection: '#education-standards-3054',
      teachingDuration: '#teachingDuration-toggle-button',
      pageCount: '#numberOfPagesOrSlides',
      answerKey: '#answerKey-toggle-button',
      copyrightOriginal: '#data\\.ItemsProperty\\.copyright_declaration-0',
      makeActive: 'input[name="data[Item][status_user]"]',
      productZip: '#ItemDigitalProduct',
      previewImage: '#ItemDigitalPreview',
      thumbnail1: '#ItemDigitalThumb1',
      thumbnail2: '#ItemDigitalThumb2',
      thumbnail3: '#ItemDigitalThumb3',
      thumbnail4: '#ItemDigitalThumb4'
    };

    const fields = Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
      const count = document.querySelectorAll(selector).length;
      return [name, { selector, count, present: count > 0 }];
    }));
    const isExpectedPage = location.hostname.toLowerCase() === 'www.teacherspayteachers.com' ||
      location.hostname.toLowerCase() === 'teacherspayteachers.com'
      ? NEW_PRODUCT_PATH.test(location.pathname)
      : false;

    return {
      url: location.href,
      title: document.title,
      isExpectedPage,
      fields,
      descriptionEditorType: document.querySelector('[data-testid="description-editor-frame"] [contenteditable="true"]')?.getAttribute('data-lexical-editor') === 'true' ? 'Lexical contenteditable' : 'unknown',
      requiredPresent: ['title', 'description', 'price', 'taxCode', 'grades', 'subjectArea', 'tags', 'format', 'ccssSection', 'teachingDuration', 'pageCount', 'answerKey'].every(name => fields[name].present)
    };
  }

  function nativeSetValue(element, value) {
    const text = String(value);
    let proto = element;
    let setter = null;
    while ((proto = Object.getPrototypeOf(proto)) && !setter) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor?.set) setter = descriptor.set;
    }
    if (setter) setter.call(element, text);
    else element.value = text;

    element.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: text
    }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function ensureTextInput(selector, value, label) {
    const element = one([...document.querySelectorAll(selector)], label);
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') throw new Error(`${label}当前不可编辑。`);
    const current = String(element.value ?? '');
    if (current === value) return `${label}已是目标值，未重复写入。`;
    if (current.trim() !== '') throw new Error(`${label}已有不同内容「${current.slice(0, 100)}」，为避免覆盖，停止填写。`);

    nativeSetValue(element, value);
    await waitUntil(() => element.isConnected && String(element.value ?? '') === value, `${label}回读`);
    element.blur();
    return `${label}已填写并回读：${value}`;
  }

  function visiblePlaceholder(editor) {
    const wrapper = editor.closest('[data-testid="description-editor-frame"]');
    const placeholder = wrapper?.querySelector('.LexicalEditor__placeholder');
    return isVisible(placeholder);
  }

  function readLexicalText(editor) {
    return normText(editor.innerText || editor.textContent || '');
  }

  function setSelectionToEditor(editor) {
    editor.focus();
    const selection = window.getSelection();
    if (!selection) throw new Error('浏览器无法取得编辑器文本选区。');
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function dispatchPlainTextPaste(editor, text) {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', text);
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clipboardData: transfer
    });
    if (!event.clipboardData || event.clipboardData.getData('text/plain') !== text) {
      throw new Error('当前浏览器无法构造带 text/plain 的 ClipboardEvent；没有改用 execCommand 或 DOM 直写。');
    }
    editor.dispatchEvent(event);
    return event.defaultPrevented;
  }

  async function pasteLexicalDescription(description) {
    let editor = one([...document.querySelectorAll(
      '[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]'
    )], 'Lexical Description 编辑器');

    if (editor.dataset.lexicalEditor !== 'true') throw new Error('Description 编辑器不是已探测到的 Lexical 类型。');
    const existing = readLexicalText(editor);
    if (existing === description) return 'Description 已与目标文本完全一致，未重复粘贴。';
    if (existing !== '') {
      throw new Error(`Description 已有非空内容（${existing.length} 字符），且与目标 JSON 不一致。为避免覆盖未知编辑内容，请刷新空白商品页面后再测试。`);
    }

    const probe = `LRX_TPT_PASTE_PROBE_${Date.now()}`;
    setSelectionToEditor(editor);
    const probeHandled = dispatchPlainTextPaste(editor, probe);
    if (!probeHandled) throw new Error('Lexical 未拦截测试 Paste 事件（defaultPrevented=false）；停止，没有尝试其他写入方式。');

    await waitUntil(() => editor.isConnected && readLexicalText(editor) === probe, 'Lexical 小文本 Paste 回读', 3500, 100);
    if (visiblePlaceholder(editor)) throw new Error('测试文本出现，但 Description 占位提示仍可见；Lexical 状态未通过检查。');

    // Reacquire the editor before replacing the probe in case React replaced its DOM node.
    editor = one([...document.querySelectorAll(
      '[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]'
    )], 'Lexical Description 编辑器（完整文本阶段）');
    setSelectionToEditor(editor);
    const fullHandled = dispatchPlainTextPaste(editor, description);
    if (!fullHandled) throw new Error('Lexical 未拦截完整 Description 的 Paste 事件；当前编辑器保留测试文本，请刷新页面后再处理。');

    await waitUntil(() => editor.isConnected && readLexicalText(editor) === description, 'Lexical 完整 Description 回读', 7000, 120);
    if (visiblePlaceholder(editor)) throw new Error('完整文本已出现，但 Description 占位提示仍可见。');

    const expectedNode = editor;
    await sleep(700);
    const stableEditor = one([...document.querySelectorAll(
      '[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]'
    )], 'Lexical Description 编辑器（稳定性检查）');
    if (stableEditor !== expectedNode || !stableEditor.isConnected) {
      throw new Error('完整文本写入后编辑器节点被替换或卸载，稳定性检查失败。');
    }
    const finalText = readLexicalText(stableEditor);
    if (finalText !== description) {
      throw new Error(`Description 稳定性回读不一致：预期 ${description.length} 字符，实际 ${finalText.length} 字符。`);
    }
    return `Description 已通过小文本 Paste、完整文本 Paste、逐字回读和稳定性检查（${description.length} 字符）。`;
  }

  function buildConfig(productRange) {
    const match = String(productRange ?? '').match(/^(\d+)-(\d+)$/);
    if (!match) throw new Error(`商品范围格式不正确：${productRange}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < 0 || end > 99) {
      throw new Error(`商品范围不合理：${productRange}`);
    }

    let grades;
    let ccss = null;
    if (start === 11 && end === 20) {
      grades = ['Preschool', 'Kindergarten', '1st Grade'];
    } else if (start >= 21 && end <= 99) {
      grades = ['1st Grade', '2nd Grade', '3rd Grade'];
      ccss = '2.NBT.B.5';
    } else {
      throw new Error(`当前正式商品没有配置年级规则：${productRange}`);
    }

    return {
      grades,
      pageCount: (end - start + 1) * 20,
      price: '6.00',
      taxCode: 'Other Digital Goods - No Physical Media',
      subjectAreas: ['Other (Math)', 'Numbers'],
      tags: ['Activities', 'Centers', 'Homeschool', 'Printables', 'Worksheets'],
      formats: ['PDF'],
      teachingDuration: '30 Minutes',
      answerKey: 'Included',
      ccss
    };
  }

  function gradeButtonId(label) {
    const ids = {
      'Preschool': 'preschool',
      'Kindergarten': 'kindergarten',
      '1st Grade': '1st-grade',
      '2nd Grade': '2nd-grade',
      '3rd Grade': '3rd-grade'
    };
    const suffix = ids[label];
    if (!suffix) throw new Error(`不支持的 Grade：${label}`);
    return `data.Grade.Grade-checkbox_${suffix}`;
  }

  async function ensureGrades(grades) {
    const allButtons = [...document.querySelectorAll('button[role="checkbox"][id^="data.Grade.Grade-checkbox_"]')];
    if (allButtons.length < 17) throw new Error(`Grade 复选框数量异常：找到 ${allButtons.length} 个，预期至少 17 个。`);
    const selectedNow = allButtons.filter(button => button.getAttribute('aria-checked') === 'true')
      .map(button => button.getAttribute('aria-label') || exactText(button));
    const unexpected = selectedNow.filter(label => !grades.includes(label));
    if (unexpected.length) throw new Error(`Grade 已有非目标选项：${unexpected.join('、')}；为避免误改，停止填写。`);

    for (const grade of grades) {
      const getButton = () => one([...document.querySelectorAll('button[role="checkbox"]')].filter(el => el.id === gradeButtonId(grade)), `Grade ${grade}`);
      let button = getButton();
      if (button.getAttribute('aria-checked') !== 'true') {
        clickElement(button, `Grade ${grade}`);
        await waitUntil(() => getButton().getAttribute('aria-checked') === 'true', `Grade ${grade} 勾选状态`);
      }
      button = getButton();
      if (button.getAttribute('aria-checked') !== 'true') throw new Error(`Grade ${grade} 勾选后状态未确认。`);
    }
    return `Grade 已核对：${grades.join('、')}`;
  }

  function getReactSelectLabels(input) {
    const container = input.closest('.Select__value-container');
    if (!container) throw new Error(`React Select ${input.id} 缺少 Select__value-container。`);
    const labels = [...container.querySelectorAll(
      '[class*="multi-value__label"], [class*="multiValue__label"], [class*="multiValueLabel"]'
    )].map(el => norm(el.textContent)).filter(Boolean);
    if (labels.length) return [...new Set(labels)];

    const inputContainer = input.closest('.Select__input-container');
    const placeholder = container.querySelector('[class*="placeholder"]');
    return [...container.children]
      .filter(child => child !== inputContainer && child !== placeholder && !child.contains(input))
      .map(child => norm(child.innerText || child.textContent))
      .filter(Boolean);
  }

  function getSelectOption(input, label) {
    const listId = input.getAttribute('aria-controls');
    const listbox = listId ? document.getElementById(listId) : null;
    if (!listbox || !isVisible(listbox)) return null;
    const matches = [...listbox.querySelectorAll('[role="option"]')].filter(option =>
      isVisible(option) && option.getAttribute('aria-disabled') !== 'true' && exactText(option) === label
    );
    if (matches.length > 1) throw new Error(`${input.id} 的选项「${label}」匹配到 ${matches.length} 个候选。`);
    return matches[0] || null;
  }

  async function dismissReactSelectMenu(getInput, label) {
    let input = getInput();
    if (input.getAttribute('aria-expanded') !== 'true') return;

    // React Select may keep its portal menu open after input.blur().
    // Send a neutral outside-pointer sequence to the document body; this
    // invokes the component's own outside-click/blur handlers without
    // selecting an option or changing another form field.
    input.blur();
    const outside = document.body;
    for (const type of ['mousedown', 'mouseup', 'click']) {
      outside.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        button: 0
      }));
    }

    await waitUntil(() => {
      input = getInput();
      return input.getAttribute('aria-expanded') !== 'true';
    }, `${label}菜单关闭（外部点击）`, 3500, 100);
  }

  async function inspectReactMultiSelect(selector, expectedLabels, maxCount, label) {
    const getInput = () => one([...document.querySelectorAll(selector)], label);
    let input = getInput();
    const selected = getReactSelectLabels(input);
    const unexpected = selected.filter(value => !expectedLabels.includes(value));
    if (unexpected.length) throw new Error(`${label}已有非目标选项：${unexpected.join('、')}；为避免覆盖，停止填写。`);
    if (selected.length > maxCount) throw new Error(`${label}当前已选 ${selected.length} 项，超过上限 ${maxCount}。`);

    const verified = [];
    for (const expected of expectedLabels) {
      input = getInput();
      if (getReactSelectLabels(input).includes(expected)) {
        verified.push(expected);
        continue;
      }

      // Keep the same React Select menu open while checking all target
      // options. Clearing the search text is enough to change the query;
      // blurring after every option can leave TPT's menu in an expanded state.
      input.focus();
      nativeSetValue(input, expected);
      await waitUntil(() => getSelectOption(getInput(), expected), `${label}选项「${expected}」`, 5000, 100);
      verified.push(expected);

      input = getInput();
      if (input.value) {
        nativeSetValue(input, '');
        await waitUntil(() => getInput().value === '', `${label}搜索内容清空`, 2000, 80);
      }
    }

    await dismissReactSelectMenu(getInput, label);
    return `${label}目标选项均已验证存在：${verified.join('、')}；当前已选：${selected.join('、') || '无'}；预检未改变选择。`;
  }

  async function ensureReactMultiSelect(selector, expectedLabels, maxCount, label) {
    const getInput = () => one([...document.querySelectorAll(selector)], label);
    let selected = getReactSelectLabels(getInput());
    const unexpected = selected.filter(value => !expectedLabels.includes(value));
    if (unexpected.length) throw new Error(`${label}已有非目标选项：${unexpected.join('、')}；为避免覆盖，停止填写。`);
    if (selected.length > maxCount) throw new Error(`${label}当前已选 ${selected.length} 项，超过上限 ${maxCount}。`);

    for (const expected of expectedLabels) {
      let input = getInput();
      selected = getReactSelectLabels(input);
      if (selected.includes(expected)) continue;
      if (selected.length >= maxCount) throw new Error(`${label}已达到最多 ${maxCount} 项，无法添加「${expected}」。`);

      input.focus();
      nativeSetValue(input, expected);
      const option = await waitUntil(() => getSelectOption(getInput(), expected), `${label}选项「${expected}」`, 5000, 100);
      clickElement(option, `${label}选项「${expected}」`);
      await waitUntil(() => getReactSelectLabels(getInput()).includes(expected), `${label}已选标签「${expected}」`, 4000, 100);
      input = getInput();
      if (input.value) nativeSetValue(input, '');
    }

    const finalLabels = getReactSelectLabels(getInput());
    const missing = expectedLabels.filter(value => !finalLabels.includes(value));
    const extras = finalLabels.filter(value => !expectedLabels.includes(value));
    if (missing.length || extras.length || finalLabels.length !== expectedLabels.length) {
      throw new Error(`${label}最终回读不一致；缺少：${missing.join('、') || '无'}；额外：${extras.join('、') || '无'}；实际：${finalLabels.join('、')}`);
    }
    return `${label}已选择并回读：${finalLabels.join('、')}`;
  }

  function comboText(element) {
    const active = element.querySelector('[class*="toggleTextActive"]');
    const placeholder = element.querySelector('[class*="toggleText"] [class*="placeholder"]');
    return norm(active?.textContent || placeholder?.textContent || element.title || element.textContent);
  }

  async function ensureCustomCombo(toggleSelector, expected, allowedInitialValues, label) {
    const getToggle = () => one([...document.querySelectorAll(toggleSelector)], label);
    let toggle = getToggle();
    const current = comboText(toggle);
    if (current === expected) return `${label}已是目标值：${expected}`;
    if (!allowedInitialValues.includes(current)) {
      throw new Error(`${label}当前为「${current}」，不是空白默认值或目标值；为避免覆盖，停止填写。`);
    }

    clickElement(toggle, label);
    const menuId = toggle.getAttribute('aria-controls');
    const menu = await waitUntil(() => {
      const candidate = menuId ? document.getElementById(menuId) : null;
      return candidate && isVisible(candidate) ? candidate : null;
    }, `${label}选项列表`, 5000, 100);
    const visibleOptions = [...menu.querySelectorAll('[role="option"]')].filter(el => isVisible(el) && el.getAttribute('aria-disabled') !== 'true');
    const matches = visibleOptions.filter(el => exactText(el) === expected);
    if (matches.length !== 1) {
      const available = visibleOptions.map(exactText).filter(Boolean).join(' / ') || '未读取到可见选项';
      throw new Error(`${label}选项「${expected}」定位到 ${matches.length} 个候选。当前可见选项：${available}`);
    }
    clickElement(matches[0], `${label}选项「${expected}」`);
    await waitUntil(() => {
      toggle = getToggle();
      return comboText(toggle) === expected && toggle.getAttribute('aria-expanded') !== 'true';
    }, `${label}选择回读`, 5000, 100);
    return `${label}已选择并回读：${expected}`;
  }

  async function inspectCustomCombo(toggleSelector, expected, allowedInitialValues, label) {
    const toggle = one([...document.querySelectorAll(toggleSelector)], label);
    const current = comboText(toggle);
    if (current === expected) return `${label}已是目标值：${expected}`;
    if (!allowedInitialValues.includes(current)) {
      throw new Error(`${label}当前为「${current}」，不是空白默认值或目标值；为避免覆盖，停止填写。`);
    }
    clickElement(toggle, label);
    const menuId = toggle.getAttribute('aria-controls');
    const menu = await waitUntil(() => {
      const candidate = menuId ? document.getElementById(menuId) : null;
      return candidate && isVisible(candidate) ? candidate : null;
    }, `${label}选项列表`, 5000, 100);
    const visibleOptions = [...menu.querySelectorAll('[role="option"]')].filter(el => isVisible(el) && el.getAttribute('aria-disabled') !== 'true');
    const matches = visibleOptions.filter(el => exactText(el) === expected);
    if (matches.length !== 1) {
      const available = visibleOptions.map(exactText).filter(Boolean).join(' / ') || '未读取到可见选项';
      throw new Error(`${label}选项「${expected}」定位到 ${matches.length} 个候选。当前可见选项：${available}`);
    }
    clickElement(toggle, `${label}关闭下拉菜单`);
    await waitUntil(() => toggle.getAttribute('aria-expanded') !== 'true', `${label}下拉菜单关闭`, 3000, 100);
    return `${label}目标选项已确认存在：${expected}；未改变当前选择。`;
  }

  async function openCcssDialog() {
    const section = one([...document.querySelectorAll('#education-standards-3054')], 'CCSS 区域');
    const opener = exactButton(section, 'Select CCSS');
    clickElement(opener, 'Select CCSS');
    const dialog = await waitUntil(() => {
      const candidate = document.querySelector('.DialogModal__content[role="dialog"][aria-modal="true"]');
      return candidate && isVisible(candidate) && exactText(candidate).includes('Select Common Core State Standards') ? candidate : null;
    }, 'CCSS 弹窗', 7000, 120);
    return { section, dialog };
  }

  async function locateCcssStandard(dialog, code) {
    const mathTab = one([...dialog.querySelectorAll('[role="tab"]')].filter(el => isVisible(el) && exactText(el) === 'Math'), 'CCSS Math 标签');
    if (mathTab.getAttribute('aria-selected') !== 'true') clickElement(mathTab, 'CCSS Math 标签');

    const gradeButton = one([...dialog.querySelectorAll('button')].filter(el => isVisible(el) && exactText(el) === '2'), 'CCSS 二年级标签');
    clickElement(gradeButton, 'CCSS 二年级标签');

    const category = await waitUntil(() => {
      const rows = [...dialog.querySelectorAll('[data-testid="parent-row"]')].filter(el =>
        isVisible(el) && exactText(el) === 'Number and Operations in Base Ten'
      );
      return rows.length === 1 ? rows[0] : null;
    }, 'CCSS Number and Operations in Base Ten 分类', 6000, 120);
    clickElement(category, 'CCSS Number and Operations in Base Ten 分类');

    const row = await waitUntil(() => {
      const rows = [...dialog.querySelectorAll('[data-testid="standard-row"]')].filter(el =>
        isVisible(el) && norm(el.querySelector('.EducationStandardsTerminalRow__labelTitle')?.textContent) === code
      );
      return rows.length === 1 ? rows[0] : null;
    }, `CCSS 标准 ${code}`, 6000, 120);
    const checkbox = one([...row.querySelectorAll('input[type="checkbox"]')], `CCSS ${code} 复选框`);
    return { row, checkbox };
  }

  async function closeCcssDialog(dialog, label = 'CCSS 弹窗 Done') {
    const done = exactButton(dialog, 'Done');
    clickElement(done, label);
    await waitUntil(() => !document.querySelector('.DialogModal__content[role="dialog"][aria-modal="true"]'), 'CCSS 弹窗关闭', 5000, 100);
  }

  async function inspectCcssAvailability(code) {
    if (!code) return 'CCSS 不适用，保持空白。';
    const { dialog } = await openCcssDialog();
    const { checkbox } = await locateCcssStandard(dialog, code);
    const wasChecked = checkbox.checked;
    await closeCcssDialog(dialog, 'CCSS 弹窗 Done（预检阶段只关闭）');
    return `CCSS ${code} 可精确定位；当前${wasChecked ? '已' : '未'}勾选；预检阶段没有更改选择。`;
  }

  async function ensureCcss(code) {
    if (!code) return '该商品不配置 CCSS，保持空白。';
    const section = one([...document.querySelectorAll('#education-standards-3054')], 'CCSS 区域');
    let currentlyVisible = exactText(section).includes(code);
    if (!currentlyVisible) {
      const { dialog } = await openCcssDialog();
      const { checkbox } = await locateCcssStandard(dialog, code);
      if (!checkbox.checked) {
        clickElement(checkbox, `CCSS ${code} 复选框`);
        await waitUntil(() => checkbox.isConnected && checkbox.checked, `CCSS ${code} 勾选状态`, 4000, 100);
      }
      if (!checkbox.checked) throw new Error(`CCSS ${code} 勾选后回读失败。`);
      await closeCcssDialog(dialog, 'CCSS 弹窗 Done');
    }

    // Verify that the selection persisted after closing the dialog. Some page variants show the code in the section; others only show a selected count.
    currentlyVisible = exactText(section).includes(code);
    if (!currentlyVisible) {
      const { dialog } = await openCcssDialog();
      const { checkbox } = await locateCcssStandard(dialog, code);
      const persisted = checkbox.checked;
      await closeCcssDialog(dialog, 'CCSS 弹窗 Done（持久状态核验）');
      if (!persisted) throw new Error(`CCSS ${code} 关闭弹窗后未能确认仍处于勾选状态。`);
      return `CCSS 已选择，并通过重新打开弹窗核验：${code}`;
    }
    return `CCSS 已选择并在页面区域回读：${code}`;
  }

  function verifyUntouchedDefaults() {
    const free = one([...document.querySelectorAll('#item-free[role="checkbox"]')], 'Free Resource');
    if (free.getAttribute('aria-checked') !== 'false') {
      throw new Error('Free Resource 当前不是未勾选状态；插件不会自动切换免费资源设置。');
    }

    const original = document.querySelector('#data\\.ItemsProperty\\.copyright_declaration-0[role="radio"]');
    if (original && original.getAttribute('aria-checked') !== 'true') {
      throw new Error('Original Work 声明当前不是默认选中状态；插件不会擅自更改版权声明。');
    }

    const activeInput = document.querySelector('input[name="data[Item][status_user]"]');
    if (activeInput && !activeInput.checked) {
      throw new Error('Make Listing Active 当前未勾选；插件不会擅自更改商品公开状态。');
    }
    return 'Free Resource 保持关闭；Original Work 与 Make Listing Active 默认状态未被修改。';
  }

  async function fillSingleListing(payload) {
    if (!NEW_PRODUCT_PATH.test(location.pathname)) {
      throw new Error(`当前页面不是新建商品表单：${location.href}`);
    }
    if (!payload || typeof payload !== 'object') throw new Error('缺少单商品测试数据。');

    const listingId = norm(payload.listingId);
    const range = norm(payload.productRange);
    const title = String(payload.title ?? '').trim();
    const description = String(payload.description ?? '').trim();
    if (!listingId || !range || !title || !description) throw new Error('商品 ID、范围、标题或 Description 为空。');
    if (title.length > 80) throw new Error(`标题超过 TPT 80 字符限制：${title.length}。`);
    const config = buildConfig(range);
    const completed = [];
    const add = value => { completed.push(value); };

    // Validate all critical selectors and defaults before changing any field.
    const status = getPageStatus();
    if (!status.requiredPresent) {
      const missing = Object.entries(status.fields).filter(([key, value]) =>
        ['title', 'description', 'price', 'taxCode', 'grades', 'subjectArea', 'tags', 'format', 'ccssSection', 'teachingDuration', 'pageCount', 'answerKey'].includes(key) && !value.present
      ).map(([key]) => key);
      throw new Error(`页面缺少必要字段：${missing.join('、')}`);
    }
    add(verifyUntouchedDefaults());

    // Pre-check every known control before mutating any product data.
    const titleEl = one([...document.querySelectorAll('#ItemName')], 'Title');
    if (titleEl.value.trim() && titleEl.value.trim() !== title) throw new Error('Title 已有不同内容；未覆盖。');
    const priceEl = one([...document.querySelectorAll('#item-price')], 'Price');
    if (priceEl.value.trim() && priceEl.value.trim() !== config.price) throw new Error('Price 已有不同内容；未覆盖。');
    const pagesEl = one([...document.querySelectorAll('#numberOfPagesOrSlides')], 'Number of Pages or Slides');
    if (pagesEl.value.trim() && pagesEl.value.trim() !== String(config.pageCount)) throw new Error('Number of Pages or Slides 已有不同内容；未覆盖。');
    const descriptionEditor = one([...document.querySelectorAll('[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]')], 'Lexical Description 编辑器');
    const currentDescription = readLexicalText(descriptionEditor);
    if (currentDescription && currentDescription !== description) throw new Error('Description 已有不同内容；为避免覆盖，未修改任何字段。');

    add(await inspectCustomCombo('#taxCode-toggle-button', config.taxCode, ['Select a tax code'], 'Tax Code'));
    add(await inspectCustomCombo('#teachingDuration-toggle-button', config.teachingDuration, ['N/A'], 'Teaching Duration'));
    add(await inspectCustomCombo('#answerKey-toggle-button', config.answerKey, ['N/A'], 'Answer Key'));
    add(await inspectReactMultiSelect('#subject-areas', config.subjectAreas, 3, 'Subject Area'));
    add(await inspectReactMultiSelect('#tags', config.tags, 6, 'Tags'));
    add(await inspectReactMultiSelect('#formats', config.formats, 3, 'Format'));
    add(await inspectCcssAvailability(config.ccss));

    add(await ensureTextInput('#ItemName', title, 'Title'));
    add(await pasteLexicalDescription(description));
    add(await ensureTextInput('#item-price', config.price, 'Price'));
    add(await ensureCustomCombo('#taxCode-toggle-button', config.taxCode, ['Select a tax code'], 'Tax Code'));
    add(await ensureGrades(config.grades));
    add(await ensureReactMultiSelect('#subject-areas', config.subjectAreas, 3, 'Subject Area'));
    add(await ensureReactMultiSelect('#tags', config.tags, 6, 'Tags'));
    add(await ensureReactMultiSelect('#formats', config.formats, 3, 'Format'));
    add(await ensureCustomCombo('#teachingDuration-toggle-button', config.teachingDuration, ['N/A'], 'Teaching Duration'));
    add(await ensureTextInput('#numberOfPagesOrSlides', String(config.pageCount), 'Number of Pages or Slides'));
    add(await ensureCustomCombo('#answerKey-toggle-button', config.answerKey, ['N/A'], 'Answer Key'));
    add(await ensureCcss(config.ccss));

    add(verifyUntouchedDefaults());
    return {
      success: true,
      listingId,
      productRange: range,
      completed,
      message: '单商品表单填写完成；没有上传任何文件，没有点击 Submit，没有修改 CSV。'
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'tpt:get-page-status') {
      try {
        sendResponse({ ok: true, status: getPageStatus() });
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
      return false;
    }

    if (message?.type === 'tpt:fill-single-listing') {
      fillSingleListing(message.payload).then(result => {
        sendResponse({ ok: true, result });
      }).catch(error => {
        sendResponse({ ok: false, error: error?.message || String(error), partial: message.payload?.listingId || null });
      });
      return true;
    }
    return false;
  });
})();
