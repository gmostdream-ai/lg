let csvFileHandle = null;
let dirHandle = null;
let csvHeaders = [];
let csvRows = [];
let csvHadBom = false;
let activeItem = null;
let activeQueue = [];
let composerUrl = null;
let batchCompleted = 0;
let batchBlocked = false;
let logHistory = [];
let running = false;
let pauseRequested = false;
let currentTabId = null;
let pendingConfirmation = null;

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Meta Reels 固定使用剪映封面 1080×1920 目录，不回退到其他 JPG。
const PREFERRED_META_COVER_DIR = '剪映封面1080x1920素材jpg'.toLowerCase();

function log(message) {
  const time = new Date().toTimeString().slice(0, 8);
  logHistory.push(`[${time}] ${message}`);
  if (logHistory.length > 1000) logHistory = logHistory.slice(-1000);
  $('logBox').textContent = logHistory.join('\n');
  $('logBox').scrollTop = $('logBox').scrollHeight;
}

function showManualConfirmation(item, reason) {
  pendingConfirmation = item;
  $('manualBox').classList.remove('hidden');
  $('manualText').textContent =
    `CSV 第 ${item.record._csvNum} 行：${item.record['tiktok本地标识']}\n` +
    `${item.record['meta排期']}\n${reason}\n\n` +
    '请先在 Meta Business Suite 的计划内容/日程本中核对 Facebook 与 Instagram 是否都已进入预约队列。只有确认成功后，才点击下面的确认按钮。未确认时不要重新提交。';
  renderControls();
}
function hideManualConfirmation() {
  pendingConfirmation = null;
  $('manualBox').classList.add('hidden');
  $('manualText').textContent = '';
}
async function copyLogs() {
  try {
    await navigator.clipboard.writeText(logHistory.join('\n') || '暂无日志');
    log('运行日志已复制');
  } catch (error) {
    log(`复制日志失败：${error.message}`);
  }
}

