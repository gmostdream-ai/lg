import { safeText } from './csv_manager.js';
import { loadListingMetadata } from './metadata_loader.js';
import { resolveListingAssets } from './asset_resolver.js';

const READY_STATUS = '待发布';
const READY_ASSET_STATUS = '可上传';

export function deriveListingSettings(record) {
  const range = String(record.product_range ?? '').trim();
  const match = range.match(/^(\d+)-(\d+)$/);
  if (!match) throw new Error(`商品范围格式不正确：${range}`);

  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < 0 || end > 99) {
    throw new Error(`商品范围不合理：${range}`);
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
    throw new Error(`当前正式商品没有配置年级规则：${range}`);
  }

  const tags = ['Activities', 'Centers', 'Homeschool', 'Printables', 'Worksheets'];
  const languageCode = String(record.language_code ?? '').trim().toLowerCase();
  if (languageCode === 'es') tags.push('En español');
  if (languageCode === 'fr') tags.push('En français');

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

export function classifyCsvRecords(records) {
  const result = {
    candidates: [],
    historical: [],
    alreadyPublished: [],
    otherStatus: [],
    assetNotReady: [],
    duplicateIds: []
  };

  const idCounts = new Map();
  for (const record of records) {
    const id = safeText(record.listing_id);
    if (id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }

  for (const record of records) {
    const status = safeText(record.tpt_status);
    const assetStatus = safeText(record.asset_check);
    if (record.product_range === '0-10' || assetStatus.includes('历史商品')) {
      result.historical.push(record);
      continue;
    }
    if (status === '已发布') {
      result.alreadyPublished.push(record);
      continue;
    }
    if (status !== READY_STATUS) {
      result.otherStatus.push(record);
      continue;
    }
    if (assetStatus !== READY_ASSET_STATUS) {
      result.assetNotReady.push(record);
      continue;
    }
    if (!safeText(record.listing_id) || idCounts.get(safeText(record.listing_id)) !== 1) {
      result.duplicateIds.push(record);
      continue;
    }
    result.candidates.push(record);
  }

  result.candidates.sort((a, b) => {
    const rangeA = Number(String(a.product_range).split('-')[0]);
    const rangeB = Number(String(b.product_range).split('-')[0]);
    return rangeA - rangeB || Number(a.language_order) - Number(b.language_order);
  });

  return result;
}

export async function preflightRecord(record, rootHandle, metadataCache) {
  const errors = [];
  const warnings = [];
  let metadata = null;
  let assets = null;
  let settings = null;

  try {
    metadata = await loadListingMetadata(record, rootHandle, metadataCache);
  } catch (error) {
    errors.push(error.message || String(error));
  }

  try {
    assets = await resolveListingAssets(record, rootHandle);
  } catch (error) {
    errors.push(error.message || String(error));
  }

  try {
    settings = deriveListingSettings(record);
  } catch (error) {
    errors.push(error.message || String(error));
  }

  const requiredText = ['listing_id', 'product_range', 'language_code', 'language_name'];
  for (const field of requiredText) {
    if (!safeText(record[field])) errors.push(`CSV 字段 ${field} 为空。`);
  }

  if (record.product_range !== '11-20' && !/^\d+-\d+$/.test(String(record.product_range))) {
    warnings.push('商品范围不是标准的数字区间格式。');
  }

  return {
    record,
    metadata,
    assets,
    settings,
    errors,
    warnings,
    ok: errors.length === 0
  };
}
