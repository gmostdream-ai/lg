let csvFileHandle = null;
let dirHandle = null;
let csvHeaders = [];
let csvRows = [];
let activeItem = null;
let pendingConfirmation = null;
let running = false;
let batchRunning = false;
let batchStopRequested = false;
let batchTabId = null;
let logHistory = [];

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const COVER_DIR = '剪映封面1080x1920素材jpg'.toLowerCase();

function log(message) {
  const stamp = new Date().toTimeString().slice(0, 8);
  logHistory.push(`[${stamp}] ${message}`);
  if (logHistory.length > 1000) logHistory = logHistory.slice(-1000);
  $('logBox').textContent = logHistory.join('\n');
  $('logBox').scrollTop = $('logBox').scrollHeight;
}
function safeStr(value) {
  const result = String(value ?? '').trim();
  return result.toLowerCase() === 'nan' ? '' : result;
}
function parseCSV(text) {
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
  return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}
function csvCell(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function parseSchedule(raw) {
  const text = safeStr(raw);
  const m = text.match(/^(?:(\d+)-)?(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
  if (!m) return null;
  const year = +m[2], month = +m[3], day = +m[4], hour = +m[5], minute = +m[6];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const valid = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (valid.getUTCFullYear() !== year || valid.getUTCMonth() !== month - 1 || valid.getUTCDate() !== day ||
      valid.getUTCHours() !== hour || valid.getUTCMinutes() !== minute) return null;
  const localTarget = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (localTarget.getTime() <= Date.now()) return null;
  return { raw: text, year, month, day, hour, minute, date: `${m[2]}-${m[3]}-${m[4]}`, sortKey: localTarget.getTime() };
}

async function readCsv() {
  const file = await csvFileHandle.getFile();
  const raw = await file.text();
  const matrix = parseCSV(raw);
  if (matrix.length < 2) throw new Error('CSV 至少需要表头和一行数据。');
  csvHeaders = matrix[0].map(v => v.trim());
  const required = ['s1渲染状态', '主题英文名', 'tiktok视频描述', 'tiktok本地标识', 'meta排期'];
  const missing = required.filter(k => !csvHeaders.includes(k));
  if (missing.length) throw new Error(`CSV 缺少必要列：${missing.join('、')}`);
  csvRows = matrix.slice(1).map((cols, i) => {
    const record = { _rowIndex: i, _csvNum: i + 1 };
    csvHeaders.forEach((h, j) => { record[h] = cols[j] ?? ''; });
    return record;
  });
  $('csvInfo').textContent = `已加载：${file.name}（${csvRows.length} 条记录）`;
}

function getCandidates() {
  const duplicateCounts = new Map();
  for (const row of csvRows) {
    const id = safeStr(row['tiktok本地标识']);
    if (id) duplicateCounts.set(id, (duplicateCounts.get(id) || 0) + 1);
  }
  const candidates = [];
  const skipped = { done: 0, otherStatus: 0, noSchedule: 0, badSchedule: 0, notRendered: 0, duplicate: 0, incomplete: 0 };
  for (const row of csvRows) {
    const fbStatus = safeStr(row['facebook发布状态']);
    if (fbStatus === '已排期') { skipped.done++; continue; }
    if (fbStatus) { skipped.otherStatus++; continue; }
    const rawSchedule = safeStr(row['meta排期']);
    if (!rawSchedule) { skipped.noSchedule++; continue; }
    const schedule = parseSchedule(rawSchedule);
    if (!schedule) { skipped.badSchedule++; continue; }
    if (safeStr(row['s1渲染状态']) !== '渲染成功') { skipped.notRendered++; continue; }
    const localId = safeStr(row['tiktok本地标识']);
    if (!localId || duplicateCounts.get(localId) !== 1) { skipped.duplicate++; continue; }
    if (!safeStr(row['主题英文名']) || !safeStr(row['tiktok视频描述'])) { skipped.incomplete++; continue; }
    candidates.push({ record: row, schedule });
  }
  candidates.sort((a, b) => a.schedule.sortKey - b.schedule.sortKey);
  return { candidates, skipped };
}

function getTargetSpec(record) {
  const localId = safeStr(record['tiktok本地标识']);
  const theme = safeStr(record['主题英文名']);
  const numberMatch = localId.match(/(\d+)$/);
  const folderMatch = localId.match(/^(\d+-[^（(]+)/);
  if (!numberMatch) throw new Error('tiktok本地标识末尾没有数字，无法定位视频和封面。');
  if (!folderMatch) throw new Error(`无法从本地标识提取主题目录前缀：${localId}`);
  if (!theme) throw new Error('主题英文名为空。');
  const number = numberMatch[1].padStart(2, '0');
  const base = `${theme}-${number}`;
  return {
    themePrefix: folderMatch[1].trim().toLowerCase(),
    videoName: `${base}-s1.mp4`.toLowerCase(),
    videoParent: base.toLowerCase(),
    coverName: `${number}.jpg`.toLowerCase()
  };
}
async function findThemeDir(root, prefix) {
  const found = [];
  for await (const [name, entry] of root.entries()) {
    if (entry.kind === 'directory' && name.toLowerCase().startsWith(prefix)) found.push(entry);
  }
  if (found.length !== 1) throw new Error(`主题目录前缀匹配到 ${found.length} 个文件夹；必须唯一。`);
  return found[0];
}
async function findVideos(handle, spec, parent = '', path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const next = path ? `${path}/${name}` : name;
    if (entry.kind === 'file' && name.toLowerCase() === spec.videoName && parent.toLowerCase() === spec.videoParent) {
      found.push({ path: next, file: await entry.getFile() });
    } else if (entry.kind === 'directory') {
      found.push(...await findVideos(entry, spec, name, next));
    }
  }
  return found;
}
async function findCovers(handle, target, path = '') {
  const found = [];
  for await (const [name, entry] of handle.entries()) {
    const next = path ? `${path}/${name}` : name;
    const preferred = next.split(/[\\/]/).some(part => part.toLowerCase() === COVER_DIR);
    if (entry.kind === 'file' && preferred && name.toLowerCase() === target) found.push({ path: next, file: await entry.getFile() });
    else if (entry.kind === 'directory') found.push(...await findCovers(entry, target, next));
  }
  return found;
}
async function resolveAssets(record) {
  const spec = getTargetSpec(record);
  const themeDir = await findThemeDir(dirHandle, spec.themePrefix);
  const videos = await findVideos(themeDir, spec);
  if (videos.length !== 1) throw new Error(`${spec.videoName} 在预期主题目录中匹配到 ${videos.length} 个文件，必须唯一。`);
  if (!videos[0].file.size || !/\.mp4$/i.test(videos[0].file.name)) throw new Error('匹配到的视频文件无效或不是 MP4。');
  const covers = await findCovers(themeDir, spec.coverName);
  if (covers.length !== 1) throw new Error(`「${COVER_DIR}」目录内 ${spec.coverName} 匹配到 ${covers.length} 张，必须唯一。`);
  const coverFile = covers[0].file;
  if (!/\.jpe?g$/i.test(coverFile.name) || (coverFile.type && !/^image\/(jpeg|jpg)$/i.test(coverFile.type))) throw new Error('匹配到的封面不是有效 JPG。');
  const bitmap = await createImageBitmap(coverFile);
  const dimensions = { width: bitmap.width, height: bitmap.height };
  bitmap.close?.();
  if (dimensions.width !== 1080 || dimensions.height !== 1920) throw new Error(`封面尺寸为 ${dimensions.width}×${dimensions.height}，必须为 1080×1920。`);
  return { videoFile: videos[0].file, videoPath: videos[0].path, coverFile, coverPath: covers[0].path, coverDimensions: dimensions };
}

async function ensureCsvPermission() {
  let permission = 'granted';
  if (csvFileHandle.queryPermission) permission = await csvFileHandle.queryPermission({ mode: 'readwrite' });
  if (permission !== 'granted' && csvFileHandle.requestPermission) permission = await csvFileHandle.requestPermission({ mode: 'readwrite' });
  if (permission !== 'granted') throw new Error('没有获得 CSV 写入权限。');
}
async function writeFacebookStatus(item) {
  await ensureCsvPermission();
  const localId = safeStr(item.record['tiktok本地标识']);
  const beforeFile = await csvFileHandle.getFile();
  const raw = await beforeFile.text();
  const hadBom = raw.charCodeAt(0) === 0xfeff;
  const matrix = parseCSV(raw);
  if (matrix.length < 2) throw new Error('当前 CSV 没有有效数据行。');
  const originalHeaders = matrix[0].map(h => h.trim());
  const originalMatrix = matrix.map(row => [...row]);
  const headers = [...originalHeaders];
  const idCol = headers.indexOf('tiktok本地标识');
  if (idCol < 0) throw new Error('当前 CSV 缺少 tiktok本地标识 列。');
  let statusCol = headers.indexOf('facebook发布状态');
  if (statusCol < 0) { headers.push('facebook发布状态'); statusCol = headers.length - 1; }
  const matches = [];
  for (let i = 1; i < matrix.length; i++) {
    while (matrix[i].length < headers.length - (statusCol < headers.length - 1 ? 1 : 0)) matrix[i].push('');
    if (safeStr(matrix[i][idCol]) === localId) matches.push(i);
  }
  if (matches.length !== 1) throw new Error(`最新 CSV 中「${localId}」匹配到 ${matches.length} 行，拒绝写回。`);
  const rowIndex = matches[0];
  if (statusCol < matrix[rowIndex].length && safeStr(matrix[rowIndex][statusCol]) && safeStr(matrix[rowIndex][statusCol]) !== '已排期') {
    throw new Error(`当前记录 facebook发布状态 已有内容「${matrix[rowIndex][statusCol]}」，拒绝覆盖。`);
  }
  if (safeStr(matrix[rowIndex][statusCol]) === '已排期') {
    log(`CSV 中 ${localId} 已经是已排期，无需再次写入。`);
    return;
  }
  // Check that no other process changed the CSV between the read and write setup.
  const checkFile = await csvFileHandle.getFile();
  const checkRaw = await checkFile.text();
  if (checkRaw !== raw || checkFile.lastModified !== beforeFile.lastModified || checkFile.size !== beforeFile.size) {
    throw new Error('CSV 在读取与写回之间被其他程序修改；为避免覆盖，停止写入。');
  }
  matrix[0] = headers;
  for (const row of matrix.slice(1)) {
    while (row.length < headers.length) row.push('');
  }
  matrix[rowIndex][statusCol] = '已排期';
  const output = matrix.map(row => headers.map((_, i) => csvCell(row[i] ?? '')).join(',')).join('\r\n') + '\r\n';
  const writable = await csvFileHandle.createWritable();
  try {
    await writable.write(hadBom ? `\uFEFF${output}` : output);
    await writable.close();
  } catch (error) {
    try { await writable.abort(); } catch {}
    throw error;
  }
  const saved = await csvFileHandle.getFile();
  const savedMatrix = parseCSV(await saved.text());
  const savedHeaders = savedMatrix[0]?.map(h => h.trim()) || [];
  const savedIdCol = savedHeaders.indexOf('tiktok本地标识');
  const savedStatusCol = savedHeaders.indexOf('facebook发布状态');
  const savedRows = savedMatrix.slice(1).filter(row => safeStr(row[savedIdCol]) === localId);
  if (savedRows.length !== 1 || safeStr(savedRows[0][savedStatusCol]) !== '已排期') {
    throw new Error('CSV 写回后复核失败；请检查文件，不要重新预约。');
  }
  if (savedMatrix.length !== originalMatrix.length) throw new Error('CSV 写回后行数发生变化；请立即检查文件。');
  for (let r = 1; r < originalMatrix.length; r++) {
    for (let c = 0; c < originalHeaders.length; c++) {
      const header = originalHeaders[c];
      if (header === 'facebook发布状态') continue;
      const beforeValue = originalMatrix[r][c] ?? '';
      const afterCol = savedHeaders.indexOf(header);
      const afterValue = afterCol >= 0 ? (savedMatrix[r]?.[afterCol] ?? '') : undefined;
      if (beforeValue !== afterValue) throw new Error(`CSV 写回后其他字段发生变化：第 ${r + 1} 行「${header}」。请立即检查文件。`);
    }
  }
  log(`✅ 已复核 CSV：${localId} 的 facebook发布状态=已排期。原有其他字段和平台状态逐行保持不变。`);
  await readCsv();
}

function updateButtons() {
  const busy = running;
  $('pickCsvBtn').disabled = busy;
  $('pickDirBtn').disabled = busy;
  $('checkBtn').disabled = busy || !csvFileHandle || !dirHandle || !!pendingConfirmation;
  $('runBtn').disabled = busy || !activeItem || !!pendingConfirmation;
  $('reloadBtn').disabled = busy || !csvFileHandle || !dirHandle || !!pendingConfirmation;
  $('batchCount').disabled = busy || !!pendingConfirmation;
  $('startBatchBtn').disabled = busy || !csvFileHandle || !dirHandle || !!pendingConfirmation;
  $('stopBatchBtn').disabled = !batchRunning;
}
function showItem(item) {
  if (!item) { $('itemBox').textContent = '尚未加载任务'; return; }
  $('itemBox').innerHTML = '';
  const title = document.createElement('div');
  title.className = 'item-title';
  title.textContent = `${item.record['主题英文名']} | ${item.record['tiktok本地标识']}`;
  const meta = document.createElement('div');
  meta.className = 'item-meta';
  meta.textContent = `CSV 行：${item.record._csvNum}\n排期（Asia/Shanghai）：${item.schedule.raw}\n描述：${safeStr(item.record['tiktok视频描述']).length} 字符\nMP4：${item.assets.videoFile.name}\nJPG：${item.assets.coverFile.name}（1080×1920）\n视频路径：${item.assets.videoPath}\n封面路径：${item.assets.coverPath}`;
  $('itemBox').append(title, meta);
}
async function checkNext() {
  if (!csvFileHandle || !dirHandle) throw new Error('请先选择 CSV 和素材目录。');
  if (Intl.DateTimeFormat().resolvedOptions().timeZone !== 'Asia/Shanghai') throw new Error(`当前浏览器时区为 ${Intl.DateTimeFormat().resolvedOptions().timeZone}，预期 Asia/Shanghai；为避免排期偏移，停止。`);
  activeItem = null;
  showItem(null);
  await readCsv();
  const { candidates, skipped } = getCandidates();
  log(`候选检查：可用 ${candidates.length} 条；已完成 ${skipped.done}，其他 FB 状态 ${skipped.otherStatus}，无排期 ${skipped.noSchedule}，排期无效/已过期 ${skipped.badSchedule}，未渲染 ${skipped.notRendered}，本地标识重复 ${skipped.duplicate}，信息不完整 ${skipped.incomplete}。`);
  if (!candidates.length) {
    $('candidateInfo').textContent = '没有符合条件的 Facebook 待预约记录。';
    $('runBtn').disabled = true;
    return;
  }
  const candidate = candidates[0];
  log(`开始预检最早的一条：${candidate.record['tiktok本地标识']} | ${candidate.schedule.raw}`);
  candidate.assets = await resolveAssets(candidate.record);
  activeItem = candidate;
  $('candidateInfo').textContent = `已预检 1 条。待预约记录：${candidate.record['tiktok本地标识']}`;
  showItem(activeItem);
  log(`✅ 素材预检通过：${candidate.assets.videoFile.name}（${(candidate.assets.videoFile.size / 1024 / 1024).toFixed(2)} MB）+ ${candidate.assets.coverFile.name}（1080×1920）。`);
}

async function connectFacebook(tabId) {
  // Idempotently ensure the current content-script version is present in this tab.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
    world: 'ISOLATED'
  });
  return await new Promise(resolve => {
    let port = null, settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); if (!value.port) { try { port?.disconnect(); } catch {} } resolve(value); };
    try { port = chrome.tabs.connect(tabId, { name: 'facebook-reels-workflow' }); }
    catch (error) { finish({ reason: error.message }); return; }
    const timer = setTimeout(() => finish({ reason: '等待 Facebook 页面脚本 ready 超时。请刷新 Facebook 页面。' }), 8000);
    port.onMessage.addListener(message => {
      if (message?.type === 'ready' && message.scriptVersion === '0.1.5') {
        finish({ port, href: message.href, timezone: message.timezone, stage: message.stage, composerReady: message.composerReady, diagnostics: message.diagnostics });
      }
    });
    port.onDisconnect.addListener(() => finish({ reason: chrome.runtime.lastError?.message || '页面连接已断开' }));
  });
}

