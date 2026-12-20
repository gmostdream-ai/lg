import { parseCSV, rowsToRecords, validateTptHeaders, safeText } from './modules/csv_manager.js';
import { verifyCsvInSelectedRoot } from './modules/asset_resolver.js';
import { classifyCsvRecords, preflightRecord } from './modules/preflight.js';

const $ = id => document.getElementById(id);
const state = {
  csvHandle: null,
  rootHandle: null,
  headers: [],
  records: [],
  classified: null,
  results: [],
  reportText: '',
  logs: [],
  pageStatus: null,
  filling: false
};

function log(message) {
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  state.logs.push(`[${stamp}] ${message}`);
  if (state.logs.length > 700) state.logs = state.logs.slice(-700);
  $('logBox').textContent = state.logs.join('\n');
  $('logBox').scrollTop = $('logBox').scrollHeight;
}

function updateButtons() {
  const hasCsv = !!state.csvHandle && state.records.length > 0;
  const hasRoot = !!state.rootHandle;
  $('pageCheckBtn').disabled = false;
  $('preflightBtn').disabled = !(hasCsv && hasRoot);
  $('copyReportBtn').disabled = !state.reportText;
  const selected = getSelectedResult();
  const pageReady = !!state.pageStatus?.isExpectedPage && !!state.pageStatus?.requiredPresent;
  $('fillFormBtn').disabled = state.filling || !pageReady || !selected?.ok;
  $('testListingSelect').disabled = !state.results.some(item => item.ok) || state.filling;
}

function showSummary(text) {
  $('summary').textContent = text;
}

function renderQueue(results) {
  const root = $('queueList');
  root.replaceChildren();
  $('queueCount').textContent = `${results.length} 条`;

  if (!results.length) {
    root.className = 'queue-list empty';
    root.textContent = '当前没有符合条件的待发布商品';
    return;
  }

  root.className = 'queue-list';
  const fragment = document.createDocumentFragment();

  for (const result of results) {
    const record = result.record;
    const card = document.createElement('article');
    card.className = `item ${result.ok ? 'ok' : 'bad'}`;

    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = `${result.ok ? '✓' : '✕'} ${record.listing_id} · ${record.language_name}`;

    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = `${record.product_range} | ${result.metadata?.title || '标题未读取'} | ${result.ok ? '素材和元数据检查通过' : `${result.errors.length} 项错误`}`;

    const detail = document.createElement('div');
    detail.className = `item-detail ${result.ok ? '' : 'error'}`;
    const parts = [];
    if (result.settings) {
      parts.push(`页数：${result.settings.pageCount} · 年级：${result.settings.grades.join(' / ')}`);
    }
    if (result.assets?.files) {
      const files = result.assets.files;
      parts.push(`ZIP ${(files.resource_zip.size / 1024 / 1024).toFixed(2)}MB · Preview ${(files.preview_image.size / 1024 / 1024).toFixed(2)}MB · 主图 4 张`);
    }
    if (result.errors.length) parts.push(...result.errors.map((error, index) => `${index + 1}. ${error}`));
    if (result.warnings.length) parts.push(...result.warnings.map(warning => `提示：${warning}`));
    detail.textContent = parts.join('\n');

    card.append(title, meta, detail);
    fragment.append(card);
  }

  root.append(fragment);
}

function buildReport(results) {
  const good = results.filter(item => item.ok).length;
  const bad = results.length - good;
  const lines = [
    'TPT 商品本地预检报告',
    `时间：${new Date().toLocaleString('zh-CN')}`,
    `预检总数：${results.length}`,
    `通过：${good}`,
    `失败：${bad}`,
    ''
  ];

  for (const item of results) {
    const r = item.record;
    lines.push(`${item.ok ? '[通过]' : '[失败]'} ${r.listing_id} | ${r.product_range} | ${r.language_name}`);
    if (item.metadata) lines.push(`标题：${item.metadata.title}`);
    if (item.settings) lines.push(`页数：${item.settings.pageCount}；Grade：${item.settings.grades.join(', ')}`);
    for (const error of item.errors) lines.push(`错误：${error}`);
    for (const warning of item.warnings) lines.push(`提示：${warning}`);
    lines.push('');
  }
  return lines.join('\n');
}

