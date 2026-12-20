import { getFileByCsvPath } from './asset_resolver.js';

export function findLanguageListing(metadata, record) {
  if (!metadata || typeof metadata !== 'object' || !Array.isArray(metadata.listings)) {
    throw new Error(`JSON 缺少 listings 数组：${record.metadata_json}`);
  }

  const matches = metadata.listings.filter(item =>
    String(item?.language_code ?? '').trim() === String(record.language_code ?? '').trim()
  );

  if (matches.length !== 1) {
    throw new Error(`JSON 中语言 ${record.language_code} 匹配到 ${matches.length} 条记录，必须唯一。`);
  }

  const listing = matches[0];
  if (metadata.product_range && String(metadata.product_range).trim() !== String(record.product_range).trim()) {
    throw new Error(`JSON 商品范围与 CSV 不一致：JSON=${metadata.product_range}，CSV=${record.product_range}`);
  }
  if (metadata.product_id && String(metadata.product_id).trim() !== String(record.product_id).trim()) {
    throw new Error(`JSON product_id 与 CSV 不一致：JSON=${metadata.product_id}，CSV=${record.product_id}`);
  }
  if (listing.language_name && String(listing.language_name).trim() !== String(record.language_name).trim()) {
    throw new Error(`JSON 语言名称与 CSV 不一致：JSON=${listing.language_name}，CSV=${record.language_name}`);
  }

  const title = String(listing.title ?? '').trim();
  const description = String(listing.description ?? '').trim();

  if (!title) throw new Error(`JSON 标题为空：${record.listing_id}`);
  if (title.length > 80) throw new Error(`标题超过 TPT 的 80 字符限制（${title.length}）：${record.listing_id}`);
  if (!description) throw new Error(`JSON Description 为空：${record.listing_id}`);

  return { listing, title, description };
}

export async function loadListingMetadata(record, rootHandle, cache) {
  const relativeKey = String(record.metadata_json ?? '').toLocaleLowerCase();
  let metadata = cache.get(relativeKey);

  if (!metadata) {
    const { file, relativePath } = await getFileByCsvPath(rootHandle, record.metadata_json);
    if (!file.name.toLowerCase().endsWith('.json')) {
      throw new Error(`元数据文件不是 JSON：${relativePath}`);
    }
    const raw = await file.text();
    try {
      metadata = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`JSON 解析失败：${relativePath}；${error.message}`);
    }
    cache.set(relativeKey, metadata);
  }

  return findLanguageListing(metadata, record);
}
