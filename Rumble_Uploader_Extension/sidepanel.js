let csvFileHandle = null;
let dirHandle = null;
let csvHeaders = [];
let csvRows = [];
let csvHadBom = false;
let activeBatchRows = [];
let logHistory = [];
let running = false;
let pauseRequested = false;
let currentTabId = null;
let pendingConfirmation = null;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const COOLDOWN_MIN_MS = 28_000;
const COOLDOWN_RANGE_MS = 14_000;

function log(message) {
  const time = new Date().toTimeString().slice(0, 8);
  logHistory.push(`[${time}] ${message}`);
  if (logHistory.length > 1000) logHistory = logHistory.slice(-1000);
  $('logBox').textContent = logHistory.join('\n');
  $('logBox').scrollTop = $('logBox').scrollHeight;
}

function showManualConfirmation(record, reason) {
  pendingConfirmation = record;
  $('manualBox').classList.remove('hidden');
  $('manualText').textContent = `CSV 第 ${record._csvNum} 行：${record['tiktok本地标识']}\n${reason}\n\n请先在 Rumble 后台的 Scheduled Videos 中核对视频与预约时间。只有确认本条视频确实进入预约队列后，才点击下面的确认按钮。未确认时不要重新提交。`;
}
function hideManualConfirmation() {
  pendingConfirmation = null;
  $('manualBox').classList.add('hidden');
  $('manualText').textContent = '';
}
async function copyLogs() {
  try { await navigator.clipboard.writeText(logHistory.join('\n') || '暂无日志'); log('运行日志已复制'); }
  catch (error) { log(`复制日志失败：${error.message}`); }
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
  for (const record of csvRows) lines.push(csvHeaders.map(header => csvCell(record[header] ?? '')).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
function safeStr(value) {
  const text = String(value ?? '').trim();
  return text.toLowerCase() === 'nan' ? '' : text;
}

function buildRumbleDescription(record) {
  const raw = String(record['tiktok视频描述'] ?? '').replace(/\r\n?/g, '\n').trim();
  const title = safeStr(record['s1video文案']).replace(/\r\n?/g, '\n').trim();
  if (!raw || !title) return { description: raw, removedTitle: false };

  const firstBreak = raw.indexOf('\n');
  const firstParagraph = (firstBreak < 0 ? raw : raw.slice(0, firstBreak)).trim();
  if (firstParagraph !== title) return { description: raw, removedTitle: false };

  // Remove only the exact duplicate title paragraph and blank lines directly
  // following it. The remaining description, Amazon link, and hashtags stay intact.
  const description = firstBreak < 0
    ? ''
    : raw.slice(firstBreak).replace(/^\n+/, '').trim();
  return { description, removedTitle: true };
}

async function readCsv() {
  const file = await csvFileHandle.getFile();
  const raw = await file.text();
  csvHadBom = raw.charCodeAt(0) === 0xfeff;
  const matrix = parseCSV(raw);
  if (matrix.length < 2) throw new Error('CSV 至少需要表头和一行数据');
  csvHeaders = matrix[0].map(value => value.trim());
  const required = [
    's1渲染状态', 's1video文案', 'tiktok视频描述', '商品链接', '主题英文名',
    'tiktok本地标识', 's1video话题标签', 'rumble主分类', 'rumble次分类',
    'rumble排期', 'rumble发布状态'
  ];
  const missing = required.filter(header => !csvHeaders.includes(header));
  if (missing.length) throw new Error(`CSV 缺少必要列：${missing.join('、')}。请先运行 Rumble 分类和排期脚本。`);
  csvRows = matrix.slice(1).map((columns, index) => {
    const record = { _rowIndex: index, _csvNum: index + 1 };
    csvHeaders.forEach((header, i) => { record[header] = columns[i] ?? ''; });
    return record;
  });
  $('csvInfo').textContent = `已加载：${file.name}（${csvRows.length} 条记录）`;
}
async function writeCsvBack() {
  if (!csvFileHandle) throw new Error('没有 CSV 文件句柄');
  let permission = 'granted';
  if (typeof csvFileHandle.queryPermission === 'function') permission = await csvFileHandle.queryPermission({ mode: 'readwrite' });
  if (permission !== 'granted' && typeof csvFileHandle.requestPermission === 'function') {
    permission = await csvFileHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') throw new Error('没有 CSV 写入权限；Rumble 可能已经预约，但状态没有写回。不要重新发布，请重新授权后只重试 CSV 写回。');
  const writable = await csvFileHandle.createWritable();
  try {
    const output = stringifyCSV();
    await writable.write(csvHadBom ? `\uFEFF${output}` : output);
    await writable.close();
    const saved = await csvFileHandle.getFile();
    const matrix = parseCSV(await saved.text());
    const statusCol = csvHeaders.indexOf('rumble发布状态');
    if (matrix.length !== csvRows.length + 1 || statusCol < 0) throw new Error('CSV 写回后结构核验失败');
    for (const record of csvRows) {
      if (safeStr(record['rumble发布状态']) === '已排期' && safeStr(matrix[record._rowIndex + 1]?.[statusCol]) !== '已排期') {
        throw new Error(`CSV 第 ${record._csvNum} 行写回后状态未能读回「已排期」`);
      }
    }
  } catch (error) {
    try { await writable.abort(); } catch {}
    throw error;
  }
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
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) return null;
  const localTarget = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (localTarget.getTime() <= Date.now()) return null;
  return {
    raw: value, sequence, date: `${match[2]}-${match[3]}-${match[4]}`,
    year, month, day, hour, minute, sortKey: localTarget.getTime()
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
  if (matches.length !== 1) throw new Error(`主题目录前缀 ${prefixLower} 匹配到 ${matches.length} 个文件夹，无法唯一定位`);
  return matches[0];
}
async function collectVideoMatches(handle, spec, parentName = '', path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const nextPath = path ? `${path}/${name}` : name;
    if (entry.kind === 'file' && name.toLowerCase() === spec.videoName && parentName.toLowerCase() === spec.videoParent) {
      found.push({ path: nextPath, file: await entry.getFile() });
    } else if (entry.kind === 'directory') {
      found.push(...await collectVideoMatches(entry, spec, name, nextPath));
    }
  }
  return found;
}
async function collectCoverMatches(handle, targetName, path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const nextPath = path ? `${path}/${name}` : name;
    if (entry.kind === 'file' && name.toLowerCase() === targetName) found.push({ path: nextPath, file: await entry.getFile() });
    else if (entry.kind === 'directory') found.push(...await collectCoverMatches(entry, targetName, nextPath));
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
  if (videos.length !== 1) throw new Error(`视频 ${spec.videoName} 在预期主题目录中匹配到 ${videos.length} 个文件，无法唯一确定`);
  const videoFile = videos[0].file;
  if (!videoFile.size || !/\.mp4$/i.test(videoFile.name)) throw new Error(`视频文件无效或不是 MP4：${videoFile.name}`);
  if (videoFile.size > 15 * 1024 * 1024 * 1024) throw new Error(`视频超过 Rumble 15GB 限制：${videoFile.name}`);

  const coverMatches = await collectCoverMatches(themeDir, spec.coverName);
  const validCovers = [];
  for (const item of coverMatches) {
    try {
      const size = await imageSize(item.file);
      const jpg = /\.jpe?g$/i.test(item.file.name) && (!item.file.type || /^image\/(jpeg|jpg)$/i.test(item.file.type));
      if (jpg && size.width === 1080 && size.height === 1920) validCovers.push({ ...item, dimensions: size });
    } catch { /* An unreadable image is not accepted as a Rumble thumbnail. */ }
  }
  if (validCovers.length !== 1) {
    const paths = coverMatches.map(item => item.path).join('；') || '未找到同名 JPG';
    throw new Error(`封面 ${spec.coverName} 中符合 1080×1920 的 JPG 有 ${validCovers.length} 张；原始候选：${paths}`);
  }
  return { videoFile, coverFile: validCovers[0].file, videoPath: videos[0].path, coverPath: validCovers[0].path };
}

function getCandidates() {
  const duplicateIds = new Map();
  for (const row of csvRows) {
    const id = safeStr(row['tiktok本地标识']);
    if (id) duplicateIds.set(id, (duplicateIds.get(id) || 0) + 1);
  }
  const candidates = [];
  const skipped = { done: 0, status: 0, emptySchedule: 0, badSchedule: 0, noCategory: 0, notRendered: 0, duplicate: 0, incomplete: 0 };
  for (const row of csvRows) {
    const status = safeStr(row['rumble发布状态']);
    if (status === '已排期') { skipped.done++; continue; }
    if (status) { skipped.status++; continue; }
    const scheduleText = safeStr(row['rumble排期']);
    if (!scheduleText) { skipped.emptySchedule++; continue; }
    const schedule = parseSchedule(scheduleText);
    if (!schedule) { skipped.badSchedule++; continue; }
    if (!safeStr(row['rumble主分类'])) { skipped.noCategory++; continue; }
    if (safeStr(row['s1渲染状态']) !== '渲染成功') { skipped.notRendered++; continue; }
    const localId = safeStr(row['tiktok本地标识']);
    if (!localId || duplicateIds.get(localId) !== 1) { skipped.duplicate++; continue; }
    if (!safeStr(row['s1video文案']) || !safeStr(row['tiktok视频描述']) || !/^https?:\/\//i.test(safeStr(row['商品链接']))) {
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
  if (!activeBatchRows.length) return;
  activeBatchRows.forEach((item, index) => {
    const div = document.createElement('div');
    div.className = 'item';
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = `${index + 1}. ${item.record['主题英文名']} | ${item.record['主标题'] || item.record['s1video文案']}`;
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = `${item.record['rumble排期']} | ${item.record['rumble主分类']}${safeStr(item.record['rumble次分类']) ? ` / ${item.record['rumble次分类']}` : ''} | ${item.record['tiktok本地标识']}`;
    div.append(title, meta);
    list.appendChild(div);
  });
}
function renderControls() {
  $('runBtn').disabled = running || activeBatchRows.length === 0 || !!pendingConfirmation;
  $('loadBatchBtn').disabled = running || !!pendingConfirmation || !csvFileHandle || !dirHandle;
  $('reloadBtn').disabled = running || !!pendingConfirmation || !csvFileHandle || !dirHandle;
  $('pauseBtn').classList.toggle('hidden', !running);
  $('pickCsvBtn').disabled = running;
  $('pickDirBtn').disabled = running;
  $('maxVideosInput').disabled = running;
}
async function loadBatch() {
  if (!csvFileHandle || !dirHandle) throw new Error('请先选择 CSV 和主题素材上级目录');
  await readCsv();
  const { candidates, skipped } = getCandidates();
  const limit = Math.max(1, Math.min(10, Number.parseInt($('maxVideosInput').value, 10) || 1));
  const chosen = candidates.slice(0, limit);
  const checked = [];
  const errors = [];
  for (const item of chosen) {
    try {
      const assets = await resolveAssets(item.record);
      checked.push({ ...item, assets });
    } catch (error) {
      errors.push(`#${item.record._csvNum} ${item.record['tiktok本地标识']}: ${error.message}`);
    }
  }
  if (errors.length) throw new Error(`素材预检查未通过；本批没有开始上传：\n${errors.join('\n')}`);
  activeBatchRows = checked;
  $('listHeader').textContent = `待处理 ${candidates.length} 条；本批已预检 ${activeBatchRows.length} 条。排除：已完成 ${skipped.done}、其他状态 ${skipped.status}、无排期 ${skipped.emptySchedule}、时间不合规/已过期 ${skipped.badSchedule}、无主分类 ${skipped.noCategory}、未渲染 ${skipped.notRendered}、本地标识重复 ${skipped.duplicate}、信息不完整 ${skipped.incomplete}。`;
  renderQueue();
  renderControls();
  log(`批次检查完成：候选 ${candidates.length} 条，本批 ${activeBatchRows.length} 条。视频、封面名称和 JPG 尺寸均已做本地预检。`);
  if (activeBatchRows.length) log(`首条：${activeBatchRows[0].record['rumble排期']} | ${activeBatchRows[0].record['rumble主分类']} | ${activeBatchRows[0].record['tiktok本地标识']}`);
}

async function ensureWritePermission() {
  let permission = 'granted';
  if (typeof csvFileHandle.queryPermission === 'function') permission = await csvFileHandle.queryPermission({ mode: 'readwrite' });
  if (permission !== 'granted' && typeof csvFileHandle.requestPermission === 'function') {
    permission = await csvFileHandle.requestPermission({ mode: 'readwrite' });
  }
  if (permission !== 'granted') throw new Error('未获得 CSV 写入权限；批次没有启动');
}
async function getUploadTab() {
  let tab = currentTabId ? await chrome.tabs.get(currentTabId).catch(() => null) : null;
  if (!tab) {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = active;
  }
  const url = String(tab?.url || '');
  if (!tab?.id || !/^https:\/\/(www\.)?rumble\.com\/upload\.php(?:[?#]|$)/i.test(url)) {
    throw new Error('请先在 Edge 中打开 https://rumble.com/upload.php，并保持在该标签页，再启动插件');
  }
  currentTabId = tab.id;
  return tab;
}
async function waitForTabComplete(tabId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('Rumble 上传标签页已关闭');
    if (tab.status === 'complete' && /rumble\.com\/upload\.php/i.test(String(tab.url || ''))) return tab;
    await sleep(300);
  }
  throw new Error('Rumble Upload 页面加载超时');
}
async function refreshUploadPage(tabId) {
  log('⏳ 重新打开 Rumble Upload 页面，为下一条任务建立干净表单');
  await chrome.tabs.update(tabId, { url: 'https://rumble.com/upload.php' });
  await waitForTabComplete(tabId, 45000);
  await sleep(1000);
}
async function connectUploadPort(tabId) {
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
      try { port = chrome.tabs.connect(tabId, { name: 'rumble-workflow' }); }
      catch (error) { finish({ reason: error.message || String(error) }); return; }
      timer = setTimeout(() => finish({ reason: '等待 Rumble 页面脚本 ready 超时' }), 8000);
      port.onMessage.addListener(message => { if (message?.type === 'ready') finish({ port, href: message.href, timezone: message.timezone }); });
      port.onDisconnect.addListener(() => finish({ reason: chrome.runtime.lastError?.message || '页面连接断开' }));
    });
    if (result.port) return result;
    lastReason = result.reason || lastReason;
    if (attempt === 1) { log(`页面脚本尚未就绪，尚未发送文件；等待后安全重连一次：${lastReason}`); await sleep(700); }
  }
  return { port: null, reason: lastReason };
}

// The user has explicitly authorized these two License-page confirmations for this batch.
// Keep the Rumble-page label checks in content.js; do not add a second side-panel gate.
const LICENSE_DECLARATIONS_AUTHORIZED = true;

async function runOneVideo(tab, item) {
  const { port, reason, href, timezone } = await connectUploadPort(tab.id);
  if (!port) throw new Error(`连接 Rumble 上传页面失败：${reason}。视频和封面尚未发送，可以检查页面后再试。`);
  if (!/^https:\/\/(www\.)?rumble\.com\/upload\.php/i.test(String(href || ''))) {
    try { port.disconnect(); } catch {}
    throw new Error(`页面脚本就绪，但当前地址不是 Rumble Upload：${href}`);
  }
  if (timezone !== 'Asia/Shanghai') {
    try { port.disconnect(); } catch {}
    throw new Error(`浏览器时区为 ${timezone}，不是 Asia/Shanghai；未发送文件`);
  }
  const record = item.record;
  const tags = safeStr(record['s1video话题标签']);
  const descriptionResult = buildRumbleDescription(record);
  if (descriptionResult.removedTitle) {
    log(`详情已移除与标题完全相同的首段（${safeStr(record['s1video文案']).length} 字符），并清理其后的空行；保留正文 ${descriptionResult.description.length} 字符`);
  } else {
    log('详情首段与标题不完全一致，保留原始描述，不做猜测性删除');
  }
  const payload = {
    csvRow: record._csvNum,
    localId: safeStr(record['tiktok本地标识']),
    title: safeStr(record['s1video文案']),
    description: descriptionResult.description,
    link: safeStr(record['商品链接']),
    tags,
    primaryCategory: safeStr(record['rumble主分类']),
    secondaryCategory: safeStr(record['rumble次分类']),
    schedule: item.schedule,
    consent: { rights: LICENSE_DECLARATIONS_AUTHORIZED, terms: LICENSE_DECLARATIONS_AUTHORIZED }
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
        ? '最终 Submit 已点击，但等待 Rumble 成功结果超时；请检查 Scheduled Videos，不要重新提交'
        : 'Rumble 页面任务等待超时；尚未确认最终提交，请检查页面，不会自动重试'
    }), 600000);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch {}
      resolve(result);
    };
    port.onMessage.addListener(message => {
      if (message?.type === 'progress') { log(`[Rumble 页面] ${message.message}`); return; }
      if (message?.type === 'stage' && message.stage === 'final-submit-clicked') {
        finalSubmitClicked = true;
        log('⚠️ Rumble 最终 Submit 已点击；仅等待本次提交的新成功证据，不会重试。');
        return;
      }
      if (message?.type === 'done') finish(message.result || {
        success: false, finalSubmitClicked, clicked: finalSubmitClicked, uncertain: finalSubmitClicked,
        reason: 'Rumble 页面返回空结果'
      });
    });
    port.onDisconnect.addListener(() => {
      if (!settled) finish({
        success: false,
        finalSubmitClicked,
        clicked: finalSubmitClicked,
        uncertain: finalSubmitClicked,
        reason: finalSubmitClicked
          ? '最终 Submit 已点击后页面通信中断，发布状态不确定；禁止自动重传或再次提交'
          : '最终 Submit 之前页面通信中断；没有自动重试'
      });
    });
    try {
      port.postMessage({ type: 'run-rumble', payload, videoFile: item.assets.videoFile, coverFile: item.assets.coverFile });
      log(`完整 File 对象已交给 Rumble 页面：${item.assets.videoFile.name}（${(item.assets.videoFile.size / 1024 / 1024).toFixed(2)}MB）+ ${item.assets.coverFile.name}；无 Base64、无分块`);
    } catch (error) {
      finish({ success: false, clicked: false, uncertain: false, reason: `发送 File 对象失败：${error.message}` });
    }
  });
}
async function writeScheduledStatus(record) {
  record['rumble发布状态'] = '已排期';
  try {
    await writeCsvBack();
    log(`✅ CSV 已写回并重新读取核验：第 ${record._csvNum} 行已排期`);
  } catch (error) {
    log(`❌ Rumble 后台可能已预约，但 CSV 写回失败：${error.message}`);
    showManualConfirmation(record, `Rumble 已返回成功页面，但 CSV 写回失败：${error.message}`);
    throw error;
  }
}
async function waitCooldown() {
  const cooldownMs = COOLDOWN_MIN_MS + Math.floor(Math.random() * COOLDOWN_RANGE_MS);
  log(`两条 Rumble 视频之间随机冷却 ${Math.round(cooldownMs / 1000)} 秒`);
  const deadline = Date.now() + cooldownMs;
  while (Date.now() < deadline) {
    if (pauseRequested) return false;
    await sleep(Math.min(500, deadline - Date.now()));
  }
  return true;
}
async function startBatch() {
  if (running || pendingConfirmation) return;
  if (!activeBatchRows.length) { log('当前没有已预检的待发布记录，请先点击「检查待发布」'); return; }
  if (!LICENSE_DECLARATIONS_AUTHORIZED) {
    log('⛔ 当前代码未启用 License 声明自动确认；批次没有启动');
    return;
  }
  running = true;
  pauseRequested = false;
  renderControls();
  try {
    await ensureWritePermission();
    const tab = await getUploadTab();
    const ready = await connectUploadPort(tab.id);
    if (!ready.port) throw new Error(`当前 Rumble 页面脚本未就绪：${ready.reason}`);
    try { ready.port.disconnect(); } catch {}
    if (ready.timezone !== 'Asia/Shanghai') throw new Error(`当前浏览器时区为 ${ready.timezone}，预期 Asia/Shanghai；没有启动批次`);

    log(`🚀 Rumble 批次启动：${activeBatchRows.length} 条；按已确认授权逐条勾选 License 声明与 Terms；只处理已有排期且 rumble发布状态为空的记录。`);
    while (activeBatchRows.length && !pauseRequested) {
      const item = activeBatchRows[0];
      log(`开始任务 #${item.record._csvNum}：${item.record['tiktok本地标识']} | ${item.record['rumble排期']} | ${item.record['rumble主分类']}`);
      let result;
      try { result = await runOneVideo(tab, item); }
      catch (error) { result = { success: false, clicked: false, uncertain: false, reason: error.message || String(error) }; }

      if (result.success) {
        log(`✅ Rumble 返回上传完成证据：${result.videoUrl || '已取得成功页面，但没有 View URL'}`);
        try { await writeScheduledStatus(item.record); }
        catch { break; }
        activeBatchRows.shift();
        renderQueue();
        if (!activeBatchRows.length) break;
        if (!(await waitCooldown())) break;
        await refreshUploadPage(tab.id);
        continue;
      }

      log(`⛔ 当前任务暂停：${result.reason || '未知错误'}`);
      if (result.finalSubmitClicked || result.clicked || result.uncertain) {
        showManualConfirmation(item.record, result.reason || '最终提交状态不确定');
      } else {
        $('listHeader').textContent = `任务已暂停：#${item.record._csvNum}。请查看日志和 Rumble 页面；没有确认最终发布成功。检查页面状态后再重新预检。`;
      }
      break;
    }
    if (pauseRequested) log('⏸ 已在当前记录结束后暂停；没有中断已发送的 File 或最终提交。');
    else if (!activeBatchRows.length && !pendingConfirmation) log('🎉 本批次已处理完毕。');
  } catch (error) {
    log(`❌ 批次未能启动或运行中止：${error.message || String(error)}`);
  } finally {
    running = false;
    renderControls();
  }
}
async function confirmManualSuccess() {
  if (!pendingConfirmation || running) return;
  const record = pendingConfirmation;
  try {
    const yes = window.confirm(`确认这条记录已经真实进入 Rumble 的 Scheduled Videos 队列？\n\n${record['tiktok本地标识']}\n${record['rumble排期']}\n\n只有你在后台核对成功后，才选择确定。`);
    if (!yes) return;
    await writeScheduledStatus(record);
    activeBatchRows = activeBatchRows.filter(item => item.record._rowIndex !== record._rowIndex);
    hideManualConfirmation();
    renderQueue();
    $('listHeader').textContent = '人工确认成功并已写回 CSV。检查页面为新的空白 Rumble Upload 表单后，可以继续下一批。';
    renderControls();
  } catch (error) {
    log(`❌ 人工确认后的 CSV 写回失败：${error.message}`);
  }
}
function keepPending() {
  if (!pendingConfirmation) return;
  log(`本条保持未排期：${pendingConfirmation['tiktok本地标识']}。请先人工检查后台；插件不会重试发布。`);
  hideManualConfirmation();
  activeBatchRows = [];
  renderQueue();
  $('listHeader').textContent = '已停止。此条 CSV 未写回「已排期」，请人工核对后台后再处理。';
  renderControls();
}
function requestPause() {
  if (!running) return;
  pauseRequested = true;
  log('⏸ 已收到暂停请求；当前视频上传/最终提交核验完成后停止，不会中断已发送操作。');
}