async function readSelectedCsv(handle) {
  const file = await handle.getFile();
  const raw = await file.text();
  const matrix = parseCSV(raw);
  const { headers, records } = rowsToRecords(matrix);
  validateTptHeaders(headers);

  if (records.length !== 80) {
    log(`⚠️ CSV 当前有 ${records.length} 条记录；预期为 80 条（8 条历史 + 72 条待发布）。`);
  }

  const listingIds = records.map(row => safeText(row.listing_id)).filter(Boolean);
  if (new Set(listingIds).size !== listingIds.length) {
    throw new Error('CSV 中 listing_id 存在重复记录，未载入任务。');
  }

  state.headers = headers;
  state.records = records;
  state.classified = classifyCsvRecords(records);
  $('csvInfo').textContent = `已读取：${file.name} · ${records.length} 条记录 · ${headers.length} 列`;
  log(`CSV 已读取：${records.length} 条；正式待发布 ${state.classified.candidates.length} 条；历史商品 ${state.classified.historical.length} 条。`);
  updateButtons();
}

async function chooseCsv() {
  try {
    const [handle] = await window.showOpenFilePicker({
      multiple: false,
      types: [{ description: 'TPT 商品清单 CSV', accept: { 'text/csv': ['.csv'] } }]
    });
    if (!handle) return;
    state.csvHandle = handle;
    state.records = [];
    state.headers = [];
    state.classified = null;
    state.results = [];
    state.reportText = '';
    state.rootHandle = null;
    state.pageStatus = null;
    $('dirInfo').textContent = '尚未授权目录';
    $('testListingSelect').replaceChildren(new Option('请先完成本地预检', ''));
    $('testListingInfo').textContent = '尚未选择测试商品';
    $('fillFormInfo').textContent = '等待页面识别与商品选择';
    updateButtons();
    await readSelectedCsv(handle);
    renderQueue([]);
    showSummary('CSV 已载入。下一步授权商品素材总目录。');
  } catch (error) {
    if (error.name !== 'AbortError') {
      log(`❌ 选择或读取 CSV 失败：${error.message}`);
      showSummary(`CSV 读取失败：${error.message}`);
      state.csvHandle = null;
      state.records = [];
      state.headers = [];
      state.classified = null;
      state.rootHandle = null;
      state.pageStatus = null;
      updateButtons();
    }
  }
}

async function chooseRootDirectory() {
  if (!state.csvHandle) {
    log('请先选择 TPT_products.csv。');
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'read' });
    await verifyCsvInSelectedRoot(state.csvHandle, handle);
    state.rootHandle = handle;
    $('dirInfo').textContent = `已授权：${handle.name}（已核对 CSV 为同一文件）`;
    log(`商品素材目录已授权并核对：${handle.name}`);
    showSummary('CSV 与本地根目录已配对，可以执行全部 72 条待发布商品的本地预检。');
    updateButtons();
  } catch (error) {
    if (error.name !== 'AbortError') {
      state.rootHandle = null;
      $('dirInfo').textContent = `目录未授权：${error.message}`;
      log(`❌ 商品目录授权失败：${error.message}`);
      updateButtons();
    }
  }
}