async function runCurrentItem({ fromBatch = false } = {}) {
  if ((!fromBatch && running) || !activeItem) return { success: false, reason: '当前没有可执行任务。' };
  if (Intl.DateTimeFormat().resolvedOptions().timeZone !== 'Asia/Shanghai') throw new Error('浏览器时区不是 Asia/Shanghai。');
  const tab = fromBatch && batchTabId ? await chrome.tabs.get(batchTabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab?.id || !/^https:\/\/www\.facebook\.com\//i.test(String(tab.url || ''))) throw new Error('请切换到 www.facebook.com，并打开原生 Reels 创建弹窗。');
  const wasRunning = running;
  running = true;
  updateButtons();
  const item = activeItem;
  try {
    log(`🚀 开始 Facebook 单条预约：${item.record['tiktok本地标识']} | ${item.schedule.raw}`);
    const ready = await connectFacebook(tab.id);
    if (!ready.port) throw new Error(`连接 Facebook 页面失败：${ready.reason}`);
    if (!/^https:\/\/www\.facebook\.com\//i.test(ready.href || '')) { ready.port.disconnect(); throw new Error(`当前页面域名异常：${ready.href}`); }
    if (ready.timezone !== 'Asia/Shanghai') { ready.port.disconnect(); throw new Error(`Facebook 页面报告时区为 ${ready.timezone}，预期 Asia/Shanghai。`); }
    if (!ready.composerReady) {
      ready.port.disconnect();
      throw new Error(`当前不是 Facebook 原生 Reels「创建 Reels」第一页。每次任务都从第一页重新上传。请关闭当前 Reels 弹窗、刷新 Facebook 页面，再打开新的空白创建弹窗。${ready.diagnostics ? ` 当前页面：${ready.diagnostics}` : ''}`);
    }
    const payload = {
      localId: safeStr(item.record['tiktok本地标识']),
      caption: String(item.record['tiktok视频描述'] ?? ''),
      schedule: item.schedule,
      expectedPageName: 'ZBookHub'
    };
    const taskResult = await new Promise(resolve => {
      let settled = false, finalSubmitClicked = false;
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
        uncertain: finalSubmitClicked,
        reason: finalSubmitClicked
          ? '最终「定时」按钮已点击，但等待成功状态超时。请到 Facebook 计划内容中核实，不要再次提交。'
          : 'Facebook 页面任务超时，未确认最终提交。'
      }), 15 * 60 * 1000);
      ready.port.onMessage.addListener(async message => {
        if (message?.type === 'progress') { log(`[Facebook 页面] ${message.message}`); return; }
        if (message?.type === 'before-submit') {
          if (fromBatch && batchRunning) {
            log(`批量任务：最终预检已通过，自动授权一次性提交 ${payload.localId}；不弹出逐条确认框。`);
            try { ready.port.postMessage({ type: 'authorize-submit', approved: true }); }
            catch { finish({ success: false, reason: '最终提交授权消息发送失败。' }); }
            return;
          }
          const approved = window.confirm(
            `即将提交 Facebook Reels 预约：\n\n${payload.localId}\n${item.schedule.raw}\n\n` +
            `描述：${payload.caption.length} 字符\n封面：${item.assets.coverFile.name}\n\n` +
            `请确认 Facebook 当前发布身份确实是「ZBookHub」公共主页，并确认文案、封面、排期正确；同时确认「自动添加字幕」处于关闭状态。\n\n确认后插件只点击一次「定时」。`
          );
          try { ready.port.postMessage({ type: 'authorize-submit', approved }); } catch { finish({ success: false, reason: '最终提交授权消息发送失败。' }); }
          if (!approved) log('用户取消最终提交；页面会保留在提交前，不写回 CSV。');
          return;
        }
        if (message?.type === 'final-submit-clicked') { finalSubmitClicked = true; log('⚠️ 最终「定时」按钮已点击一次；仅等待页面结果，不会重复点击。'); return; }
        if (message?.type === 'done') {
          const result = message.result || {};
          finalSubmitClicked = finalSubmitClicked || !!result.finalSubmitClicked;
          if (result.success) {
            log(`✅ Facebook 页面报告预约成功：${result.evidence || '成功状态提示'}`);
            try {
              await writeFacebookStatus(item);
              $('candidateInfo').textContent = '当前记录已完成并写回 facebook发布状态=已排期。';
              activeItem = null;
              showItem(null);
              finish({ success: true });
            } catch (error) {
              showManualConfirmation(item, `页面已返回预约成功，但 CSV 写回未完成：${error.message}`);
              finish({ success: false, finalSubmitClicked: true, uncertain: true, reason: error.message });
            }
          } else {
            if (result.finalSubmitClicked || finalSubmitClicked || result.uncertain) {
              showManualConfirmation(item, result.reason || '最终提交状态不确定');
            }
            log(`⛔ Facebook 任务停止：${result.reason || '未取得预约成功证据'}`);
            finish({ success: false, finalSubmitClicked: !!(result.finalSubmitClicked || finalSubmitClicked), uncertain: !!result.uncertain, reason: result.reason });
          }
        }
      });
      ready.port.onDisconnect.addListener(() => {
        if (!settled) {
          if (finalSubmitClicked) showManualConfirmation(item, '最终「定时」按钮已点击后页面连接中断，预约状态不确定。');
          finish({ success: false, finalSubmitClicked, uncertain: finalSubmitClicked, reason: finalSubmitClicked ? '最终提交后页面通信中断。' : '最终提交前页面通信中断。' });
        }
      });
      try {
        ready.port.postMessage({ type: 'run-facebook-v0.1.5', payload, videoFile: item.assets.videoFile, coverFile: item.assets.coverFile });
        log(`已通过扩展消息传递原始 File 对象：${item.assets.videoFile.name} + ${item.assets.coverFile.name}；不使用 Base64。`);
      } catch (error) {
        finish({ success: false, finalSubmitClicked: false, reason: `发送媒体文件失败：${error.message}` });
      }
    });
    return taskResult;
  } finally {
    running = wasRunning;
    updateButtons();
  }
}