function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r' && next === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; }
    else if (ch === '\n' || ch === '\r') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(current => current.some(cell => cell.trim() !== ''));
}
function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function stringifyCSV() {
  const lines = [csvHeaders.map(csvCell).join(',')];
  for (const record of csvRows) {
    lines.push(csvHeaders.map(header => csvCell(record[header] ?? '')).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
function safeStr(value) {
  const text = String(value ?? '').trim();
  return text.toLowerCase() === 'nan' ? '' : text;
}

async function readCsv() {
  const file = await csvFileHandle.getFile();
  const raw = await file.text();
  csvHadBom = raw.charCodeAt(0) === 0xfeff;
  const matrix = parseCSV(raw);
  if (matrix.length < 2) throw new Error('CSV 至少需要表头和一行数据');
  csvHeaders = matrix[0].map(value => value.trim());
  const required = [
    's1渲染状态', '主题英文名', 'tiktok视频描述', '商品链接', 'tiktok本地标识',
    'meta排期', 'meta发布状态'
  ];
  const missing = required.filter(header => !csvHeaders.includes(header));
  if (missing.length) {
    throw new Error(`CSV 缺少必要列：${missing.join('、')}。请先运行 Meta 排期生成脚本，生成 meta排期 与 meta发布状态 两列。`);
  }
  csvRows = matrix.slice(1).map((columns, index) => {
    const record = { _rowIndex: index, _csvNum: index + 1 };
    csvHeaders.forEach((header, i) => { record[header] = columns[i] ?? ''; });
    return record;
  });
  $('csvInfo').textContent = `已加载：${file.name}（${csvRows.length} 条记录）`;
}

async function writeCsvBack(item) {
  if (!csvFileHandle) throw new Error('没有 CSV 文件句柄');
  let permission = 'granted';
  if (typeof csvFileHandle.queryPermission === 'function') {
    permission = await csvFileHandle.queryPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted' && typeof csvFileHandle.requestPermission === 'function') {
    permission = await csvFileHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') throw new Error('没有 CSV 写入权限；Meta 预约状态可能尚未写回。不要重新预约，请重新授权后只重试 CSV 写回。');

  const localId = safeStr(item?.record?.['tiktok本地标识']);
  if (!localId) throw new Error('当前记录缺少 tiktok本地标识，拒绝写回。');

  // Always merge into the newest on-disk CSV snapshot. Never serialize the
  // stale in-memory copy loaded when the batch was first prepared.
  const fileBefore = await csvFileHandle.getFile();
  const raw = await fileBefore.text();
  const hadBom = raw.charCodeAt(0) === 0xfeff;
  const matrix = parseCSV(raw);
  if (matrix.length < 2) throw new Error('最新 CSV 不包含有效数据行，拒绝写回。');
  const headers = matrix[0].map(value => value.trim());
  const idCol = headers.indexOf('tiktok本地标识');
  const statusCol = headers.indexOf('meta发布状态');
  if (idCol < 0 || statusCol < 0) throw new Error('最新 CSV 缺少 tiktok本地标识 或 meta发布状态 列。');

  const targetRows = [];
  const oldScheduledIds = new Set();
  for (let i = 1; i < matrix.length; i++) {
    const row = matrix[i];
    const rowId = safeStr(row[idCol]);
    if (rowId === localId) targetRows.push(i);
    if (safeStr(row[statusCol]) === '已排期' && rowId) oldScheduledIds.add(rowId);
  }
  if (targetRows.length !== 1) {
    throw new Error(`最新 CSV 中标识「${localId}」匹配到 ${targetRows.length} 行；必须唯一，拒绝写回。`);
  }

  // Detect an intervening external write before opening the writer. This does
  // not make two truly simultaneous extension writes atomic, so the two
  // plugins must still not save at exactly the same time.
  const fileCheck = await csvFileHandle.getFile();
  const rawCheck = await fileCheck.text();
  if (rawCheck !== raw || fileCheck.lastModified !== fileBefore.lastModified || fileCheck.size !== fileBefore.size) {
    throw new Error('CSV 在读取与写回之间被其他程序修改；为避免覆盖最新内容，本次停止。请重新检查 CSV 后再处理。');
  }

  matrix[targetRows[0]][statusCol] = '已排期';
  const lines = [headers.map(csvCell).join(',')];
  for (const row of matrix.slice(1)) {
    lines.push(headers.map((header, i) => csvCell(row[i] ?? '')).join(','));
  }
  const output = `${lines.join('\r\n')}\r\n`;
  const writable = await csvFileHandle.createWritable();
  try {
    await writable.write(hadBom ? `\uFEFF${output}` : output);
    await writable.close();
  } catch (error) {
    try { await writable.abort(); } catch {}
    throw error;
  }

  const saved = await csvFileHandle.getFile();
  const savedRaw = await saved.text();
  const savedMatrix = parseCSV(savedRaw);
  const savedHeaders = savedMatrix[0]?.map(value => value.trim()) || [];
  const savedIdCol = savedHeaders.indexOf('tiktok本地标识');
  const savedStatusCol = savedHeaders.indexOf('meta发布状态');
  if (savedIdCol < 0 || savedStatusCol < 0) throw new Error('CSV 写回后无法读取状态列。');
  const savedMatches = savedMatrix.slice(1).filter(row => safeStr(row[savedIdCol]) === localId);
  if (savedMatches.length !== 1 || safeStr(savedMatches[0][savedStatusCol]) !== '已排期') {
    throw new Error(`CSV 写回后未能确认「${localId}」状态为已排期。`);
  }
  const savedScheduledIds = new Set(savedMatrix.slice(1)
    .filter(row => safeStr(row[savedStatusCol]) === '已排期')
    .map(row => safeStr(row[savedIdCol])).filter(Boolean));
  const lost = [...oldScheduledIds].filter(id => !savedScheduledIds.has(id));
  if (lost.length) throw new Error(`CSV 写回后发现原有已排期记录减少：${lost.join('、')}。请立即停止后续任务并检查文件备份。`);

  // Refresh in-memory records from the exact bytes that were just saved.
  csvHadBom = savedRaw.charCodeAt(0) === 0xfeff;
  csvHeaders = savedHeaders;
  csvRows = savedMatrix.slice(1).map((columns, index) => {
    const record = { _rowIndex: index, _csvNum: index + 1 };
    csvHeaders.forEach((header, i) => { record[header] = columns[i] ?? ''; });
    return record;
  });
  item.record['meta发布状态'] = '已排期';
}
function parseSchedule(raw) {
  const value = safeStr(raw);
  const match = value.match(/^(?:(\d+)-)?(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
  if (!match) return null;
  const sequence = match[1] || '';
  const year = Number(match[2]), month = Number(match[3]), day = Number(match[4]);
  const hour = Number(match[5]), minute = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) return null;
  const localTarget = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (localTarget.getTime() <= Date.now()) return null;
  return {
    raw: value, sequence,
    date: `${match[2]}-${match[3]}-${match[4]}`,
    year, month, day, hour, minute,
    sortKey: localTarget.getTime()
  };
}

function getTargetSpec(record) {
  const tag = safeStr(record['tiktok本地标识']);
  const theme = safeStr(record['主题英文名']);
  const match = tag.match(/(\d+)$/);
  if (!match) throw new Error('tiktok本地标识末尾没有数字；不使用册数序号兜底');
  const number = match[1].padStart(2, '0');
  const folderMatch = tag.match(/^(\d+-[^（(]+)/);
  if (!folderMatch) throw new Error(`无法从 tiktok本地标识提取主题文件夹前缀：${tag}`);
  if (!theme) throw new Error('主题英文名为空');
  const baseName = `${theme}-${number}`;
  return {
    themePrefix: folderMatch[1].trim().toLowerCase(),
    videoName: `${baseName}-s1.mp4`.toLowerCase(),
    videoParent: baseName.toLowerCase(),
    coverName: `${number}.jpg`.toLowerCase(),
    localId: tag
  };
}

async function findThemeDir(root, prefixLower) {
  const matches = [];
  for await (const [name, entry] of root.entries()) {
    if (entry.kind === 'directory' && name.toLowerCase().startsWith(prefixLower)) matches.push(entry);
  }
  if (matches.length !== 1) {
    throw new Error(`主题目录前缀 ${prefixLower} 匹配到 ${matches.length} 个文件夹，无法唯一定位`);
  }
  return matches[0];
}
async function collectVideoMatches(handle, spec, parentName = '', path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const nextPath = path ? `${path}/${name}` : name;
    if (entry.kind === 'file' && name.toLowerCase() === spec.videoName &&
        parentName.toLowerCase() === spec.videoParent) {
      found.push({ path: nextPath, file: await entry.getFile() });
    } else if (entry.kind === 'directory') {
      found.push(...await collectVideoMatches(entry, spec, name, nextPath));
    }
  }
  return found;
}
async function collectPreferredCoverMatches(handle, targetName, path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const nextPath = path ? `${path}/${name}` : name;
    const underPreferredDirectory = nextPath.split(/[\\/]/)
      .some(part => part.toLowerCase() === PREFERRED_META_COVER_DIR);
    if (entry.kind === 'file' && underPreferredDirectory && name.toLowerCase() === targetName) {
      found.push({ path: nextPath, file: await entry.getFile() });
    } else if (entry.kind === 'directory') {
      found.push(...await collectPreferredCoverMatches(entry, targetName, nextPath));
    }
  }
  return found;
}

async function imageSize(file) {
  const bitmap = await createImageBitmap(file);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close?.();
  return size;
}
async function resolveAssets(record) {
  const spec = getTargetSpec(record);
  const themeDir = await findThemeDir(dirHandle, spec.themePrefix);
  const videos = await collectVideoMatches(themeDir, spec);
  if (videos.length !== 1) {
    throw new Error(`视频 ${spec.videoName} 在预期主题目录中匹配到 ${videos.length} 个文件，无法唯一确定`);
  }
  const videoFile = videos[0].file;
  if (!videoFile.size || !/\.mp4$/i.test(videoFile.name)) {
    throw new Error(`视频文件无效或不是 MP4：${videoFile.name}`);
  }

  // Meta Reels 固定使用剪映 1080×1920 封面目录；不扫描或回退到 TikTok 1080×1440 封面。
  const coverMatches = await collectPreferredCoverMatches(themeDir, spec.coverName);
  if (coverMatches.length !== 1) {
    const paths = coverMatches.map(item => item.path).join('；') || '未找到同名 JPG';
    throw new Error(
      `Meta Reels 只使用「剪映封面1080x1920素材jpg」目录；` +
      `其中 ${spec.coverName} 匹配到 ${coverMatches.length} 张，必须唯一。检查：${paths}`
    );
  }

  const selectedCover = coverMatches[0];
  if (!/\.jpe?g$/i.test(selectedCover.file.name) ||
      (selectedCover.file.type && !/^image\/(jpeg|jpg)$/i.test(selectedCover.file.type))) {
    throw new Error(`固定 1080×1920 封面不是有效 JPG：${selectedCover.path}`);
  }
  let coverDimensions;
  try {
    coverDimensions = await imageSize(selectedCover.file);
  } catch (error) {
    throw new Error(`无法读取固定 1080×1920 封面：${selectedCover.path}；${error.message}`);
  }
  if (coverDimensions.width !== 1080 || coverDimensions.height !== 1920) {
    throw new Error(
      `固定封面尺寸不正确：${selectedCover.path} 实际为 ` +
      `${coverDimensions.width}×${coverDimensions.height}，预期 1080×1920。`
    );
  }
  const coverSelectionNote = '固定使用剪映封面1080x1920素材jpg目录，不扫描其他封面目录';

  return {
    videoFile,
    coverFile: selectedCover.file,
    videoPath: videos[0].path,
    coverPath: selectedCover.path,
    coverDimensions,
    coverSelectionNote
  };
}

function getCandidates() {
  const duplicateIds = new Map();
  for (const row of csvRows) {
    const id = safeStr(row['tiktok本地标识']);
    if (id) duplicateIds.set(id, (duplicateIds.get(id) || 0) + 1);
  }

  const candidates = [];
  const skipped = {
    done: 0, otherStatus: 0, emptySchedule: 0, badSchedule: 0,
    notRendered: 0, duplicate: 0, incomplete: 0
  };

  for (const row of csvRows) {
    const status = safeStr(row['meta发布状态']);
    if (status === '已排期') { skipped.done++; continue; }
    if (status) { skipped.otherStatus++; continue; }

    const scheduleText = safeStr(row['meta排期']);
    if (!scheduleText) { skipped.emptySchedule++; continue; }
    const schedule = parseSchedule(scheduleText);
    if (!schedule) { skipped.badSchedule++; continue; }
    if (safeStr(row['s1渲染状态']) !== '渲染成功') { skipped.notRendered++; continue; }

    const localId = safeStr(row['tiktok本地标识']);
    if (!localId || duplicateIds.get(localId) !== 1) { skipped.duplicate++; continue; }
    if (!safeStr(row['主题英文名']) || !safeStr(row['tiktok视频描述']) ||
        !/^https?:\/\//i.test(safeStr(row['商品链接']))) {
      skipped.incomplete++;
      continue;
    }
    candidates.push({ record: row, schedule });
  }

  candidates.sort((a, b) => a.schedule.sortKey - b.schedule.sortKey);
  return { candidates, skipped };
}

function renderQueue() {
  const list = $('queueList');
  list.innerHTML = '';
  if (!activeQueue.length && !activeItem) return;
  const items = activeQueue.length ? activeQueue : [activeItem];
  items.forEach((item, index) => {
    const div = document.createElement('div');
    const state = item.queueState || (item === activeItem ? '待处理' : '');
    div.className = `item${state === '已排期' ? ' done' : ''}`;
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = `${index + 1}. ${item.record['主题英文名']} | ${item.record['s1video文案'] || item.record['tiktok本地标识']}`;
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = `${item.record['meta排期']} | ${item.record['tiktok本地标识']} | ${state}\nMP4：${item.assets.videoFile.name}\nJPG：${item.assets.coverFile.name}（${item.assets.coverDimensions.width}×${item.assets.coverDimensions.height}）\n封面路径：${item.assets.coverPath}`;
    div.append(title, meta);
    list.appendChild(div);
  });
}
function renderControls() {
  const total = activeQueue.length || (activeItem ? 1 : 0);
  const allDone = total > 0 && activeQueue.every(item => item.queueState === '已排期');
  $('runBtn').disabled = running || !activeQueue.length || allDone || !!pendingConfirmation || batchBlocked;
  $('runBtn').textContent = `▶ 开始自动预约 ${total || Math.max(1, Number($('maxVideosInput').value) || 1)} 条`;
  $('loadBatchBtn').disabled = running || !!pendingConfirmation || !csvFileHandle || !dirHandle;
  $('reloadBtn').disabled = running || !!pendingConfirmation || !csvFileHandle || !dirHandle;
  $('pauseBtn').classList.toggle('hidden', !running);
  $('pickCsvBtn').disabled = running;
  $('pickDirBtn').disabled = running;
  $('maxVideosInput').disabled = running || !!pendingConfirmation;
}

async function loadNext() {
  if (!csvFileHandle || !dirHandle) throw new Error('请先选择 CSV 和主题素材上级目录');
  activeItem = null;
  activeQueue = [];
  batchCompleted = 0;
  batchBlocked = false;
  await readCsv();
  const rawLimit = Number($('maxVideosInput').value);
  const limit = Number.isInteger(rawLimit) ? Math.min(10, Math.max(1, rawLimit)) : 10;
  $('maxVideosInput').value = String(limit);
  const { candidates, skipped } = getCandidates();
  if (!candidates.length) {
    $('listHeader').textContent = '没有符合条件的 Meta 待预约记录。';
    $('queueList').innerHTML = '';
    log(`候选检查完成：0 条。排除：已完成 ${skipped.done}、其他状态 ${skipped.otherStatus}、无排期 ${skipped.emptySchedule}、时间不合规/已过期 ${skipped.badSchedule}、未渲染 ${skipped.notRendered}、本地标识重复 ${skipped.duplicate}、信息不完整 ${skipped.incomplete}。`);
    return;
  }

  const selected = candidates.slice(0, limit);
  log(`找到 ${candidates.length} 条符合条件的记录；本批准备处理最早的 ${selected.length} 条。现在先逐条预检全部视频与封面，不会提前上传。`);
  for (let index = 0; index < selected.length; index++) {
    const item = selected[index];
    const assets = await resolveAssets(item.record);
    activeQueue.push({ ...item, assets, queueState: '待处理' });
    log(`预检 ${index + 1}/${selected.length} 通过：${assets.videoFile.name}（${(assets.videoFile.size / 1024 / 1024).toFixed(2)}MB）+ ${assets.coverFile.name}（${assets.coverDimensions.width}×${assets.coverDimensions.height}）。`);
  }
  activeItem = activeQueue[0] || null;
  $('listHeader').textContent = `批次预检通过：${activeQueue.length} 条；将按 Meta 排期顺序逐条处理，最多同时运行 1 条。`;
  renderQueue();
  renderControls();
  if (activeItem) log(`批次首条：${activeItem.schedule.raw} | ${safeStr(activeItem.record['tiktok本地标识'])}`);
}
async function ensureWritePermission() {
  let permission = 'granted';
  if (typeof csvFileHandle.queryPermission === 'function') {
    permission = await csvFileHandle.queryPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted' && typeof csvFileHandle.requestPermission === 'function') {
    permission = await csvFileHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') throw new Error('未获得 CSV 写入权限；本次没有开始。');
}

async function getMetaTab() {
  let tab = currentTabId ? await chrome.tabs.get(currentTabId).catch(() => null) : null;
  if (!tab) {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = active;
  }
  const url = String(tab?.url || '');
  if (!tab?.id || !/^https:\/\/business\.facebook\.com\//i.test(url)) {
    throw new Error('请先在 Edge 中打开 Meta Business Suite 的 Reels 创建页面，并保持该标签页处于活动状态。');
  }
  currentTabId = tab.id;
  return tab;
}

async function connectMetaPort(tabId) {
  let lastReason = '页面脚本未响应';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await new Promise(resolve => {
      let port, settled = false, timer;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!value.port) { try { port?.disconnect(); } catch {} }
        resolve(value);
      };
      try { port = chrome.tabs.connect(tabId, { name: 'meta-workflow' }); }
      catch (error) { finish({ reason: error.message || String(error) }); return; }
      timer = setTimeout(() => finish({ reason: '等待 Meta 页面脚本 ready 超时' }), 8000);
      port.onMessage.addListener(message => {
        if (message?.type === 'ready') {
          finish({ port, href: message.href, timezone: message.timezone, stage: message.stage });
        }
      });
      port.onDisconnect.addListener(() => finish({ reason: chrome.runtime.lastError?.message || '页面连接断开' }));
    });
    if (result.port) return result;
    lastReason = result.reason || lastReason;
    if (attempt === 1) {
      log(`Meta 页面脚本尚未就绪；尚未发送媒体，等待后安全重连一次：${lastReason}`);
      await sleep(700);
    }
  }
  return { port: null, reason: lastReason };
}

async function runOne(tab, item) {
  const { port, reason, href, timezone, stage } = await connectMetaPort(tab.id);
  if (!port) throw new Error(`连接 Meta 页面失败：${reason}。视频和封面尚未发送。若刚安装插件，请刷新 Meta 页面后再试。`);
  if (!/^https:\/\/business\.facebook\.com\//i.test(String(href || ''))) {
    try { port.disconnect(); } catch {}
    throw new Error(`页面脚本就绪，但当前地址不是 Meta Business Suite：${href}`);
  }
  if (timezone !== 'Asia/Shanghai') {
    try { port.disconnect(); } catch {}
    throw new Error(`浏览器时区为 ${timezone}，预期 Asia/Shanghai；为避免日期偏移，没有发送文件。`);
  }
  if (!/composer|reels|create/i.test(`${href} ${stage || ''}`)) {
    log(`当前页面阶段提示：${stage || '未识别'}；将由页面脚本进一步核验是否为 Reels 创建页。`);
  }

  const record = item.record;
  const payload = {
    csvRow: record._csvNum,
    localId: safeStr(record['tiktok本地标识']),
    caption: String(record['tiktok视频描述'] ?? ''),
    schedule: item.schedule,
    targetAccounts: ['Facebook', 'Instagram'],
    settings: {
      customPost: false,
      allowRemixOriginalAudio: true,
      facebookStory: true,
      threads: true,
      playlist: false,
      poll: false,
      tracking: false
    }
  };

  return await new Promise(resolve => {
    let settled = false;
    let finalSubmitClicked = false;
    const timer = setTimeout(() => finish({
      success: false,
      finalSubmitClicked,
      clicked: finalSubmitClicked,
      uncertain: finalSubmitClicked,
      reason: finalSubmitClicked
        ? 'Meta 最终「发定时帖」已点击，但等待成功结果超时；请到计划内容中核验，不要重新提交。'
        : 'Meta 页面任务等待超时；尚未确认最终提交，不会自动重试。'
    }), 900000);

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch {}
      resolve(result);
    };

    port.onMessage.addListener(message => {
      if (message?.type === 'progress') { log(`[Meta 页面] ${message.message}`); return; }
      if (message?.type === 'stage' && message.stage === 'final-submit-clicked') {
        finalSubmitClicked = true;
        log('⚠️ Meta 最终「发定时帖」已点击；只等待本次提交结果，不会重复点击。');
        return;
      }
      if (message?.type === 'done') {
        finish(message.result || {
          success: false, finalSubmitClicked, clicked: finalSubmitClicked, uncertain: finalSubmitClicked,
          reason: 'Meta 页面返回空结果'
        });
      }
    });
    port.onDisconnect.addListener(() => {
      if (!settled) finish({
        success: false,
        finalSubmitClicked,
        clicked: finalSubmitClicked,
        uncertain: finalSubmitClicked,
        reason: finalSubmitClicked
          ? '最终按钮点击后页面通信中断，预约状态不确定；禁止自动重传或再次提交。'
          : '最终按钮点击前页面通信中断；没有自动重试。'
      });
    });

    try {
      port.postMessage({
        type: 'run-meta',
        payload,
        videoFile: item.assets.videoFile,
        coverFile: item.assets.coverFile
      });
      log(`已把原始 File 对象交给 Meta 页面：${item.assets.videoFile.name} + ${item.assets.coverFile.name}；不使用 Base64 或分块。`);
    } catch (error) {
      finish({ success: false, clicked: false, uncertain: false, reason: `发送 File 对象失败：${error.message}` });
    }
  });
}

async function writeScheduledStatus(item) {
  try {
    await writeCsvBack(item);
    log(`✅ CSV 已合并最新磁盘内容并核验：${item.record['tiktok本地标识']} meta发布状态=已排期；原有已排期记录均保留。`);
  } catch (error) {
    log(`❌ Meta 后台可能已经预约，但 CSV 写回失败：${error.message}`);
    showManualConfirmation(item, `后台预约可能成功，但 CSV 写回失败：${error.message}`);
    throw error;
  }
}

async function probeComposerPort(port, timeoutMs = 52000) {
  return await new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => finish({ ready: false, reason: '等待空白 Reels 创建页探测超时' }), timeoutMs);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    port.onMessage.addListener(message => {
      if (message?.type === 'composer-probe') finish(message.result || { ready: false, reason: '页面未返回创建页探测结果' });
    });
    port.onDisconnect.addListener(() => finish({ ready: false, reason: chrome.runtime.lastError?.message || '探测期间页面连接断开' }));
    try { port.postMessage({ type: 'probe-composer' }); }
    catch (error) { finish({ ready: false, reason: error.message || String(error) }); }
  });
}

