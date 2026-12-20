const MAX_ZIP_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 30 * 1024 * 1024;
const MAX_THUMB_BYTES = 4 * 1024 * 1024;

function normalizeWindowsPath(value) {
  return String(value ?? '').trim().replaceAll('/', '\\').replace(/\\+/g, '\\');
}

export function pathRelativeToSelectedRoot(absolutePath, rootName) {
  const fullPath = normalizeWindowsPath(absolutePath);
  const rootSegment = `\\${String(rootName ?? '').trim()}\\`;
  const lowerPath = fullPath.toLocaleLowerCase();
  const lowerSegment = rootSegment.toLocaleLowerCase();
  const index = lowerPath.lastIndexOf(lowerSegment);

  if (index < 0) {
    throw new Error(`路径不属于所授权目录（未找到目录段 ${rootName}）：${absolutePath}`);
  }

  const relative = fullPath.slice(index + rootSegment.length);
  if (!relative || relative.startsWith('\\') || relative.split('\\').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`CSV 中的相对路径不合法：${absolutePath}`);
  }
  return relative.split('\\');
}

export async function verifyCsvInSelectedRoot(csvHandle, rootHandle) {
  if (!csvHandle || !rootHandle) throw new Error('请先选择 CSV 和商品素材总目录。');
  const rootCsv = await rootHandle.getFileHandle('TPT_products.csv').catch(() => null);
  if (!rootCsv) throw new Error('所选目录根部没有 TPT_products.csv。请授权 E:\\亚马逊\\产品\\05TPT教师。');

  if (typeof rootCsv.isSameEntry !== 'function' || !(await rootCsv.isSameEntry(csvHandle))) {
    throw new Error('所选目录里的 TPT_products.csv 与刚才选择的 CSV 不是同一个文件。为避免路径对应错误，请重新选择正确目录。');
  }
  return true;
}

export async function getFileByCsvPath(rootHandle, absolutePath) {
  const parts = pathRelativeToSelectedRoot(absolutePath, rootHandle.name);
  let directory = rootHandle;

  for (let i = 0; i < parts.length - 1; i++) {
    directory = await directory.getDirectoryHandle(parts[i]);
  }
  const handle = await directory.getFileHandle(parts.at(-1));
  const file = await handle.getFile();
  if (!file || file.size <= 0) throw new Error(`文件不存在或为空：${absolutePath}`);
  return { file, relativePath: parts.join('\\') };
}

async function getImageDimensions(file) {
  if (typeof createImageBitmap !== 'function') return null;
  const bitmap = await createImageBitmap(file);
  const dimensions = { width: bitmap.width, height: bitmap.height };
  bitmap.close?.();
  return dimensions;
}

function requireExtension(file, extension, label) {
  if (!file.name.toLowerCase().endsWith(extension)) {
    throw new Error(`${label}扩展名不正确：${file.name}`);
  }
}

export async function resolveListingAssets(record, rootHandle) {
  const result = { files: {}, paths: {}, dimensions: {} };

  const zip = await getFileByCsvPath(rootHandle, record.resource_zip);
  requireExtension(zip.file, '.zip', '商品 ZIP');
  const zipPath = zip.relativePath.toLocaleLowerCase();
  if (!zipPath.includes(record.product_range.toLocaleLowerCase()) || !zipPath.includes(record.language_name.toLocaleLowerCase())) {
    throw new Error(`商品 ZIP 区间或语言与当前商品不匹配：${zip.relativePath}`);
  }
  if (zip.file.size > MAX_ZIP_BYTES) throw new Error(`商品 ZIP 超过 4GB：${zip.file.name}`);
  result.files.resource_zip = zip.file;
  result.paths.resource_zip = zip.relativePath;

  const preview = await getFileByCsvPath(rootHandle, record.preview_image);
  requireExtension(preview.file, '.png', 'Preview 图片');
  if (preview.file.size > MAX_PREVIEW_BYTES) throw new Error(`Preview 图片超过 30MB：${preview.file.name}`);
  const previewPath = preview.relativePath.toLocaleLowerCase();
  if (!previewPath.includes('\\us letter\\teacher answer keys\\')) {
    throw new Error(`Preview 必须来自 US Letter\\Teacher Answer Keys：${preview.relativePath}`);
  }
  if (previewPath.includes('student worksheets') || previewPath.includes('\\a4\\')) {
    throw new Error(`Preview 不能使用 Student Worksheets 或 A4：${preview.relativePath}`);
  }
  if (!previewPath.includes(record.product_range.toLocaleLowerCase()) || !previewPath.includes(record.language_name.toLocaleLowerCase())) {
    throw new Error(`Preview 区间或语言与当前商品不匹配：${preview.relativePath}`);
  }
  result.files.preview_image = preview.file;
  result.paths.preview_image = preview.relativePath;
  result.dimensions.preview_image = await getImageDimensions(preview.file);

  for (let index = 1; index <= 4; index++) {
    const column = `image_${index}`;
    const image = await getFileByCsvPath(rootHandle, record[column]);
    requireExtension(image.file, '.png', `主图 ${index}`);
    if (image.file.size > MAX_THUMB_BYTES) throw new Error(`主图 ${index} 超过 4MB：${image.file.name}`);
    const imagePath = image.relativePath.toLocaleLowerCase();
    if (!imagePath.includes(`\\主图${index}\\`.toLocaleLowerCase())) {
      throw new Error(`主图 ${index} 路径不符合主图${index}目录规则：${image.relativePath}`);
    }
    if (!imagePath.includes(record.product_range.toLocaleLowerCase()) || !imagePath.includes(record.language_name.toLocaleLowerCase())) {
      throw new Error(`主图 ${index} 区间或语言与当前商品不匹配：${image.relativePath}`);
    }
    const dimensions = await getImageDimensions(image.file);
    if (dimensions && dimensions.width !== dimensions.height) {
      throw new Error(`主图 ${index} 不是正方形：${image.file.name}（${dimensions.width}×${dimensions.height}）`);
    }
    result.files[column] = image.file;
    result.paths[column] = image.relativePath;
    result.dimensions[column] = dimensions;
  }

  return result;
}
