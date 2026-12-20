(() => {
  'use strict';

  const NEW_PRODUCT_PATH = /^\/My-Products\/New\/Digital-Next\/?$/i;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Small bounded pauses let React/TPT finish rendering and commit each state change.
  const pagePause = async (min = 220, max = 420) => sleep(Math.round(min + Math.random() * (max - min)));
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

  async function ensureTextInput(selector, value, label) {
    const getElement = () => one([...document.querySelectorAll(selector)], label);
    let element = getElement();
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') {
      throw new Error(`${label}当前不可编辑。`);
    }
    const current = String(element.value ?? '');
    if (current === value) return `${label}已是目标值，回读一致，未重复输入。`;
    if (current.trim() !== '') {
      throw new Error(`${label}已有不同内容「${current.slice(0, 100)}」，为避免覆盖，停止填写。`);
    }

    await cdpClickElement(element, `${label}输入框`);
    await waitUntil(() => document.activeElement === getElement(), `${label}输入框获得焦点`, 2500, 80);
    await cdpInsertText(value, `${label}输入`);
    await waitUntil(() => getElement().isConnected && String(getElement().value ?? '') === value, `${label}回读`, 7000, 100);
    await pagePause(350, 650);
    return `${label}已通过 CDP 输入并回读：${value}`;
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
    if (existing === description) return `Description 已与目标文本完全一致（${description.length} 字符），未重复输入。`;
    if (existing !== '') {
      throw new Error(`Description 已有非空内容（${existing.length} 字符），且与目标 JSON 不一致。为避免覆盖，停止填写。`);
    }

    await cdpClickElement(editor, 'Description 编辑器');
    await waitUntil(() => document.activeElement === editor, 'Description 编辑器获得焦点', 2500, 80);
    await cdpInsertText(description, 'Description 完整文本输入');
    await waitUntil(() => editor.isConnected && readLexicalText(editor) === description, 'Description 完整文本回读', 15000, 120);
    if (visiblePlaceholder(editor)) throw new Error('Description 文本已出现，但编辑器占位提示仍可见。');

    const expectedNode = editor;
    await pagePause(650, 950);
    const stableEditor = one([...document.querySelectorAll(
      '[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]'
    )], 'Lexical Description 编辑器（稳定性检查）');
    if (stableEditor !== expectedNode || !stableEditor.isConnected) {
      throw new Error('Description 写入后编辑器节点被替换或卸载，稳定性检查失败。');
    }
    const finalText = readLexicalText(stableEditor);
    if (finalText !== description) {
      throw new Error(`Description 稳定性回读不一致：预期 ${description.length} 字符，实际 ${finalText.length} 字符。`);
    }
    return `Description 已通过 CDP 完整文本输入、逐字回读和稳定性检查（${description.length} 字符）。`;
  }

  function buildConfig(productRange, languageCode) {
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
      ccss = 'K.CC.B.4';
    } else if (start >= 21 && end <= 99) {
      grades = ['1st Grade', '2nd Grade', '3rd Grade'];
      ccss = '2.NBT.B.5';
    } else {
      throw new Error(`当前正式商品没有配置年级规则：${productRange}`);
    }

    const tags = ['Activities', 'Centers', 'Homeschool', 'Printables', 'Worksheets'];
    const lang = String(languageCode ?? '').trim().toLowerCase();
    if (lang === 'es') tags.push('En español');
    if (lang === 'fr') tags.push('En français');

    return {
      grades,
      pageCount: (end - start + 1) * 20,
      price: '6.00',
      taxCode: 'Other Digital Goods - No Physical Media',
      subjectAreas: ['Other (Math)', 'Numbers'],
      tags,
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
        await cdpClickElement(button, `Grade ${grade}`);
        await waitUntil(() => getButton().getAttribute('aria-checked') === 'true', `Grade ${grade} 勾选状态`);
        await pagePause(260, 480);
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

  function assertReactSelectState(selector, expectedLabels, maxCount, label) {
    const input = one([...document.querySelectorAll(selector)], label);
    const selected = getReactSelectLabels(input);
    const unexpected = selected.filter(value => !expectedLabels.includes(value));
    if (unexpected.length) throw new Error(`${label}已有非目标选项：${unexpected.join('、')}；为避免覆盖，停止填写。`);
    if (selected.length > maxCount) throw new Error(`${label}当前已选 ${selected.length} 项，超过上限 ${maxCount}。`);
    return selected;
  }

  function assertComboState(toggleSelector, expected, allowedInitialValues, label) {
    const toggle = one([...document.querySelectorAll(toggleSelector)], label);
    const current = comboText(toggle);
    if (current !== expected && !allowedInitialValues.includes(current)) {
      throw new Error(`${label}当前为「${current}」，不是空白默认值或目标值；为避免覆盖，停止填写。`);
    }
    return current;
  }

  async function cdpRequest(action, payload = {}) {
    let response;
    try {
      response = await chrome.runtime.sendMessage({
        type: `tpt:cdp:${action}`,
        payload
      });
    } catch (error) {
      throw new Error(`CDP ${action} 请求失败：${error?.message || String(error)}`);
    }
    if (!response?.ok) {
      throw new Error(response?.error || `CDP ${action} 未返回成功结果。`);
    }
    return response.result;
  }

  async function cdpClickElement(element, label) {
    if (!element || !isVisible(element)) throw new Error(`${label}不存在或不可见，未点击。`);
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    await sleep(100);
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) throw new Error(`${label}没有有效点击区域。`);
    const x = Math.max(1, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
    const y = Math.max(1, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
    await cdpRequest('mouseClick', { x, y, label });
    await pagePause(180, 340);
  }

  async function cdpInsertText(text, label) {
    await cdpRequest('insertText', { text: String(text), label });
    await pagePause(240, 440);
  }

  async function cdpClearFocusedInput(label) {
    await cdpRequest('clearInput', { label });
    await pagePause(180, 320);
  }

  function getReactSelectListbox(input) {
    const listId = input.getAttribute('aria-controls');
    return listId ? document.getElementById(listId) : null;
  }

  async function focusReactSelectSearch(getInput, label) {
    let input = getInput();
    if (document.activeElement !== input) {
      const target = input.closest('.Select__input-container');
      if (!target || !isVisible(target)) {
        throw new Error(`${label}找不到可见的搜索输入区域。`);
      }
      await cdpClickElement(target, `${label}搜索输入区域`);
      await waitUntil(() => document.activeElement === getInput(), `${label}搜索框获得焦点`, 3000, 80);
    }
    input = getInput();
    return input;
  }

  async function openReactSelectMenu(getInput, label) {
    let input = getInput();
    let listbox = getReactSelectListbox(input);
    if (input.getAttribute('aria-expanded') !== 'true' || !isVisible(listbox)) {
      const target = input.closest('.Select__input-container');
      if (!target || !isVisible(target)) {
        throw new Error(`${label}无法定位可见的 .Select__input-container。`);
      }
      await cdpClickElement(target, `${label}打开菜单`);
      await waitUntil(() => {
        input = getInput();
        listbox = getReactSelectListbox(input);
        return input.getAttribute('aria-expanded') === 'true' && isVisible(listbox);
      }, `${label}菜单打开（CDP 真实鼠标）`, 4000, 100);
    }
    await focusReactSelectSearch(getInput, label);
  }

  async function closeReactSelectMenu(getInput, label) {
    let input = getInput();
    let listbox = getReactSelectListbox(input);
    if (input.getAttribute('aria-expanded') !== 'true' && !isVisible(listbox)) return;

    // Use a real browser click outside the React Select, on the still-empty
    // product title field. No text is entered and no product data is changed.
    const titleInput = one([...document.querySelectorAll('#ItemName')], 'Title（用于关闭下拉菜单）');
    await cdpClickElement(titleInput, `${label}外部关闭点击`);
    await waitUntil(() => {
      input = getInput();
      listbox = getReactSelectListbox(input);
      return input.getAttribute('aria-expanded') !== 'true' && !isVisible(listbox);
    }, `${label}菜单关闭（CDP 真实外部点击）`, 4000, 100);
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

      await openReactSelectMenu(getInput, label);
      input = await focusReactSelectSearch(getInput, label);
      if (input.value) {
        await cdpClearFocusedInput(`${label}清空搜索词`);
        await waitUntil(() => getInput().value === '', `${label}搜索词清空回读`, 2000, 80);
      }

      await cdpInsertText(expected, `${label}搜索「${expected}」`);
      const option = await waitUntil(
        () => getSelectOption(getInput(), expected),
        `${label}精确选项「${expected}」`,
        5000,
        100
      );
      await cdpClickElement(option, `${label}选择「${expected}」`);
      await waitUntil(
        () => getReactSelectLabels(getInput()).includes(expected),
        `${label}已选标签「${expected}」回读`,
        5000,
        100
      );
      await pagePause(300, 520);

      // react-select usually clears its search value after a multi-value is
      // selected. If this TPT variant retains it, clear it using real keys.
      input = getInput();
      if (input.value) {
        await focusReactSelectSearch(getInput, label);
        await cdpClearFocusedInput(`${label}选择后清空搜索词`);
        await waitUntil(() => getInput().value === '', `${label}选择后搜索词清空回读`, 2000, 80);
      }
    }

    await closeReactSelectMenu(getInput, label);
    const finalLabels = getReactSelectLabels(getInput());
    const missing = expectedLabels.filter(value => !finalLabels.includes(value));
    const extras = finalLabels.filter(value => !expectedLabels.includes(value));
    if (missing.length || extras.length || finalLabels.length !== expectedLabels.length) {
      throw new Error(`${label}最终回读不一致；缺少：${missing.join('、') || '无'}；额外：${extras.join('、') || '无'}；实际：${finalLabels.join('、')}`);
    }
    return `${label}已逐项选择并回读：${finalLabels.join('、')}`;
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

    await cdpClickElement(toggle, `${label}打开下拉菜单`);
    const menuId = toggle.getAttribute('aria-controls');
    const menu = await waitUntil(() => {
      const candidate = menuId ? document.getElementById(menuId) : null;
      return candidate && isVisible(candidate) ? candidate : null;
    }, `${label}选项列表`, 7000, 120);
    const visibleOptions = [...menu.querySelectorAll('[role="option"]')].filter(el =>
      isVisible(el) && el.getAttribute('aria-disabled') !== 'true'
    );
    const matches = visibleOptions.filter(el => exactText(el) === expected);
    if (matches.length !== 1) {
      const available = visibleOptions.map(exactText).filter(Boolean).join(' / ') || '未读取到可见选项';
      throw new Error(`${label}选项「${expected}」定位到 ${matches.length} 个候选。当前可见选项：${available}`);
    }

    await cdpClickElement(matches[0], `${label}选择「${expected}」`);
    await waitUntil(() => {
      toggle = getToggle();
      return comboText(toggle) === expected && toggle.getAttribute('aria-expanded') !== 'true';
    }, `${label}选择回读`, 7000, 120);
    await pagePause(350, 650);
    return `${label}已通过 CDP 选择并回读：${expected}`;
  }

  async function openCcssDialog() {
    const section = one([...document.querySelectorAll('#education-standards-3054')], 'CCSS 区域');
    const opener = exactButton(section, 'Select CCSS');
    await cdpClickElement(opener, 'Select CCSS');
    const dialog = await waitUntil(() => {
      const candidate = document.querySelector('.DialogModal__content[role="dialog"][aria-modal="true"]');
      return candidate && isVisible(candidate) && exactText(candidate).includes('Select Common Core State Standards') ? candidate : null;
    }, 'CCSS 弹窗', 7000, 120);
    return { section, dialog };
  }

  async function selectCcssNativeDropdown(dialog, selector, expectedValue, expectedLabel, label) {
    const getSelect = () => one([...dialog.querySelectorAll(selector)], label);
    let select = getSelect();
    if (!(select instanceof HTMLSelectElement)) throw new Error(`${label}不是原生下拉框，停止 CCSS 操作。`);
    if (!isVisible(select) || select.disabled) throw new Error(`${label}不可见或不可用。`);

    const options = [...select.options].map((option, index) => ({
      index,
      value: String(option.value),
      label: norm(option.textContent)
    }));
    const matches = options.filter(option => option.value === String(expectedValue) && option.label === expectedLabel);
    if (matches.length !== 1) {
      throw new Error(`${label}目标选项不唯一：${expectedLabel} / ${expectedValue}；实际选项：${options.map(o => `${o.label}=${o.value}`).join(' | ')}`);
    }
    const target = matches[0];
    if (String(select.value) !== String(expectedValue)) {
      select.scrollIntoView({ block: 'center', inline: 'center' });
      await pagePause(180, 300);
      const rect = select.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) throw new Error(`${label}没有有效点击区域。`);
      const x = Math.max(1, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
      const y = Math.max(1, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
      await cdpRequest('selectNativeOption', { x, y, optionIndex: target.index, label });
      await waitUntil(() => getSelect().value === String(expectedValue), `${label}选中回读「${expectedLabel}」`, 5000, 100);
      await pagePause(260, 440);
    }
    select = getSelect();
    if (String(select.value) !== String(expectedValue)) {
      throw new Error(`${label}最终回读不一致：预期 ${expectedValue}，实际 ${select.value}。`);
    }
    return `${label}已选择并回读：${expectedLabel}`;
  }

  async function findVisibleCcssRow(dialog, code) {
    const rows = [...dialog.querySelectorAll('[data-testid="standard-row"]')].filter(el =>
      isVisible(el) && norm(el.querySelector('.EducationStandardsTerminalRow__labelTitle')?.textContent) === code
    );
    if (rows.length > 1) throw new Error(`CCSS 标准 ${code} 在当前列表中出现 ${rows.length} 次，无法安全定位。`);
    return rows[0] || null;
  }

  async function locateCcssStandard(dialog, code) {
    const mathTab = one([...dialog.querySelectorAll('[role="tab"]')].filter(el => isVisible(el) && exactText(el) === 'Math'), 'CCSS Math 标签');
    if (mathTab.getAttribute('aria-selected') !== 'true') {
      await cdpClickElement(mathTab, 'CCSS Math 标签');
      await waitUntil(() => mathTab.getAttribute('aria-selected') === 'true', 'CCSS Math 标签选中状态', 4000, 100);
    }
    await pagePause(250, 420);

    // Kindergarten's K.CC.B.4 is already visible in the Math standards list on
    // the observed TPT page. Use that exact row directly and do not touch either
    // filter dropdown. If the page no longer exposes it, stop rather than guess.
    let row = await waitUntil(() => findVisibleCcssRow(dialog, code), `Math 列表中的 CCSS 标准 ${code}`, 2200, 120).catch(() => null);
    if (!row && code === 'K.CC.B.4') {
      throw new Error('已切换到 Math，但当前列表未直接显示 K.CC.B.4；按本次测试规则，不自动更改年级/分类下拉框。请先检查弹窗默认筛选状态。');
    }

    let filterResults = ['Math 标签已选中'];
    if (!row && code === '2.NBT.B.5') {
      // The Grade 2 standard is filtered by the verified native dropdown values.
      await waitUntil(() => dialog.querySelector('#ccssGradeSelect') instanceof HTMLSelectElement &&
        dialog.querySelector('#ccssAreaSelect') instanceof HTMLSelectElement, 'CCSS 年级与分类下拉框', 5000, 100);
      const gradeResult = await selectCcssNativeDropdown(
        dialog, '#ccssGradeSelect', '2', '2', 'CCSS 年级下拉框'
      );
      await pagePause(320, 520);
      const categoryResult = await selectCcssNativeDropdown(
        dialog, '#ccssAreaSelect', '3007', 'Number and Operations in Base Ten', 'CCSS 标准分类下拉框'
      );
      await pagePause(360, 560);
      filterResults = [gradeResult, categoryResult];
      row = await waitUntil(() => findVisibleCcssRow(dialog, code), `CCSS 标准 ${code}（年级 2 + Number and Operations in Base Ten）`, 8000, 140);
    }

    if (!row) throw new Error(`当前 CCSS Math 列表未找到标准 ${code}。`);
    const checkbox = one([...row.querySelectorAll('input[type="checkbox"]')], `CCSS ${code} 复选框`);
    return { row, checkbox, filterResults };
  }

  async function closeCcssDialog(dialog, label = 'CCSS 弹窗 Done') {
    const done = exactButton(dialog, 'Done');
    await cdpClickElement(done, label);
    await waitUntil(() => !document.querySelector('.DialogModal__content[role="dialog"][aria-modal="true"]'), 'CCSS 弹窗关闭', 5000, 100);
  }

  async function ensureCcss(code) {
    if (!code) return '该商品不配置 CCSS，保持空白。';
    const section = one([...document.querySelectorAll('#education-standards-3054')], 'CCSS 区域');
    let currentlyVisible = exactText(section).includes(code);
    if (!currentlyVisible) {
      const { dialog } = await openCcssDialog();
      const { checkbox } = await locateCcssStandard(dialog, code);
      if (!checkbox.checked) {
        const checkboxLabel = checkbox.id ? dialog.querySelector(`label[for="${CSS.escape(checkbox.id)}"]`) : null;
        const clickTarget = checkboxLabel && isVisible(checkboxLabel) ? checkboxLabel : checkbox;
        await cdpClickElement(clickTarget, `CCSS ${code} 复选框`);
        await waitUntil(() => checkbox.isConnected && checkbox.checked, `CCSS ${code} 勾选状态`, 4000, 100);
      }
      if (!checkbox.checked) throw new Error(`CCSS ${code} 勾选后回读失败。`);
      await closeCcssDialog(dialog, 'CCSS 弹窗 Done');
    }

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
    const config = buildConfig(range, payload.languageCode);
    const completed = [];
    const add = value => { completed.push(value); };
    const status = getPageStatus();
    if (!status.requiredPresent) {
      const missing = Object.entries(status.fields).filter(([key, value]) =>
        ['title', 'description', 'price', 'taxCode', 'grades', 'subjectArea', 'tags', 'format', 'ccssSection', 'teachingDuration', 'pageCount', 'answerKey'].includes(key) && !value.present
      ).map(([key]) => key);
      throw new Error(`页面缺少必要字段：${missing.join('、')}`);
    }

    add(verifyUntouchedDefaults());

    // Preflight current values before the first mutation. Empty or already-correct values are safe.
    const titleEl = one([...document.querySelectorAll('#ItemName')], 'Title');
    if (titleEl.value.trim() && titleEl.value.trim() !== title) throw new Error('Title 已有不同内容；为避免覆盖，停止填写。');
    const descriptionEditor = one([...document.querySelectorAll('[data-testid="description-editor-frame"] [contenteditable="true"][role="textbox"][data-lexical-editor="true"]')], 'Lexical Description 编辑器');
    const currentDescription = readLexicalText(descriptionEditor);
    if (currentDescription && currentDescription !== description) throw new Error('Description 已有不同内容；为避免覆盖，停止填写。');

    const priceEl = one([...document.querySelectorAll('#item-price')], 'Price');
    if (priceEl.value.trim() && priceEl.value.trim() !== config.price) throw new Error('Price 已有不同内容；为避免覆盖，停止填写。');
    const pagesEl = one([...document.querySelectorAll('#numberOfPagesOrSlides')], 'Number of Pages or Slides');
    if (pagesEl.value.trim() && pagesEl.value.trim() !== String(config.pageCount)) throw new Error('Number of Pages or Slides 已有不同内容；为避免覆盖，停止填写。');

    assertReactSelectState('#subject-areas', config.subjectAreas, 3, 'Subject Area');
    assertReactSelectState('#tags', config.tags, 6, 'Tags');
    assertReactSelectState('#formats', config.formats, 3, 'Format');
    assertComboState('#taxCode-toggle-button', config.taxCode, ['Select a tax code'], 'Tax Code');
    assertComboState('#teachingDuration-toggle-button', config.teachingDuration, ['N/A'], 'Teaching Duration');
    assertComboState('#answerKey-toggle-button', config.answerKey, ['N/A'], 'Answer Key');

    const gradeButtons = [...document.querySelectorAll('button[role="checkbox"][id^="data.Grade.Grade-checkbox_"]')];
    if (gradeButtons.length < 17) throw new Error(`Grade 复选框数量异常：找到 ${gradeButtons.length} 个，预期至少 17 个。`);
    const currentGrades = gradeButtons.filter(button => button.getAttribute('aria-checked') === 'true')
      .map(button => button.getAttribute('aria-label') || exactText(button));
    const unexpectedGrades = currentGrades.filter(grade => !config.grades.includes(grade));
    if (unexpectedGrades.length) throw new Error(`Grade 已有非目标选项：${unexpectedGrades.join('、')}；为避免覆盖，停止填写。`);

    let activeStep = 'CDP 调试会话';
    let debuggerAttached = false;
    const runStep = async (label, work) => {
      activeStep = label;
      const result = await work();
      add(result);
      // Let the form settle between completed fields before the next interaction.
      await pagePause(420, 760);
      return result;
    };

    try {
      await cdpRequest('attach');
      debuggerAttached = true;
      add('CDP 调试会话已建立。');

      await runStep('Subject Area', () => ensureReactMultiSelect('#subject-areas', config.subjectAreas, 3, 'Subject Area'));
      await runStep('Tags', () => ensureReactMultiSelect('#tags', config.tags, 6, 'Tags'));
      await runStep('Format', () => ensureReactMultiSelect('#formats', config.formats, 3, 'Format'));
      await runStep('Tax Code', () => ensureCustomCombo('#taxCode-toggle-button', config.taxCode, ['Select a tax code'], 'Tax Code'));
      await runStep('Grade', () => ensureGrades(config.grades));
      await runStep('Teaching Duration', () => ensureCustomCombo('#teachingDuration-toggle-button', config.teachingDuration, ['N/A'], 'Teaching Duration'));
      await runStep('Number of Pages or Slides', () => ensureTextInput('#numberOfPagesOrSlides', String(config.pageCount), 'Number of Pages or Slides'));
      await runStep('Answer Key', () => ensureCustomCombo('#answerKey-toggle-button', config.answerKey, ['N/A'], 'Answer Key'));
      await runStep('CCSS', () => ensureCcss(config.ccss));
      await runStep('Title', () => ensureTextInput('#ItemName', title, 'Title'));
      await runStep('Price', () => ensureTextInput('#item-price', config.price, 'Price'));
      await runStep('Description', () => pasteLexicalDescription(description));

      add(verifyUntouchedDefaults());
      await cdpRequest('detach');
      debuggerAttached = false;
      add('CDP 调试会话已正常关闭。');
    } catch (error) {
      error.tptCompleted = completed.slice();
      error.tptFailedStep = activeStep;
      throw error;
    } finally {
      if (debuggerAttached) {
        try {
          await cdpRequest('detach');
        } catch (detachError) {
          console.error('[TPT] CDP detach failed:', detachError);
        }
      }
    }

    return {
      success: true,
      listingId,
      productRange: range,
      completed,
      message: '单商品完整表单填写测试完成；没有上传文件、没有点击 Submit、没有修改 CSV。'
    };
  }

  const UPLOAD_INPUTS = {
    resource_zip: { selector: '#ItemDigitalProduct', label: '商品 ZIP' }
  };

  function fileMeta(file) {
    return {
      name: String(file?.name ?? ''),
      size: Number(file?.size ?? 0),
      lastModified: Number(file?.lastModified ?? 0),
      type: String(file?.type ?? '')
    };
  }

  function uploadContextSnapshot(input) {
    const levels = [];
    let node = input;
    for (let depth = 0; depth < 5 && node; depth++, node = node.parentElement) {
      const text = normText(node.innerText || node.textContent || '').slice(0, 900);
      if (text || depth === 0) {
        levels.push({
          depth,
          tag: node.tagName,
          id: node.id || '',
          className: typeof node.className === 'string' ? node.className.slice(0, 180) : '',
          text
        });
      }
    }
    return levels;
  }

  async function uploadOneZipForTest(payload) {
    if (!NEW_PRODUCT_PATH.test(location.pathname)) {
      throw new Error(`当前页面不是 TPT 新建商品表单：${location.href}`);
    }
    if (!payload || payload.assetKey !== 'resource_zip') throw new Error('本测试只允许上传 resource_zip。');
    const listingId = norm(payload.listingId);
    const filePath = String(payload.filePath ?? '').trim();
    const expected = payload.expected || {};
    if (!listingId) throw new Error('缺少 listing_id，停止 ZIP 上传测试。');
    if (!/^[A-Za-z]:[\\/]/.test(filePath) || /(^|[\\/])\.\.([\\/]|$)/.test(filePath)) {
      throw new Error('CSV 中的 ZIP 路径不是有效 Windows 绝对路径，或包含 ..；未触碰文件输入框。');
    }
    if (!expected.name || !Number.isSafeInteger(Number(expected.size)) || Number(expected.size) <= 0) {
      throw new Error('缺少 ZIP 文件名或有效文件大小，停止上传测试。');
    }

    const spec = UPLOAD_INPUTS.resource_zip;
    const getInput = () => one([...document.querySelectorAll(spec.selector)], spec.label);
    let input = getInput();
    if (!(input instanceof HTMLInputElement) || input.type !== 'file') {
      throw new Error(`${spec.label}目标不是 file input；停止。`);
    }
    if (input.disabled) throw new Error(`${spec.label}当前不可用；停止。`);

    if (input.files?.length) {
      const current = fileMeta(input.files[0]);
      if (current.name === expected.name && current.size === Number(expected.size)) {
        let snapshot = [];
        try { snapshot = uploadContextSnapshot(input); } catch (error) {
          console.warn('[TPT] ZIP input snapshot unavailable:', error);
        }
        return {
          success: true,
          alreadySelected: true,
          listingId,
          file: current,
          events: [],
          snapshot,
          message: `文件框中已经是目标 ZIP（${current.name}，${current.size} bytes）；为避免重复触发上传，本次没有再次设置文件。`
        };
      }
      throw new Error(`ZIP 文件框已有其他文件（${current.name}，${current.size} bytes）；为避免覆盖或重复上传，停止。`);
    }

    let attached = false;
    const observedEvents = [];
    const observeFileEvent = event => {
      observedEvents.push({
        type: event.type,
        isTrusted: event.isTrusted,
        fileCount: event.target instanceof HTMLInputElement ? (event.target.files?.length || 0) : 0
      });
    };
    input.addEventListener('input', observeFileEvent, { once: true });
    input.addEventListener('change', observeFileEvent, { once: true });
    try {
      await cdpRequest('attach');
      attached = true;
      const setResult = await cdpRequest('setFileInputFiles', { selector: spec.selector, filePath });
      if (!setResult?.selected || setResult.selector !== spec.selector || setResult.fileName !== String(expected.name)) {
        throw new Error('CDP 没有返回与目标 ZIP 一致的文件设置确认；请检查页面后停止，不要重试。');
      }

      input = await waitUntil(() => {
        const currentInput = getInput();
        return currentInput.files?.length === 1 ? currentInput : null;
      }, `${spec.label}接收文件`, 8000, 100);
      await waitUntil(() => observedEvents.some(item => item.type === 'change'), `${spec.label} change 事件`, 3500, 80);

      const actual = fileMeta(input.files[0]);
      if (actual.name !== String(expected.name) || actual.size !== Number(expected.size)) {
        throw new Error(`文件框回读与预检文件不一致：预期 ${expected.name} / ${expected.size} bytes；实际 ${actual.name} / ${actual.size} bytes。文件可能已被设置，请先检查页面，不要重复操作。`);
      }
      if (Number(expected.lastModified) > 0 && actual.lastModified > 0 &&
          Math.abs(actual.lastModified - Number(expected.lastModified)) > 2000) {
        throw new Error(`文件修改时间不一致：预检 ${expected.lastModified}，浏览器 ${actual.lastModified}。文件可能已被设置，请先检查页面，不要重复操作。`);
      }

      await pagePause(350, 550);
      let snapshot = [];
      try { snapshot = uploadContextSnapshot(getInput()); } catch (error) {
        console.warn('[TPT] ZIP input snapshot unavailable after selection:', error);
      }
      return {
        success: true,
        alreadySelected: false,
        listingId,
        file: actual,
        events: observedEvents,
        snapshot,
        message: `Chrome 已将目标 ZIP 设置到 TPT 文件框并回读核对：${actual.name}（${actual.size} bytes）。已观察到 change 事件（${observedEvents.map(item => item.type).join('、')}）；这表示页面上传处理已被触发，但服务器端上传完成仍须以 TPT 页面状态为准。`
      };
    } finally {
      if (attached) {
        try { await cdpRequest('detach'); }
        catch (error) { console.error('[TPT] ZIP upload test CDP detach failed:', error); }
      }
    }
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

    if (message?.type === 'tpt:upload-one-asset') {
      uploadOneZipForTest(message.payload).then(result => {
        sendResponse({ ok: true, result });
      }).catch(error => {
        sendResponse({ ok: false, error: error?.message || String(error), partial: message.payload?.listingId || null });
      });
      return true;
    }

    if (message?.type === 'tpt:fill-single-listing') {
      fillSingleListing(message.payload).then(result => {
        sendResponse({ ok: true, result });
      }).catch(error => {
        sendResponse({ ok: false, error: error?.message || String(error), partial: message.payload?.listingId || null, completed: error?.tptCompleted || [], failedStep: error?.tptFailedStep || null });
      });
      return true;
    }
    return false;
  });
})();