async function verifyComposerTab(tabId) {
  const ready = await connectMetaPort(tabId);
  if (!ready.port) throw new Error(`新的 Reels 页面脚本未就绪：${ready.reason}`);
  try {
    if (ready.timezone !== 'Asia/Shanghai') throw new Error(`浏览器时区变为 ${ready.timezone}，不是 Asia/Shanghai。`);
    const probe = await probeComposerPort(ready.port);
    if (!probe.ready) throw new Error(`没有确认进入新的空白 Reels 创建页：${probe.reason || probe.diagnostics || '未知状态'}`);
    if (composerUrl && new URL(ready.href).href !== new URL(composerUrl).href) {
      throw new Error(`页面地址与最初验证的 Reels 创建地址不同：${ready.href}`);
    }
    return probe;
  } finally {
    try { ready.port.disconnect(); } catch {}
  }
}

function waitForTabComplete(tabId, expectedUrl, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, tab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      error ? reject(error) : resolve(tab);
    };
    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId !== tabId || changeInfo.status !== 'complete') return;
      if (expectedUrl && tab?.url && new URL(tab.url).href !== new URL(expectedUrl).href) return;
      finish(null, tab);
    };
    const timer = setTimeout(() => finish(new Error('等待 Meta 新 Reels 页面加载完成超时')), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function resetToNewReelsComposer(tabId) {
  if (!composerUrl) throw new Error('没有记录初始 Reels 创建页面地址，拒绝猜测导航地址。');
  const tab = await chrome.tabs.get(tabId);
  const waitLoaded = waitForTabComplete(tabId, composerUrl, 90000);
  try {
    if (new URL(tab.url).href === new URL(composerUrl).href) {
      await chrome.tabs.reload(tabId);
    } else {
      await chrome.tabs.update(tabId, { url: composerUrl });
    }
    await waitLoaded;
  } catch (error) {
    throw new Error(`返回新的 Reels 创建页面失败：${error.message || String(error)}`);
  }
  const probe = await verifyComposerTab(tabId);
  log(`✅ 已自动返回并验证新的空白 Reels 创建页：${probe.diagnostics || '添加视频按钮存在且描述框为空'}`);
}

async function startTask() {
  if (running || pendingConfirmation) return;
  if (!activeQueue.length) {
    log('当前没有已预检的批次，请先点击「检查本批待预约」。');
    return;
  }
  running = true;
  pauseRequested = false;
  renderControls();
  let tab = null;
  let currentIndex = activeQueue.findIndex(item => item.queueState !== '已排期');
  if (currentIndex < 0) { running = false; renderControls(); return; }
  try {
    await ensureWritePermission();
    tab = await getMetaTab();
    const ready = await connectMetaPort(tab.id);
    if (!ready.port) throw new Error(`当前 Meta 页面脚本未就绪：${ready.reason}。请刷新 Reels 创建页面。`);
    try { ready.port.disconnect(); } catch {}
    if (ready.timezone !== 'Asia/Shanghai') throw new Error(`当前浏览器时区为 ${ready.timezone}，预期 Asia/Shanghai；没有启动任务。`);
    composerUrl = ready.href;
    await verifyComposerTab(tab.id);
    log(`已验证初始空白 Reels 创建页；后续每条成功后会重新加载此地址并再次核验。`);

    for (; currentIndex < activeQueue.length; currentIndex++) {
      if (pauseRequested) break;
      activeItem = activeQueue[currentIndex];
      activeItem.queueState = '处理中';
      renderQueue();
      renderControls();
      log(`🚀 开始第 ${currentIndex + 1}/${activeQueue.length} 条 Meta 任务：${activeItem.record['tiktok本地标识']} | ${activeItem.record['meta排期']}`);
      log('描述完整使用 tiktok视频描述；标题不填；播单关闭；Facebook Story 与 Threads 保持开启。');

      let result;
      try { result = await runOne(tab, activeItem); }
      catch (error) { result = { success: false, clicked: false, uncertain: false, reason: error.message || String(error) }; }

      if (!result.success) {
        activeItem.queueState = (result.finalSubmitClicked || result.clicked || result.uncertain) ? '等待人工核验' : '执行失败';
        batchBlocked = true;
        log(`⛔ 第 ${currentIndex + 1} 条停止：${result.reason || '未知错误'}；不会继续下一条。`);
        if (result.finalSubmitClicked || result.clicked || result.uncertain) {
          showManualConfirmation(activeItem, result.reason || '最终提交状态不确定');
        }
        break;
      }

      log(`✅ Meta 页面返回预约成功证据：${result.evidence || '已检测到成功状态'}`);
      try { await writeScheduledStatus(activeItem); }
      catch { activeItem.queueState = '预约成功，CSV待核验'; renderQueue(); return; }
      activeItem.queueState = '已排期';
      batchCompleted++;
      renderQueue();
      $('listHeader').textContent = `本批已完成 ${batchCompleted}/${activeQueue.length} 条。`;

      const hasNext = currentIndex < activeQueue.length - 1;
      if (!hasNext) break;

      // The confirmation dialog is not used as the next working surface.
      // Reload the exact composer URL that was verified before the first upload.
      log(`本条预约与 CSV 写回均已确认；准备进入第 ${currentIndex + 2} 条前，自动重置 Reels 创建页。`);
      await resetToNewReelsComposer(tab.id);
      if (pauseRequested) break;
    }

    const doneCount = activeQueue.filter(item => item.queueState === '已排期').length;
    const remainCount = activeQueue.length - doneCount;
    if (doneCount === activeQueue.length) {
      activeItem = null;
      $('listHeader').textContent = `✅ 本批全部完成：${doneCount} 条均已预约并写回 CSV。`;
      log(`🎉 批次完成：${doneCount}/${activeQueue.length} 条 Meta Reels 已预约；每条均经过新页面复位验证后再继续。`);
    } else if (pendingConfirmation) {
      $('listHeader').textContent = `批次暂停：${doneCount} 条完成，当前一条等待人工核验，另有 ${Math.max(0, remainCount - 1)} 条尚未处理。`;
    } else if (pauseRequested) {
      activeItem = null;
      $('listHeader').textContent = `已按要求暂停：${doneCount} 条完成，${remainCount} 条尚未处理。点击重新检查后可加载剩余任务。`;
      log(`⏸ 批次已暂停：已完成 ${doneCount} 条，未处理 ${remainCount} 条。`);
    } else if (doneCount < activeQueue.length) {
      activeItem = null;
      $('listHeader').textContent = `批次中止：${doneCount} 条完成，${remainCount} 条未处理。请查看日志修正问题后再继续。`;
    }
  } catch (error) {
    batchBlocked = true;
    log(`❌ Meta 批次未能启动或运行中止：${error.message || String(error)}`);
    $('listHeader').textContent = '批次已停止；不会自动重试当前视频。请查看日志。';
  } finally {
    running = false;
    renderQueue();
    renderControls();
  }
}

async function confirmManualSuccess() {
  if (!pendingConfirmation || running) return;
  const item = pendingConfirmation;
  const yes = window.confirm(
    `确认这条内容已经在 Meta Business Suite 的计划内容中成功预约？\n\n` +
    `${item.record['tiktok本地标识']}\n${item.record['meta排期']}\n\n` +
    '请确认 Facebook 和 Instagram 两边的预约都已成功。'
  );
  if (!yes) return;
  try {
    await writeScheduledStatus(item);
    item.queueState = '已排期';
    activeQueue = activeQueue.filter(queueItem => queueItem !== item);
    batchBlocked = true;
    activeItem = null;
    hideManualConfirmation();
    renderQueue();
    $('listHeader').textContent = '人工核验的预约已写回 CSV。批次暂停；请重新检查剩余任务后再启动。';
    log('批次因需要人工核验而保持暂停；不会自动进入下一条。请确认新的 Reels 创建页后重新加载剩余批次。');
  } catch (error) {
    log(`❌ 人工核验后的 CSV 写回失败：${error.message}`);
  }
  renderControls();
}

function keepPending() {
  if (!pendingConfirmation) return;
  log(`本条保持未排期：${pendingConfirmation.record['tiktok本地标识']}。插件不会重试发布，也不会继续后续视频。`);
  hideManualConfirmation();
  if (activeItem) activeItem.queueState = '结果待核验';
  activeItem = null;
  activeQueue = [];
  batchBlocked = true;
  $('queueList').innerHTML = '';
  $('listHeader').textContent = '已停止。此条及后续任务均未自动继续，请人工核对 Meta 后再处理。';
  renderControls();
}
function requestPause() {
  if (!running) return;
  pauseRequested = true;
  log('⏸ 已收到暂停请求；当前视频不会被强制中断，预约成功后将恢复空白 Reels 页面并暂停。');
}

$('pickCsvBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    const [handle] = await window.showOpenFilePicker({
      types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }]
    });
    csvFileHandle = handle;
    activeItem = null;
    activeQueue = [];
    batchBlocked = false;
    hideManualConfirmation();
    await readCsv();
    log('CSV 已加载；Meta 排期按 Asia/Shanghai 原始时间解释，编号只用于排序，不会改写排期原文。');
    $('listHeader').textContent = 'CSV 已就绪，请授权素材目录并设置本批数量（最多 10 条）。';
    $('queueList').innerHTML = '';
    renderControls();
  } catch (error) {
    if (error.name !== 'AbortError') log(`选择 CSV 失败：${error.message}`);
  }
});

