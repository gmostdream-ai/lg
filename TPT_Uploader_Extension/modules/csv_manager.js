export function parseCSV(source) {
  let text = String(source ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (quoted) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (quoted) throw new Error('CSV 存在未闭合的双引号，无法安全解析。');
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter(current => current.some(cell => String(cell).trim() !== ''));
}

export function rowsToRecords(matrix) {
  if (!Array.isArray(matrix) || matrix.length < 2) {
    throw new Error('CSV 至少需要表头和一条数据记录。');
  }

  const headers = matrix[0].map(value => String(value ?? '').trim());
  if (new Set(headers).size !== headers.length) {
    throw new Error('CSV 存在重复列名，不能安全处理。');
  }

  const mismatchedRows = matrix.slice(1).filter(columns => columns.length !== headers.length);
  if (mismatchedRows.length) {
    throw new Error(`CSV 有 ${mismatchedRows.length} 行的列数与表头不一致，不能安全读取。`);
  }

  const records = matrix.slice(1).map((columns, index) => {
    const record = { _rowIndex: index, _csvNum: index + 2 };
    headers.forEach((header, columnIndex) => {
      record[header] = columns[columnIndex] ?? '';
    });
    return record;
  });

  return { headers, records };
}

export function validateTptHeaders(headers) {
  const required = [
    'listing_id', 'product_range', 'language_code', 'language_name',
    'product_id', 'metadata_json', 'package_folder', 'resource_zip',
    'preview_image', 'image_1', 'image_2', 'image_3', 'image_4',
    'asset_check', 'tpt_status', 'tpt_url', 'published_at', 'last_error'
  ];
  const missing = required.filter(name => !headers.includes(name));
  if (missing.length) {
    throw new Error(`CSV 缺少必要列：${missing.join('、')}`);
  }
}

export function safeText(value) {
  const text = String(value ?? '').trim();
  return text.toLowerCase() === 'nan' ? '' : text;
}