async function checkTptPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('没有找到当前活动标签页。');
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'tpt:get-page-status' });
    if (!response?.ok) throw new Error(response?.error || '页面脚本未返回有效结果。');

    const status = response.status;
    state.pageStatus = { ...status, tabId: tab.id };
    const found = Object.entries(status.fields).filter(([, value]) => value.present).map(([key]) => key);
    const missing = Object.entries(status.fields).filter(([, value]) => !value.present).map(([key]) => key);
    const message = status.isExpectedPage
      ? `新建商品页面已识别。\nDescription：${status.descriptionEditorType}\n已发现：${found.join('、')}\n未发现：${missing.join('、') || '无'}`
      : `当前不是预期的新建商品页面。\n请打开 https://www.teacherspayteachers.com/My-Products/New/Digital-Next\n当前地址：${status.url}`;
    $('pageInfo').textContent = message;
    if (!status.isExpectedPage) {
      log('当前活动页面不是 TPT 新建商品页面；不会执行表单填写。');
    } else if (!status.requiredPresent) {
      log(`TPT 页面识别成功，但缺少必要字段：${missing.join('、')}`);
    } else {
      log(`TPT 新建商品页面探测完成；${found.length} 类字段已发现；Description 类型：${status.descriptionEditorType}。`);
    }
    updateButtons();
  } catch (error) {
    state.pageStatus = null;
    $('pageInfo').textContent = `页面检查失败：${error.message}`;
    log(`❌ 页面检查失败：${error.message}`);
    updateButtons();
  }
}

function renderTestListingOptions() {
  const select = $('testListingSelect');
  const previous = select.value;
  select.replaceChildren(new Option('请选择一条商品进行表单测试', ''));
  const passed = state.results.filter(item => item.ok);
  for (const item of passed) {
    const record = item.record;
    const title = item.metadata?.title || '未读取标题';
    const option = new Option(`${record.listing_id} · ${record.language_name} · ${title.slice(0, 64)}`, record.listing_id);
    select.add(option);
  }
  if (passed.some(item => item.record.listing_id === previous)) select.value = previous;
  else if (passed.some(item => item.record.listing_id === '21-30_en')) select.value = '21-30_en';
  else if (passed.length) select.value = passed[0].record.listing_id;
  updateTestListingInfo();
}

function getSelectedResult() {
  const id = $('testListingSelect')?.value;
  return state.results.find(item => item.record.listing_id === id) || null;
}

function updateTestListingInfo() {
  const result = getSelectedResult();
  if (!result) {
    $('testListingInfo').textContent = '请选择一条已通过本地预检的商品。';
    updateButtons();
    return;
  }
  const settings = result.settings;
  const lines = [
    `商品：${result.record.listing_id} · ${result.record.language_name}`,
    `标题：${result.metadata.title}`,
    `价格：$${settings.price} · 页数：${settings.pageCount}`,
    `Grade：${settings.grades.join('、')}`,
    `Subject Area：${settings.subjectAreas.join('、')}`,
    `Tags：${settings.tags.join('、')}`,
    `Format：${settings.formats.join('、')}`,
    `Duration：${settings.teachingDuration} · Answer Key：${settings.answerKey}`,
    `Tax Code：${settings.taxCode}`,
    `CCSS：${settings.ccss || '不设置'}`
  ];
  $('testListingInfo').textContent = lines.join('\n');
  updateButtons();
}

async function runPreflight() {
  if (!state.csvHandle || !state.rootHandle) return;

  $('preflightBtn').disabled = true;
  state.results = [];
  state.reportText = '';
  renderQueue([]);
  $('testListingSelect').replaceChildren(new Option('正在执行预检……', ''));
  $('testListingInfo').textContent = '等待预检结果';
  showSummary('正在读取 JSON 并检查本地商品素材……');

  try {
    await verifyCsvInSelectedRoot(state.csvHandle, state.rootHandle);
    await readSelectedCsv(state.csvHandle);
    const classified = state.classified;
    const cache = new Map();
    const results = [];

    log(`开始预检：正式待发布 ${classified.candidates.length} 条；历史记录 ${classified.historical.length} 条将跳过。`);
    for (let index = 0; index < classified.candidates.length; index++) {
      const record = classified.candidates[index];
      log(`检查 ${index + 1}/${classified.candidates.length}：${record.listing_id}`);
      const result = await preflightRecord(record, state.rootHandle, cache);
      results.push(result);
      if (result.ok) {
        log(`✅ ${record.listing_id}：JSON、ZIP、Preview、四张主图均通过。`);
      } else {
        log(`❌ ${record.listing_id}：${result.errors.join('；')}`);
      }
      renderQueue(results);
      $('queueCount').textContent = `${results.length}/${classified.candidates.length} 条`;
    }

    state.results = results;
    state.reportText = buildReport(results);
    renderTestListingOptions();

    const passed = results.filter(item => item.ok).length;
    const failed = results.length - passed;
    const lines = [
      `正式待发布：${classified.candidates.length} 条`,
      `预检通过：${passed} 条`,
      `预检失败：${failed} 条`,
      `历史商品跳过：${classified.historical.length} 条`,
      `其他状态跳过：${classified.otherStatus.length} 条`,
      `素材状态非可上传：${classified.assetNotReady.length} 条`,
      '',
      '下一步可以选择一条通过预检的商品，进行单商品表单填写测试。',
      '该测试不会上传文件、点击 Submit 或修改 CSV。'
    ];
    showSummary(lines.join('\n'));
    log(`预检结束：${passed} 条通过，${failed} 条失败。CSV 没有被修改。`);
  } catch (error) {
    log(`❌ 预检过程停止：${error.message}`);
    showSummary(`预检失败：${error.message}`);
  } finally {
    updateButtons();
  }
}