async function waitForTabComplete(tabId, timeoutMs = 30000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === 'complete' && /^https:\/\/www\.facebook\.com\//i.test(current.url || '')) return current;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpdated); reject(new Error('返回 Facebook 首页加载超时。')); }, timeoutMs);
    function onUpdated(updatedId, changeInfo, tab) {
      if (updatedId !== tabId) return;
      if (changeInfo.status === 'complete' && /^https:\/\/www\.facebook\.com\//i.test(tab.url || '')) {
        clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpdated); resolve(tab);
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function openNextReelsComposer(tabId) {
  log('本条 CSV 已安全写回；正在返回 Facebook 首页，准备打开下一条 Reels。');
  await chrome.tabs.update(tabId, { url: 'https://www.facebook.com/' });
  await waitForTabComplete(tabId);
  const clickResult = await chrome.scripting.executeScript({
    target: { tabId }, world: 'ISOLATED',
    func: async () => {
      const visible = el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return el.isConnected && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0 && r.width > 0 && r.height > 0; };
      const deadline = Date.now() + 20000;
      let matches = [];
      while (Date.now() < deadline) {
        matches = [...document.querySelectorAll('[role="button"][aria-label="Reels"]')].filter(visible);
        if (matches.length > 1) return { ok: false, reason: `首页 aria-label=Reels 按钮匹配到 ${matches.length} 个，必须唯一。` };
        if (matches.length === 1) break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      if (matches.length !== 1) return { ok: false, reason: '首页等待 20 秒后仍未找到唯一可见的 aria-label=Reels 按钮。' };
      const button = matches[0];
      if (button.getAttribute('aria-disabled') === 'true' || button.disabled) return { ok: false, reason: '首页 Reels 按钮当前不可操作。' };
      button.click();
      return { ok: true };
    }
  });
  const click = clickResult?.[0]?.result;
  if (!click?.ok) throw new Error(click?.reason || '无法唯一定位并点击 Facebook 首页 Reels 按钮。');
  log('✅ 已唯一定位并点击首页 [role="button"][aria-label="Reels"]；只点击一次，正在核验创建弹窗。');
  const deadline = Date.now() + 45000;
  let last = '';
  while (Date.now() < deadline) {
    const ready = await connectFacebook(tabId);
    if (ready.port) {
      last = ready.diagnostics || ready.stage || '';
      const valid = /^https:\/\/www\.facebook\.com\//i.test(ready.href || '') && ready.timezone === 'Asia/Shanghai' && ready.composerReady;
      try { ready.port.disconnect(); } catch {}
      if (valid) { log('✅ 下一条 Reels 创建第一页已出现，专用视频输入框核验通过。'); return; }
    } else last = ready.reason || '';
    await sleep(700);
  }
  throw new Error(`点击首页 Reels 后，未能确认原生创建第一页及专用视频输入框。${last ? `最后状态：${last}` : ''}`);
}

async function runBatch() {
  if (running || batchRunning) return;
  if (!csvFileHandle || !dirHandle) throw new Error('请先选择 CSV 和素材目录。');
  const countText = String($('batchCount').value || '').trim();
  const requested = Number(countText);
  if (!/^\d+$/.test(countText) || !Number.isInteger(requested) || requested < 1 || requested > 100) throw new Error('本批数量必须是 1 到 100 之间的整数。')
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https:\/\/www\.facebook\.com\//i.test(String(tab.url || ''))) throw new Error('请先切换到 www.facebook.com，并打开空白的原生 Reels 创建第一页。');
  batchTabId = tab.id;
  batchRunning = true;
  batchStopRequested = false;
  running = true;
  updateButtons();
  let completed = 0;
  log(`========== 开始批量预约：目标 ${requested} 条 ==========`);
  log('第一条必须从已打开的空白 Reels 创建第一页开始；后续成功写回后自动回首页并点击 Reels。');
  try {
    await checkNext();
    if (!activeItem) { log('没有符合条件的待预约记录，批次结束。'); return; }
    while (completed < requested) {
      if (batchStopRequested) { log('已收到停止请求；当前任务未开始，批次安全停止。'); break; }
      if (!activeItem) { await checkNext(); if (!activeItem) { log('没有更多符合条件的待预约记录，批次提前结束。'); break; } }
      const currentId = safeStr(activeItem.record['tiktok本地标识']);
      log(`----- 批量进度 ${completed + 1}/${requested}：${currentId} -----`);
      const result = await runCurrentItem({ fromBatch: true });
      if (!result?.success) {
        log(`⛔ 批次停止：${currentId} 未能完成明确成功并安全写回。${result?.reason || ''}`);
        break;
      }
      completed++;
      $('candidateInfo').textContent = `批量进度：已完成 ${completed}/${requested} 条。`;
      if (completed >= requested) { log(`✅ 本批目标已完成：${completed}/${requested} 条。`); break; }
      if (batchStopRequested) { log('当前条已成功写回；收到停止请求，不再启动下一条。'); break; }
      await checkNext();
      if (!activeItem) { log('没有更多符合条件的待预约记录，批次提前结束。'); break; }
      await openNextReelsComposer(batchTabId);
    }
  } catch (error) {
    log(`❌ 批次中止：${error.message}`);
    $('candidateInfo').textContent = `批次已停止：${error.message}`;
  } finally {
    batchRunning = false;
    running = false;
    batchStopRequested = false;
    batchTabId = null;
    updateButtons();
    log(`========== 批量预约结束：成功写回 ${completed}/${requested} 条 ==========`);
  }
}

function showManualConfirmation(item, reason) {
  pendingConfirmation = item;
  $('manualBox').classList.remove('hidden');
  $('manualText').textContent = `本地标识：${item.record['tiktok本地标识']}\n排期：${item.schedule.raw}\n${reason}\n\n请打开 Facebook 的计划内容/日程本，确认这条 Reels 已经成功预约。只有确认成功后才写入 CSV；不要重新提交本条视频。`;
  updateButtons();
}
async function confirmManualSuccess() {
  if (!pendingConfirmation || running) return;
  const item = pendingConfirmation;
  if (!window.confirm(`确认你已经在 Facebook 计划内容中看到这条 Reels 已预约？\n\n${item.record['tiktok本地标识']}\n${item.schedule.raw}\n\n确认后只写 CSV，不会再次操作 Facebook。`)) return;
  try {
    await writeFacebookStatus(item);
    pendingConfirmation = null;
    $('manualBox').classList.add('hidden');
    activeItem = null;
    $('candidateInfo').textContent = '已人工核验预约成功，并写回 facebook发布状态=已排期。';
    showItem(null);
    log('✅ 人工核验通过：只写回 CSV，没有再次点击 Facebook 提交按钮。');
  } catch (error) {
    log(`❌ CSV 状态写回失败：${error.message}`);
    $('manualText').textContent += `\n\n写回失败：${error.message}\n请检查 CSV 文件是否被其他程序占用，然后再次点击确认按钮（只重试 CSV 写回）。`;
  }
  updateButtons();
}
function keepPending() {
  if (!pendingConfirmation) return;
  log(`本条保持未排期：${pendingConfirmation.record['tiktok本地标识']}。插件不再操作 Facebook。`);
  pendingConfirmation = null;
  $('manualBox').classList.add('hidden');
  activeItem = null;
  $('candidateInfo').textContent = '已停止；CSV 未写入已排期。请人工核对后台后再重新检查。';
  showItem(null);
  updateButtons();
}

$('pickCsvBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    const [handle] = await window.showOpenFilePicker({ types: [{ description: 'CSV 文件', accept: { 'text/csv': ['.csv'] } }] });
    csvFileHandle = handle;
    activeItem = null;
    pendingConfirmation = null;
    $('manualBox').classList.add('hidden');
    await readCsv();
    $('candidateInfo').textContent = 'CSV 已加载，请选择素材目录并检查下一条。';
    log(`CSV 已加载：${csvRows.length} 条数据。只使用 meta排期，不修改该列。`);
  } catch (error) { if (error.name !== 'AbortError') log(`选择 CSV 失败：${error.message}`); }
  updateButtons();
});
$('pickDirBtn').addEventListener('click', async () => {
  if (running) return;
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'read' });
    $('dirInfo').textContent = `已授权主题素材目录：${dirHandle.name}`;
    log(`主题素材上级目录已授权：${dirHandle.name}`);
  } catch (error) { if (error.name !== 'AbortError') log(`选择素材目录失败：${error.message}`); }
  updateButtons();
});
$('checkBtn').addEventListener('click', async () => {
  if (running) return;
  try { await checkNext(); } catch (error) { log(`❌ 预检失败：${error.message}`); $('candidateInfo').textContent = error.message; activeItem = null; showItem(null); }
  updateButtons();
});
$('reloadBtn').addEventListener('click', async () => {
  if (running || pendingConfirmation) return;
  activeItem = null;
  try { await checkNext(); } catch (error) { log(`❌ 重新检查失败：${error.message}`); }
  updateButtons();
});
$('runBtn').addEventListener('click', async () => {
  try { await runCurrentItem(); } catch (error) { log(`❌ 任务停止：${error.message}`); }
  updateButtons();
});
$('startBatchBtn').addEventListener('click', async () => {
  try { await runBatch(); } catch (error) { log(`❌ 无法启动批次：${error.message}`); }
});
$('stopBatchBtn').addEventListener('click', () => {
  if (!batchRunning) return;
  batchStopRequested = true;
  log('已请求停止批次：不会中断正在进行的 Facebook 单条任务；当前条安全结束后停止，不再启动下一条。');
  $('candidateInfo').textContent = '已请求停止；当前条完成后停止批次。';
  updateButtons();
});
$('confirmBtn').addEventListener('click', confirmManualSuccess);
$('keepBtn').addEventListener('click', keepPending);
$('copyBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(logHistory.join('\n') || '暂无日志'); log('日志已复制。'); }
  catch (error) { log(`复制日志失败：${error.message}`); }
});
updateButtons();
