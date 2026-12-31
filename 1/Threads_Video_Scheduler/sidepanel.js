'use strict';

let csvFileHandle = null;
let dirHandle = null;
let csvHeaders = [];
let csvRows = [];
let activeQueue = [];
let activeItem = null;
let currentTabId = null;
let running = false;
let pauseRequested = false;
let batchBlocked = false;
let batchCompleted = 0;
let pendingConfirmation = null;
let logHistory = [];

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeStr = value => {
  const v = String(value ?? '').trim();
  return v.toLowerCase() === 'nan' ? '' : v;
};

function log(message) {
  const stamp = new Date().toTimeString().slice(0, 8);
  logHistory.push(`[${stamp}] ${message}`);
  if (logHistory.length > 1000) logHistory = logHistory.slice(-1000);
  $('logBox').textContent = logHistory.join('\n');
  $('logBox').scrollTop = $('logBox').scrollHeight;
}

function parseCSV(source) {
  let text = String(source ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r' && next === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; }
    else if (ch === '\r' || ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}
function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function stringifyMatrix(matrix) {
  return `${matrix.map(row => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function stripFinalHashtagLine(value) {
  const lines = String(value ?? '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length) {
    const last = lines[lines.length - 1].trim();
    const tokens = last.split(/\s+/).filter(Boolean);
    const hashtagOnly = tokens.length > 0 && tokens.every(token => /^#[^\s#]+$/u.test(token));
    if (hashtagOnly) lines.pop();
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function readCsv() {
  const file = await csvFileHandle.getFile();
  const raw = await file.text();
  const matrix = parseCSV(raw);
  if (matrix.length < 2) throw new Error('CSV 至少需要表头和一行数据。');
  csvHeaders = matrix[0].map(v => String(v).trim());
  const required = [
    's1渲染状态', '主题英文名', 'tiktok视频描述', 'tiktok本地标识',
    'threads排期', 'threads发布状态'
  ];
  const missing = required.filter(h => !csvHeaders.includes(h));
  if (missing.length) throw new Error(`CSV 缺少必要列：${missing.join('、')}。本插件不会自动新增或改名 CSV 列。`);
  csvRows = matrix.slice(1).map((cells, index) => {
    const record = { _rowIndex: index, _csvNum: index + 1 };
    csvHeaders.forEach((header, i) => { record[header] = cells[i] ?? ''; });
    return record;
  });
  $('csvInfo').textContent = `已加载：${file.name}（${csvRows.length} 条记录）`;
}

function parseSchedule(raw) {
  const value = safeStr(raw);
  const match = value.match(/^(?:(\d+)-)?(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
  if (!match) return null;
  const year = Number(match[2]), month = Number(match[3]), day = Number(match[4]);
  const hour = Number(match[5]), minute = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return null;
  const valid = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (valid.getUTCFullYear() !== year || valid.getUTCMonth() !== month - 1 || valid.getUTCDate() !== day) return null;
  const local = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (local.getTime() <= Date.now()) return null;
  return {
    raw: value,
    sequence: match[1] || '',
    date: `${match[2]}-${match[3]}-${match[4]}`,
    year, month, day, hour, minute,
    sortKey: local.getTime()
  };
}

function getAssetSpec(record) {
  const localId = safeStr(record['tiktok本地标识']);
  const theme = safeStr(record['主题英文名']);
  const numberMatch = localId.match(/(\d+)$/);
  const folderMatch = localId.match(/^(\d+-[^（(]+)/);
  if (!numberMatch || !folderMatch) throw new Error(`无法从 tiktok本地标识解析主题目录和编号：${localId}`);
  if (!theme) throw new Error('主题英文名为空。');
  const number = numberMatch[1].padStart(2, '0');
  const base = `${theme}-${number}`;
  return {
    themePrefix: folderMatch[1].trim().toLowerCase(),
    videoName: `${base}-s1.mp4`.toLowerCase(),
    videoParent: base.toLowerCase(),
    localId
  };
}

async function findThemeDir(root, prefix) {
  const matches = [];
  for await (const [name, entry] of root.entries()) {
    if (entry.kind === 'directory' && name.toLowerCase().startsWith(prefix)) matches.push(entry);
  }
  if (matches.length !== 1) throw new Error(`主题目录前缀「${prefix}」匹配到 ${matches.length} 个文件夹，无法唯一定位。`);
  return matches[0];
}
async function findVideoFiles(handle, spec, parent = '', path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const next = path ? `${path}/${name}` : name;
    if (entry.kind === 'file' && name.toLowerCase() === spec.videoName && parent.toLowerCase() === spec.videoParent) {
      found.push({ path: next, file: await entry.getFile() });
    } else if (entry.kind === 'directory') {
      found.push(...await findVideoFiles(entry, spec, name, next));
    }
  }
  return found;
}
async function resolveAssets(record) {
  const spec = getAssetSpec(record);
  const themeDir = await findThemeDir(dirHandle, spec.themePrefix);
  const videos = await findVideoFiles(themeDir, spec);
  if (videos.length !== 1) throw new Error(`视频 ${spec.videoName} 匹配到 ${videos.length} 个文件，必须唯一。`);
  const videoFile = videos[0].file;
  if (!videoFile.size || !/\.mp4$/i.test(videoFile.name)) throw new Error(`视频文件无效：${videoFile.name}`);
  return { videoFile, videoPath: videos[0].path };
}

function getCandidates() {
  const idCounts = new Map();
  for (const row of csvRows) {
    const id = safeStr(row['tiktok本地标识']);
    if (id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }
  const counts = { done: 0, other: 0, noSchedule: 0, badSchedule: 0, notRendered: 0, duplicate: 0, incomplete: 0, tooLong: 0 };
  const candidates = [];
  for (const row of csvRows) {
    const status = safeStr(row['threads发布状态']);
    if (status === '已排期') { counts.done++; continue; }
    if (status) { counts.other++; continue; }
    const rawSchedule = safeStr(row['threads排期']);
    if (!rawSchedule) { counts.noSchedule++; continue; }
    const schedule = parseSchedule(rawSchedule);
    if (!schedule) { counts.badSchedule++; continue; }
    if (safeStr(row['s1渲染状态']) !== '渲染成功') { counts.notRendered++; continue; }
    const id = safeStr(row['tiktok本地标识']);
    if (!id || idCounts.get(id) !== 1) { counts.duplicate++; continue; }
    const caption = stripFinalHashtagLine(row['tiktok视频描述']);
    if (!safeStr(row['主题英文名']) || !caption) { counts.incomplete++; continue; }
    const charCount = Array.from(caption).length;
    if (charCount > 500) { counts.tooLong++; continue; }
    candidates.push({ record: row, schedule, caption, charCount });
  }
  candidates.sort((a, b) => a.schedule.sortKey - b.schedule.sortKey);
  return { candidates, counts };
}

function renderQueue() {
  const list = $('queueList');
  list.innerHTML = '';
  for (const [i, item] of activeQueue.entries()) {
    const div = document.createElement('div');
    div.className = `item${item.queueState === '已排期' ? ' done' : ''}`;
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = `${i + 1}. ${item.record['主题英文名']} | ${item.record['tiktok本地标识']}`;
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = `${item.schedule.raw} | ${item.queueState || '待处理'}\n视频：${item.assets.videoFile.name}\n描述：去掉末行标签后 ${item.charCount}/500 字符`;
    div.append(title, meta);
    list.appendChild(div);
  }
}
function renderControls() {
  const total = activeQueue.length || 0;
  $('runBtn').disabled = running || !total || activeQueue.every(x => x.queueState === '已排期') || !!pendingConfirmation || batchBlocked;
  $('runBtn').textContent = `▶ 开始自动预约 ${total || 1} 条`;
  $('loadBatchBtn').disabled = running || !!pendingConfirmation || !csvFileHandle || !dirHandle;
  $('reloadBtn').disabled = running || !!pendingConfirmation || !csvFileHandle || !dirHandle;
  $('pauseBtn').classList.toggle('hidden', !running);
  $('pickCsvBtn').disabled = running;
  $('pickDirBtn').disabled = running;
  $('maxVideosInput').disabled = running || !!pendingConfirmation;
}

async function loadBatch() {
  if (!csvFileHandle || !dirHandle) throw new Error('请先选择 CSV 和主题素材目录。');
  await readCsv();
  const limit = Math.min(10, Math.max(1, Number($('maxVideosInput').value) || 1));
  const { candidates, counts } = getCandidates();
  if (!candidates.length) {
    activeQueue = []; activeItem = null; batchBlocked = false;
    log(`没有符合条件的待预约记录。已排期=${counts.done}，其他状态=${counts.other}，无排期=${counts.noSchedule}，排期无效或非未来=${counts.badSchedule}，未渲染成功=${counts.notRendered}，ID重复/为空=${counts.duplicate}，资料缺失=${counts.incomplete}，去标签后超过500字符=${counts.tooLong}。`);
    $('listHeader').textContent = '没有符合条件的待预约记录；可检查 CSV 状态、排期或描述长度。';
    renderQueue(); renderControls(); return;
  }
  const selected = candidates.slice(0, limit);
  activeQueue = []; activeItem = null; batchCompleted = 0; batchBlocked = false;
  log(`找到 ${candidates.length} 条符合条件的记录；本批预检最早的 ${selected.length} 条视频。`);
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    const assets = await resolveAssets(item.record);
    activeQueue.push({ ...item, assets, queueState: '待处理' });
    log(`预检 ${i + 1}/${selected.length} 通过：${assets.videoFile.name}；描述 ${item.charCount}/500 字符。`);
  }
  activeItem = activeQueue[0] || null;
  $('listHeader').textContent = `批次预检通过：${activeQueue.length} 条；按 threads排期 从早到晚串行处理。`;
  renderQueue(); renderControls();
}

async function ensureCsvWritePermission() {
  const permission = typeof csvFileHandle.queryPermission === 'function'
    ? await csvFileHandle.queryPermission({ mode: 'readwrite' }) : 'granted';
  let resolved = permission;
  if (resolved !== 'granted' && typeof csvFileHandle.requestPermission === 'function') {
    resolved = await csvFileHandle.requestPermission({ mode: 'readwrite' });
  }
  if (resolved !== 'granted') throw new Error('没有获得 CSV 写入权限，本次任务没有开始。');
}

async function writeThreadsStatus(item) {
  const localId = safeStr(item.record['tiktok本地标识']);
  if (!localId) throw new Error('当前记录缺少 tiktok本地标识，拒绝写回。');
  const permission = typeof csvFileHandle.queryPermission === 'function'
    ? await csvFileHandle.queryPermission({ mode: 'readwrite' }) : 'granted';
  if (permission !== 'granted') throw new Error('CSV 写入权限已失效；Threads 预约可能成功，请先重新授权，不要重复预约。');

  const beforeFile = await csvFileHandle.getFile();
  const beforeRaw = await beforeFile.text();
  const hadBom = beforeRaw.charCodeAt(0) === 0xfeff;
  const matrix = parseCSV(beforeRaw);
  if (matrix.length < 2) throw new Error('最新 CSV 不包含有效数据行。');
  const headers = matrix[0].map(v => String(v).trim());
  const idCol = headers.indexOf('tiktok本地标识');
  const statusCol = headers.indexOf('threads发布状态');
  if (idCol < 0 || statusCol < 0) throw new Error('最新 CSV 缺少 tiktok本地标识 或 threads发布状态 列。');

  const targetIndices = [];
  const oldDoneIds = new Set();
  for (let i = 1; i < matrix.length; i++) {
    const rowId = safeStr(matrix[i][idCol]);
    if (rowId === localId) targetIndices.push(i);
    if (safeStr(matrix[i][statusCol]) === '已排期' && rowId) oldDoneIds.add(rowId);
  }
  if (targetIndices.length !== 1) throw new Error(`最新 CSV 中「${localId}」匹配到 ${targetIndices.length} 行，必须唯一。`);

  const checkFile = await csvFileHandle.getFile();
  if (await checkFile.text() !== beforeRaw || checkFile.lastModified !== beforeFile.lastModified || checkFile.size !== beforeFile.size) {
    throw new Error('CSV 在读取与写回之间被其他程序修改；为避免覆盖，停止写回。');
  }
  matrix[targetIndices[0]][statusCol] = '已排期';
  const output = stringifyMatrix(matrix);
  const writable = await csvFileHandle.createWritable();
  try { await writable.write(hadBom ? `\uFEFF${output}` : output); await writable.close(); }
  catch (error) { try { await writable.abort(); } catch {} throw error; }

  const saved = await csvFileHandle.getFile();
  const savedMatrix = parseCSV(await saved.text());
  const savedHeaders = savedMatrix[0].map(v => String(v).trim());
  const savedIdCol = savedHeaders.indexOf('tiktok本地标识');
  const savedStatusCol = savedHeaders.indexOf('threads发布状态');
  const matches = savedMatrix.slice(1).filter(row => safeStr(row[savedIdCol]) === localId);
  if (matches.length !== 1 || safeStr(matches[0][savedStatusCol]) !== '已排期') {
    throw new Error(`CSV 写回后未能确认「${localId}」的 threads发布状态=已排期。`);
  }
  const newDoneIds = new Set(savedMatrix.slice(1)
    .filter(row => safeStr(row[savedStatusCol]) === '已排期')
    .map(row => safeStr(row[savedIdCol])).filter(Boolean));
  const lost = [...oldDoneIds].filter(id => !newDoneIds.has(id));
  if (lost.length) throw new Error(`写回后发现原有 Threads 已排期记录减少：${lost.join('、')}`);

  csvHeaders = savedHeaders;
  csvRows = savedMatrix.slice(1).map((cells, index) => {
    const record = { _rowIndex: index, _csvNum: index + 1 };
    savedHeaders.forEach((h, i) => { record[h] = cells[i] ?? ''; });
    return record;
  });
  item.record['threads发布状态'] = '已排期';
  log(`✅ CSV 已回读确认：${localId} threads发布状态=已排期。只修改该状态单元格，其他平台列保持原样。`);
}

function isThreadsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && (url.hostname === 'www.threads.com' || url.hostname === 'threads.com');
  } catch { return false; }
}
async function getThreadsTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active?.id || !isThreadsUrl(active.url)) throw new Error('请先在 Edge 当前标签页打开 Threads 首页（threads.com），并刷新页面后再开始。');
  currentTabId = active.id;
  return active;
}

async function connectPagePort(tabId) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await new Promise(resolve => {
      let port, settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!value.port) { try { port?.disconnect(); } catch {} }
        resolve(value);
      };
      const timer = setTimeout(() => finish({ reason: '等待 Threads 页面脚本 ready 超时' }), 8000);
      try { port = chrome.tabs.connect(tabId, { name: 'threads-workflow' }); }
      catch (error) { finish({ reason: error.message }); return; }
      port.onMessage.addListener(msg => { if (msg?.type === 'ready') finish({ port, ...msg }); });
      port.onDisconnect.addListener(() => finish({ reason: chrome.runtime.lastError?.message || '页面连接断开' }));
    });
    if (result.port) return result;
    if (attempt === 1) await sleep(700);
    else return result;
  }
  return { reason: '连接失败' };
}

function askPageToProbe(port, timeoutMs = 20000) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish({ ready: false, reason: '等待 Threads 首页状态探测超时' }), timeoutMs);
    const listener = msg => {
      if (msg?.type === 'composer-probe') {
        port.onMessage.removeListener(listener);
        finish(msg.result || { ready: false });
      }
    };
    port.onMessage.addListener(listener);
    port.postMessage({ type: 'probe-home' });
  });
}
async function verifyHomePage(tabId) {
  const ready = await connectPagePort(tabId);
  if (!ready.port) throw new Error(`Threads 页面脚本未就绪：${ready.reason}`);
  try {
    if (ready.utcOffsetMinutes !== 480) {
      throw new Error(`浏览器时区 UTC 偏移为 ${ready.utcOffsetMinutes} 分钟，排期表按 GMT+8 解释；请把系统时区设为 UTC+8 后刷新页面。`);
    }
    const probe = await askPageToProbe(ready.port);
    if (!probe.ready) throw new Error(`没有确认 Threads 空白首页：${probe.reason || probe.diagnostics || '未知状态'}`);
    return { ...probe, timezone: ready.timezone, href: ready.href };
  } finally { try { ready.port.disconnect(); } catch {} }
}

function runOne(tab, item) {
  return new Promise(async resolve => {
    const ready = await connectPagePort(tab.id);
    if (!ready.port) { resolve({ success: false, clicked: false, uncertain: false, reason: `连接 Threads 页面失败：${ready.reason}` }); return; }
    if (!isThreadsUrl(ready.href)) {
      try { ready.port.disconnect(); } catch {}
      resolve({ success: false, clicked: false, uncertain: false, reason: `当前不是 Threads 页面：${ready.href}` });
      return;
    }
    if (ready.utcOffsetMinutes !== 480) {
      try { ready.port.disconnect(); } catch {}
      resolve({ success: false, clicked: false, uncertain: false, reason: `浏览器 UTC 偏移不是 GMT+8（${ready.utcOffsetMinutes} 分钟），停止以免排期时间错位。` });
      return;
    }

    const payload = {
      localId: safeStr(item.record['tiktok本地标识']),
      caption: item.caption,
      charCount: item.charCount,
      schedule: item.schedule
    };
    let settled = false;
    let finalSubmitClicked = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ready.port.disconnect(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({
      success: false,
      finalSubmitClicked,
      clicked: finalSubmitClicked,
      uncertain: finalSubmitClicked,
      reason: finalSubmitClicked
        ? 'Threads 最终预约按钮已点击，但等待成功提示超时；请人工核验 Drafts，禁止重复提交。'
        : '页面任务超时；尚未确认最终预约提交。'
    }), 900000);

    ready.port.onMessage.addListener(message => {
      if (message?.type === 'clipboard-write-request') {
        const requestId = String(message.requestId || '');
        const text = String(message.text ?? '');
        (async () => {
          try {
            if (!navigator.clipboard?.writeText) throw new Error('当前 Edge 侧栏不支持 Clipboard API。');
            await navigator.clipboard.writeText(text);
            ready.port.postMessage({ type: 'clipboard-write-result', requestId, success: true });
            log(`[Threads 页面] ✅ 系统剪贴板已写入本条描述（${Array.from(text).length} 字符）；不记录描述正文。`);
          } catch (error) {
            try { ready.port.postMessage({ type: 'clipboard-write-result', requestId, success: false, error: error.message || String(error) }); } catch {}
          }
        })();
        return;
      }
      if (message?.type === 'progress') { log(`[Threads 页面] ${message.message}`); return; }
      if (message?.type === 'stage' && message.stage === 'final-submit-clicked') {
        finalSubmitClicked = true;
        log('⚠️ Threads 最终「Schedule」预约按钮已点击一次；只等待成功提示，不会再次点击。');
        return;
      }
      if (message?.type === 'done') {
        finish(message.result || { success: false, finalSubmitClicked, uncertain: finalSubmitClicked, reason: '页面返回空结果。' });
      }
    });
    ready.port.onDisconnect.addListener(() => {
      if (!settled) finish({
        success: false,
        finalSubmitClicked,
        clicked: finalSubmitClicked,
        uncertain: finalSubmitClicked,
        reason: finalSubmitClicked
          ? '最终预约点击后页面通信中断，结果不确定；禁止重试。'
          : '最终预约前页面通信中断；未自动重试。'
      });
    });
    try {
      ready.port.postMessage({ type: 'run-threads', payload, videoFile: item.assets.videoFile });
      log(`已发送原始 MP4 File 对象：${item.assets.videoFile.name}（${(item.assets.videoFile.size / 1024 / 1024).toFixed(1)} MB）；不使用 Base64 或分块。`);
    } catch (error) {
      finish({ success: false, clicked: false, uncertain: false, reason: `发送页面任务失败：${error.message || String(error)}` });
    }
  });
}

function openDebuggerLease(tabId) {
  return new Promise((resolve, reject) => {
    let port, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { try { port?.disconnect(); } catch {} reject(error); }
      else resolve({ port, ...value });
    };
    const timer = setTimeout(() => finish(new Error('等待浏览器调试会话准备超时。')), 8000);
    try { port = chrome.runtime.connect({ name: 'lrx-threads-debugger-lease' }); }
    catch (error) { finish(error); return; }
    port.onMessage.addListener(message => {
      if (message?.type !== 'lease-ready') return;
      if (message.ok) finish(null, { ready: true });
      else finish(new Error(message.error || '浏览器调试会话准备失败。'));
    });
    port.onDisconnect.addListener(() => {
      if (!settled) finish(new Error(chrome.runtime.lastError?.message || '浏览器调试会话租约连接中断。'));
    });
    port.postMessage({ type: 'lease-start', tabId });
  });
}

function showManualConfirmation(item, reason) {
  pendingConfirmation = item;
  $('manualBox').classList.remove('hidden');
  $('manualText').textContent = `${reason}\n\n请打开 Threads 的 Drafts，核对这条视频是否已显示预约时间。确认成功后再写回 CSV。不要再次运行这条。\n${item.record['tiktok本地标识']} | ${item.schedule.raw}`;
  renderControls();
}
function hideManualConfirmation() {
  pendingConfirmation = null;
  $('manualBox').classList.add('hidden');
  $('manualText').textContent = '';
}

async function startTask() {
  if (running || pendingConfirmation || !activeQueue.length) return;
  running = true; pauseRequested = false; renderControls();
  let tab = null, debuggerLease = null;
  try {
    await ensureCsvWritePermission();
    tab = await getThreadsTab();
    const probe = await verifyHomePage(tab.id);
    log(`✅ 已确认 Threads 页面入口（${probe.startMode === 'existing-composer' ? '复用已打开的空白发帖窗口' : '首页 New thread 按钮可用'}）；浏览器时区=${probe.timezone}，UTC 偏移=+480 分钟（GMT+8）。`);
    log('说明：不读取视频上传百分比或上传完成标志；只确认 MP4 已作为附件加入编辑器。');
    debuggerLease = await openDebuggerLease(tab.id);
    log('✅ 浏览器级输入会话已准备；整批任务结束后自动释放。');

    for (let index = activeQueue.findIndex(x => x.queueState !== '已排期'); index >= 0 && index < activeQueue.length; index++) {
      if (pauseRequested) break;
      activeItem = activeQueue[index];
      activeItem.queueState = '处理中';
      renderQueue(); renderControls();
      log(`🚀 开始 ${index + 1}/${activeQueue.length}：${activeItem.record['tiktok本地标识']} | ${activeItem.schedule.raw}`);
      let result;
      try { result = await runOne(tab, activeItem); }
      catch (error) { result = { success: false, clicked: false, uncertain: false, reason: error.message || String(error) }; }

      if (!result.success) {
        const uncertain = !!(result.finalSubmitClicked || result.clicked || result.uncertain);
        activeItem.queueState = uncertain ? '等待人工核验' : '执行失败';
        batchBlocked = true;
        log(`⛔ 本条已停止：${result.reason || '未知错误'}；不会自动继续下一条。`);
        if (uncertain) showManualConfirmation(activeItem, result.reason || '最终预约状态不确定');
        break;
      }

      log(`✅ Threads 返回预约成功证据：${result.evidence || '已核对 Posting on 日期时间提示'}`);
      try { await writeThreadsStatus(activeItem); }
      catch (error) {
        activeItem.queueState = '预约成功，CSV待核验';
        batchBlocked = true;
        showManualConfirmation(activeItem, `Threads 后台可能已预约成功，但 CSV 写回失败：${error.message}`);
        break;
      }
      activeItem.queueState = '已排期';
      batchCompleted++;
      renderQueue();
      $('listHeader').textContent = `本批已完成 ${batchCompleted}/${activeQueue.length} 条。`;

      if (index < activeQueue.length - 1 && !pauseRequested) {
        log('预约成功提示与 CSV 写回均已确认；等待 15 秒后再处理下一条。');
        await sleep(15000);
      }
    }

    const done = activeQueue.filter(x => x.queueState === '已排期').length;
    if (done === activeQueue.length) {
      activeItem = null;
      $('listHeader').textContent = `✅ 本批完成：${done} 条 Threads 视频均已预约并写回 CSV。`;
      log(`🎉 批次完成：${done}/${activeQueue.length} 条。`);
    } else if (pendingConfirmation) {
      $('listHeader').textContent = `批次暂停：${done} 条完成，当前一条等待人工核验。`;
    } else if (pauseRequested) {
      $('listHeader').textContent = `已暂停：${done} 条完成，其余尚未处理。`;
      log('⏸ 已按要求暂停；当前行不会自动重新预约。');
    } else if (batchBlocked) {
      $('listHeader').textContent = '批次已停止；请检查日志和 Threads Drafts，不会自动重试。';
    }
  } catch (error) {
    batchBlocked = true;
    log(`❌ 批次停止：${error.message || String(error)}`);
    $('listHeader').textContent = '批次已停止；没有自动重试当前视频。';
  } finally {
    if (debuggerLease?.port) {
      try { debuggerLease.port.disconnect(); log('✅ 已释放本批次使用的浏览器调试连接。'); }
      catch (error) { log(`⚠️ 释放浏览器调试连接时出现提示：${error.message || String(error)}`); }
    }
    running = false; renderQueue(); renderControls();
  }
}

async function confirmManualSuccess() {
  if (!pendingConfirmation || running) return;
  const item = pendingConfirmation;
  const ok = window.confirm(`确认这条内容已在 Threads Drafts 中成功预约？\n\n${item.record['tiktok本地标识']}\n${item.schedule.raw}\n\n请先在 Threads 中看到对应预约时间。`);
  if (!ok) return;
  try {
    await writeThreadsStatus(item);
    item.queueState = '已排期';
    hideManualConfirmation();
    batchBlocked = true;
    activeItem = null;
    renderQueue();
    $('listHeader').textContent = '人工核验的 Threads 预约已写回 CSV；批次保持暂停。';
    log('已按人工核验结果写回状态；不会自动启动下一条。');
  } catch (error) { log(`❌ 人工核验后的 CSV 写回仍失败：${error.message}`); }
  renderControls();
}
function keepPending() {
  if (!pendingConfirmation) return;
  log(`本条保持未排期：${pendingConfirmation.record['tiktok本地标识']}。不会重试或继续后续视频。`);
  if (activeItem) activeItem.queueState = '结果待核验';
  hideManualConfirmation();
  activeQueue = []; activeItem = null; batchBlocked = true;
  $('queueList').innerHTML = '';
  $('listHeader').textContent = '已停止。请人工核对 Threads Drafts 后，再重新检查剩余任务。';
  renderControls();
}
function requestPause() {
  if (!running) return;
  pauseRequested = true;
  log('⏸ 已收到暂停请求；当前内容完成或进入人工核验后停止，不会中断正在执行的页面步骤。');
}

$('pickCsvBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    const [handle] = await window.showOpenFilePicker({ types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }] });
    csvFileHandle = handle; activeQueue = []; activeItem = null; batchBlocked = false; hideManualConfirmation();
    await readCsv();
    log('CSV 已加载；排期只读取 threads排期，状态只写 threads发布状态，描述读取 tiktok视频描述 并删除最后一行纯标签。其他平台字段不参与修改。排期按 GMT+8 解释。');
    $('listHeader').textContent = 'CSV 已就绪，请选择素材目录。';
    renderQueue(); renderControls();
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
  catch (error) {
    activeQueue = []; activeItem = null; batchBlocked = false; renderQueue();
    $('listHeader').textContent = '批次预检查失败；没有开始上传。';
    log(`❌ 预检查失败：${error.message}`);
  }
  renderControls();
});
$('reloadBtn').addEventListener('click', async () => {
  if (running || pendingConfirmation) return;
  try { await loadBatch(); } catch (error) { log(`重新检查失败：${error.message}`); }
  renderControls();
});
$('maxVideosInput').addEventListener('change', () => {
  const n = Number($('maxVideosInput').value);
  $('maxVideosInput').value = String(Number.isInteger(n) ? Math.min(10, Math.max(1, n)) : 1);
  if (activeQueue.length && !running) {
    activeQueue = []; activeItem = null; batchBlocked = false; $('queueList').innerHTML = '';
    $('listHeader').textContent = '处理数量已更改，请重新检查本批待预约。';
  }
  renderControls();
});
$('runBtn').addEventListener('click', startTask);
$('pauseBtn').addEventListener('click', requestPause);
$('confirmSuccessBtn').addEventListener('click', confirmManualSuccess);
$('keepPendingBtn').addEventListener('click', keepPending);
$('copyLogBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(logHistory.join('\n') || '暂无日志'); log('运行日志已复制。'); }
  catch (error) { log(`复制日志失败：${error.message}`); }
});
renderControls();