$('pickDirBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'read' });
    $('dirInfo').textContent = `已授权主题素材目录：${dirHandle.name}`;
    log(`主题素材上级目录已授权：${dirHandle.name}`);
    renderControls();
  } catch (error) {
    if (error.name !== 'AbortError') log(`选择素材目录失败：${error.message}`);
  }
});

$('loadBatchBtn').addEventListener('click', async () => {
  try {
    hideManualConfirmation();
    await loadNext();
  } catch (error) {
    activeItem = null;
    activeQueue = [];
    renderQueue();
    batchBlocked = false;
    $('listHeader').textContent = '批次预检查失败；没有开始上传或预约。';
    log(`❌ 预检查失败：${error.message}`);
  }
  renderControls();
});

$('reloadBtn').addEventListener('click', async () => {
  if (running || pendingConfirmation) return;
  try {
    activeItem = null;
    activeQueue = [];
    await loadNext();
  } catch (error) {
    log(`重新检查失败：${error.message}`);
  }
  renderControls();
});

$('maxVideosInput').addEventListener('change', () => {
  const value = Number($('maxVideosInput').value);
  const normalized = Number.isInteger(value) ? Math.min(10, Math.max(1, value)) : 10;
  $('maxVideosInput').value = String(normalized);
  if (activeQueue.length && !running) {
    activeQueue = [];
    activeItem = null;
    batchBlocked = false;
    $('queueList').innerHTML = '';
    $('listHeader').textContent = '处理数量已更改，请重新点击「检查本批待预约」。';
  }
  renderControls();
});

$('runBtn').addEventListener('click', startTask);
$('pauseBtn').addEventListener('click', requestPause);
$('confirmSuccessBtn').addEventListener('click', confirmManualSuccess);
$('keepPendingBtn').addEventListener('click', keepPending);
$('copyLogBtn').addEventListener('click', copyLogs);
renderControls();