$('pickCsvBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    const [handle] = await window.showOpenFilePicker({ types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }] });
    csvFileHandle = handle;
    activeBatchRows = [];
    hideManualConfirmation();
    await readCsv();
    log('CSV 已加载；Rumble 排期保留原文，解析时剥离编号，并按 Asia/Shanghai 时间排序。');
    renderQueue();
    renderControls();
  } catch (error) { if (error.name !== 'AbortError') log(`选择 CSV 失败：${error.message}`); }
});
$('pickDirBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'read' });
    $('dirInfo').textContent = `已授权主题素材目录：${dirHandle.name}`;
    log(`主题素材上级目录已授权：${dirHandle.name}`);
    renderControls();
  } catch (error) { if (error.name !== 'AbortError') log(`选择素材目录失败：${error.message}`); }
});
$('loadBatchBtn').addEventListener('click', async () => {
  try { hideManualConfirmation(); await loadBatch(); }
  catch (error) { activeBatchRows = []; renderQueue(); $('listHeader').textContent = '预检查失败；本批没有开始上传。'; log(`❌ 预检查失败：${error.message}`); }
  renderControls();
});
$('reloadBtn').addEventListener('click', async () => {
  if (running || pendingConfirmation) return;
  try { activeBatchRows = []; await loadBatch(); }
  catch (error) { log(`重新检查失败：${error.message}`); }
});
$('runBtn').addEventListener('click', startBatch);
$('pauseBtn').addEventListener('click', requestPause);
$('confirmSuccessBtn').addEventListener('click', confirmManualSuccess);
$('keepPendingBtn').addEventListener('click', keepPending);
$('copyLogBtn').addEventListener('click', copyLogs);
renderControls();