async function fillSelectedListing() {
  if (state.filling) return;
  const result = getSelectedResult();
  if (!result?.ok) {
    log('请选择一条通过本地预检的商品。');
    return;
  }
  if (!state.pageStatus?.isExpectedPage || !state.pageStatus?.requiredPresent) {
    log('请先打开 TPT 新建商品页面，并点击「检查当前 TPT 页面」。');
    return;
  }

  state.filling = true;
  updateButtons();
  $('fillFormInfo').textContent = `正在填写 ${result.record.listing_id}；不会上传文件或提交商品。`;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || tab.id !== state.pageStatus.tabId) {
      throw new Error('当前活动标签页与刚才探测的 TPT 页面不同。请切回 TPT 页面并重新检查。');
    }

    const payload = {
      listingId: result.record.listing_id,
      productRange: result.record.product_range,
      languageCode: result.record.language_code,
      languageName: result.record.language_name,
      title: result.metadata.title,
      description: result.metadata.description
    };

    log(`开始单商品表单测试：${payload.listingId}；Description ${payload.description.length} 字符。`);
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: 'tpt:fill-single-listing',
      payload
    });
    if (!response?.ok) {
      const partialNote = response?.partial
        ? ' 页面可能已完成部分字段；请查看表单和日志。不要直接重复执行；如 Description 留下测试文本，请刷新空白商品页面后再试。'
        : '';
      throw new Error(`${response?.error || '页面脚本未返回成功结果。'}${partialNote}`);
    }

    for (const item of response.result.completed || []) log(`✅ ${item}`);
    $('fillFormInfo').textContent = `${response.result.message}\n商品：${response.result.listingId}`;
    showSummary(`单商品表单填写测试完成：${response.result.listingId}\n已填写并回读各字段。\n没有上传文件、没有点击 Submit、没有修改 CSV。`);
    log(`✅ ${response.result.message}`);
  } catch (error) {
    $('fillFormInfo').textContent = `测试未完整通过：${error.message}`;
    log(`❌ 单商品表单测试停止：${error.message}`);
  } finally {
    state.filling = false;
    updateButtons();
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    log(`${label}已复制。`);
  } catch (error) {
    log(`❌ ${label}复制失败：${error.message}`);
  }
}

$('pickCsvBtn').addEventListener('click', chooseCsv);
$('pickDirBtn').addEventListener('click', chooseRootDirectory);
$('pageCheckBtn').addEventListener('click', checkTptPage);
$('preflightBtn').addEventListener('click', runPreflight);
$('testListingSelect').addEventListener('change', updateTestListingInfo);
$('fillFormBtn').addEventListener('click', fillSelectedListing);
$('copyReportBtn').addEventListener('click', () => copyText(state.reportText, '预检报告'));
$('copyLogBtn').addEventListener('click', () => copyText(state.logs.join('\n') || '暂无日志', '运行日志'));

updateButtons();
log('TPT 插件 v0.2.1 已就绪：支持 CSV / JSON / 素材预检和单商品表单填写测试；不会上传文件或提交商品。');
