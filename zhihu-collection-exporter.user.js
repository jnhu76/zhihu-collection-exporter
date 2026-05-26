// ==UserScript==
// @name              知乎收藏夹导出 Markdown ZIP
// @description       Export Zhihu collections as batched Markdown ZIP files for personal knowledge backup.
// @namespace         https://github.com/jnhu76/zhihu-collection-exporter
// @version           0.1.1
// @match             https://www.zhihu.com/collection/*
// @noframes
// @run-at            document-idle
// @homepageURL       https://github.com/jnhu76/zhihu-collection-exporter
// @supportURL        https://github.com/jnhu76/zhihu-collection-exporter/issues
// @downloadURL       https://raw.githubusercontent.com/jnhu76/zhihu-collection-exporter/main/zhihu-collection-exporter.user.js
// @updateURL         https://raw.githubusercontent.com/jnhu76/zhihu-collection-exporter/main/zhihu-collection-exporter.user.js
// @author            ZFeny, modified by JiaOoo HOoo / ChatGPT
// @license           MIT
// @grant             none
// ==/UserScript==

/*!
 * Zhihu Collection Exporter
 *
 * Original script: 知乎收藏夹批量导出为MarkDown文档
 * Original author: ZFeny
 * Original license: MIT
 *
 * This modified version adds batched ZIP export, checkpoint resume,
 * store-only ZIP writing, one-item-one-Markdown output, and frontmatter metadata.
 *
 * MIT License. Keep this notice when redistributing modified versions.
 */

/* eslint-env browser */


(function () {
  'use strict';

  const CONFIG = {
    apiLimit: 20,
    defaultBatchSize: 100,        // 安全默认值。先跑 100，稳定后可试 200。
    minBatchSize: 20,
    maxBatchSize: 500,
    delayMs: 250,
    folderName: '问题回答',
    rawFolderName: 'raw',
    maxTitleLength: 80,
  };

  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const encoder = new TextEncoder();

  // ---------- small utils ----------

  function sanitizeFileName(name, fallback = 'untitled') {
    let s = String(name || fallback)
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!s) s = fallback;
    if (s.length > CONFIG.maxTitleLength) s = s.slice(0, CONFIG.maxTitleLength).trim();
    return s;
  }

  function escapeYaml(value) {
    if (value === undefined || value === null) return '""';
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`;
  }

  function unwrapZhihuRedirect(url) {
    if (!url) return '';
    try {
      const u = new URL(url, location.origin);
      if (u.hostname === 'link.zhihu.com' && u.searchParams.get('target')) {
        return decodeURIComponent(u.searchParams.get('target'));
      }
      return u.href;
    } catch (_) {
      return url;
    }
  }

  function getCollectionId() {
    const matched = location.pathname.match(/\/collection\/(\d+)/);
    return matched ? matched[1] : '';
  }

  function getCollectionTitle() {
    const el = document.querySelector('.CollectionDetailPageHeader-title');
    let title = el ? el.innerText.trim() : '知乎收藏夹';
    title = title.replace(/生成PDF\s*仅对当前页内容进行导出/g, '').trim();
    return title || '知乎收藏夹';
  }

  function normalizeBatchSize(input) {
    let n = Number(input);
    if (!Number.isFinite(n) || n <= 0) n = CONFIG.defaultBatchSize;
    n = Math.max(CONFIG.minBatchSize, Math.min(CONFIG.maxBatchSize, Math.floor(n)));
    return Math.ceil(n / CONFIG.apiLimit) * CONFIG.apiLimit;
  }

  // ---------- state ----------

  function getStateKey(collectionId) {
    return `zhihu_md_safe_zip_state_${collectionId}`;
  }

  function getState(collectionId) {
    const raw = localStorage.getItem(getStateKey(collectionId));
    if (raw) {
      try {
        return JSON.parse(raw);
      } catch (_) {}
    }

    return {
      offset: 0,
      nextIndex: 1,
      batchNo: 1,
      exportedCount: 0,
      isEnd: false,
      batchSize: CONFIG.defaultBatchSize,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  function saveState(collectionId, state) {
    state.updatedAt = new Date().toISOString();
    localStorage.setItem(getStateKey(collectionId), JSON.stringify(state));
  }

  function clearState(collectionId) {
    localStorage.removeItem(getStateKey(collectionId));
  }

  // ---------- HTML -> Markdown ----------

  function text(node) {
    return (node.textContent || '').replace(/\u00a0/g, ' ').trim();
  }

  function parseInlineChildren(node) {
    return Array.from(node.childNodes).map(child => parseNode(child)).join('');
  }

  function parseBlockChildren(node) {
    return Array.from(node.childNodes)
      .map(child => parseNode(child))
      .filter(Boolean)
      .join('\n\n');
  }

  function parseTable(table) {
    const rows = Array.from(table.querySelectorAll('tr')).map(tr => {
      return Array.from(tr.children).map(cell => text(cell).replace(/\|/g, '\\|'));
    }).filter(row => row.length > 0);

    if (!rows.length) return '';

    const maxCols = Math.max(...rows.map(r => r.length));
    const normalized = rows.map(row => {
      const r = row.slice();
      while (r.length < maxCols) r.push('');
      return r;
    });

    const header = normalized[0];
    const sep = Array(maxCols).fill('---');
    const body = normalized.slice(1);

    return [
      `| ${header.join(' | ')} |`,
      `| ${sep.join(' | ')} |`,
      ...body.map(row => `| ${row.join(' | ')} |`)
    ].join('\n');
  }

  function parseNode(node) {
    if (!node) return '';

    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue.replace(/\s+/g, ' ');
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }

    const tag = node.tagName.toLowerCase();

    switch (tag) {
      case 'p':
        return parseInlineChildren(node).trim();

      case 'br':
        return '\n';

      case 'strong':
      case 'b':
        return `**${parseInlineChildren(node).trim()}**`;

      case 'em':
      case 'i':
        return `*${parseInlineChildren(node).trim()}*`;

      case 'del':
      case 's':
        return `~~${parseInlineChildren(node).trim()}~~`;

      case 'code': {
        const code = node.textContent || '';
        if (node.closest('pre')) return code;
        return `\`${code.replace(/`/g, '\\`')}\``;
      }

      case 'pre': {
        const code = node.textContent || '';
        return `\n\`\`\`\n${code.replace(/\n+$/g, '')}\n\`\`\`\n`;
      }

      case 'blockquote': {
        const body = parseBlockChildren(node).trim();
        return body
          .split('\n')
          .map(line => line.trim() ? `> ${line}` : '>')
          .join('\n');
      }

      case 'a': {
        const label = parseInlineChildren(node).trim() || text(node) || node.href;
        const href = unwrapZhihuRedirect(node.href || node.getAttribute('href') || '');
        return href ? `[${label}](${href})` : label;
      }

      case 'img': {
        const src = node.getAttribute('data-original')
          || node.getAttribute('data-actualsrc')
          || node.getAttribute('src')
          || '';
        const alt = node.getAttribute('alt') || '图片';
        return src ? `![${alt}](${src})` : '';
      }

      case 'figure': {
        const img = node.querySelector('img');
        const caption = node.querySelector('figcaption') ? text(node.querySelector('figcaption')) : '';
        const imgMd = img ? parseNode(img) : parseBlockChildren(node);
        return caption ? `${imgMd}\n\n> ${caption}` : imgMd;
      }

      case 'ul': {
        return Array.from(node.children)
          .filter(child => child.tagName && child.tagName.toLowerCase() === 'li')
          .map(child => `- ${parseNode(child).trim()}`)
          .join('\n');
      }

      case 'ol': {
        let i = 1;
        return Array.from(node.children)
          .filter(child => child.tagName && child.tagName.toLowerCase() === 'li')
          .map(child => `${i++}. ${parseNode(child).trim()}`)
          .join('\n');
      }

      case 'li':
        return parseInlineChildren(node).trim();

      case 'h1':
        return `# ${text(node)}`;
      case 'h2':
        return `## ${text(node)}`;
      case 'h3':
        return `### ${text(node)}`;
      case 'h4':
        return `#### ${text(node)}`;
      case 'h5':
        return `##### ${text(node)}`;
      case 'h6':
        return `###### ${text(node)}`;

      case 'table':
        return parseTable(node);

      case 'hr':
        return '---';

      default:
        return parseBlockChildren(node) || parseInlineChildren(node);
    }
  }

  function convertHtmlToMarkdown(html) {
    if (!html) return '';
    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = html;

    return Array.from(tempDiv.childNodes)
      .map(node => parseNode(node))
      .map(s => s.trim())
      .filter(Boolean)
      .join('\n\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }


  // ---------- stable identity key ----------
  // content_hash here is not a full-content MD5/SHA.
  // It is a stable identity hash built from Zhihu content metadata:
  // type + question_id + content_id(answer/article/video id) + author.
  // This is better for deduping "same collected item" across repeated exports.
  // If you need to detect body changes, add a separate body_hash later.

  function fnv1a32(input) {
    let h = 0x811c9dc5;
    const s = String(input || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function getQuestionId(content, url) {
    const direct = content?.question?.id || content?.question?.question_id || '';
    if (direct) return String(direct);

    const candidates = [
      url || '',
      content?.url || '',
      content?.excerpt_url || ''
    ];

    for (const raw of candidates) {
      const m = String(raw).match(/question\/(\d+)/);
      if (m) return m[1];
    }

    return '';
  }

  function buildSourceKey({ type, questionId, contentId, author }) {
    return [
      'zhihu',
      type || 'unknown',
      questionId || 'no-question',
      contentId || 'no-content-id',
      author || 'no-author'
    ].join(':');
  }


  // ---------- item building ----------

  function getItemIdentity(content) {
    const type = content?.type || 'unknown';
    const url = content?.url || content?.excerpt_url || '';
    const questionTitle = content?.question?.title || '';
    const title = content?.title || questionTitle || '未命名收藏';
    const author = content?.author?.name || content?.author?.url_token || '';
    const contentId = content?.id || content?.zvideo_id || '';
    const questionId = getQuestionId(content, url);
    const sourceKey = buildSourceKey({ type, questionId, contentId, author });
    const contentHash = fnv1a32(sourceKey);
    return { type, url, questionTitle, title, author, contentId, questionId, sourceKey, contentHash };
  }

  function getQualityFlags(md, rawHtml, url) {
    const flags = [];
    if (!md || md.length < 300) flags.push('short_content');
    if (/!\[.*?\]\(https?:\/\/.*?zhimg\.com/.test(md)) flags.push('remote_images');
    if (/link\.zhihu\.com\/\?target=/.test(md)) flags.push('zhihu_redirect_links');
    if (/如下[:：]\s*$/.test(md) || /代码如下[:：]\s*$/.test(md)) flags.push('possible_code_loss');
    if (!url) flags.push('missing_url');
    return flags;
  }

  function buildMarkdown(item, index, collectionTitle) {
    const content = item.content || {};
    const { type, url, questionTitle, title, author, contentId, questionId, sourceKey, contentHash } = getItemIdentity(content);
    const rawHtml = content.content || '';
    const body = convertHtmlToMarkdown(rawHtml);
    const cleanUrl = unwrapZhihuRedirect(url);
    const flags = getQualityFlags(body, rawHtml, cleanUrl);

    const mainTitle = title || questionTitle || `未命名收藏 ${index}`;
    const safeTitle = sanitizeFileName(mainTitle, `item-${index}`);

    let sections;

    if (type === 'answer') {
      sections = [
        `# ${mainTitle}`,
        `## 问题`,
        questionTitle || mainTitle,
        `## 原文链接`,
        cleanUrl ? `[内容链接](${cleanUrl})` : '无',
        `## 回答`,
        body || '> 未抓取到正文。'
      ].join('\n\n');
    } else if (type === 'article') {
      sections = [
        `# ${mainTitle}`,
        `## 原文链接`,
        cleanUrl ? `[内容链接](${cleanUrl})` : '无',
        `## 正文`,
        body || '> 未抓取到正文。'
      ].join('\n\n');
    } else if (type === 'zvideo') {
      sections = [
        `# 视频：${mainTitle}`,
        `## 原文链接`,
        cleanUrl ? `[视频链接](${cleanUrl})` : '无',
        `## 说明`,
        body || '> 视频类收藏通常只有链接和标题。'
      ].join('\n\n');
    } else {
      sections = [
        `# ${mainTitle}`,
        `## 原文链接`,
        cleanUrl ? `[内容链接](${cleanUrl})` : '无',
        `## 内容`,
        body || '> 未抓取到正文。'
      ].join('\n\n');
    }

    const frontmatter = [
      '---',
      `source: "zhihu"`,
      `collection: ${escapeYaml(collectionTitle)}`,
      `type: ${escapeYaml(type)}`,
      `title: ${escapeYaml(mainTitle)}`,
      ...(questionTitle ? [`question: ${escapeYaml(questionTitle)}`] : []),
      `author: ${escapeYaml(author)}`,
      `url: ${escapeYaml(cleanUrl)}`,
      `question_id: ${escapeYaml(questionId)}`,
      `content_id: ${escapeYaml(contentId)}`,
      `source_key: ${escapeYaml(sourceKey)}`,
      `content_hash: ${escapeYaml(contentHash)}`,
      `exported_at: ${escapeYaml(new Date().toISOString())}`,
      `status: "imported_from_zhihu_collection_api"`,
      `quality_flags:`,
      ...(flags.length ? flags.map(f => `  - ${f}`) : ['  - ok']),
      '---'
    ].join('\n');

    return {
      index,
      type,
      title: mainTitle,
      questionTitle,
      author,
      url: cleanUrl,
      questionId,
      contentId,
      sourceKey,
      contentHash,
      flags,
      fileName: `${String(index).padStart(5, '0')} - ${safeTitle}.md`,
      markdown: `${frontmatter}\n\n${sections}\n`,
      raw: item
    };
  }

  async function fetchCollectionPage(collectionId, offset, limit) {
    const response = await fetch(`/api/v4/collections/${collectionId}/items?offset=${offset}&limit=${limit}`, {
      method: 'GET',
      credentials: 'include',
      headers: new Headers({
        'accept': 'application/json, text/plain, */*'
      })
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    return response.json();
  }

  function buildIndexMarkdown(items, collectionTitle, stateSnapshot, startIndex, endIndex) {
    const lines = [
      `# 知乎收藏夹分批导出索引：${collectionTitle}`,
      '',
      `批次：${stateSnapshot.batchNo}`,
      `本批范围：${startIndex} - ${endIndex}`,
      `本批数量：${items.length}`,
      `API offset 起点：${stateSnapshot.startOffset}`,
      `导出时间：${new Date().toISOString()}`,
      '',
      '## 收藏列表',
      ''
    ];

    for (const item of items) {
      const flagText = item.flags && item.flags.length ? ` | ${item.flags.join(', ')}` : '';
      lines.push(`- [${item.title}](./${CONFIG.folderName}/${item.fileName})${flagText}`);
    }

    return lines.join('\n') + '\n';
  }

  function buildReadme(collectionTitle, items, stateSnapshot, startIndex, endIndex) {
    return [
      `# ${collectionTitle}`,
      '',
      '这是由油猴脚本分批导出的知乎收藏夹 Markdown ZIP。',
      '',
      '## 目录说明',
      '',
      `- \`${CONFIG.folderName}/\`：本批次内，一条收藏一个 Markdown 文件。`,
      '- `index.md`：本批次索引。',
      '- `raw/items.jsonl`：本批次原始 API 数据。',
      '- `raw/state.json`：导出进度快照。',
      '- `raw/failed.json`：本批次失败记录。',
      '',
      '## 批次信息',
      '',
      `- 批次：${stateSnapshot.batchNo}`,
      `- 本批范围：${startIndex} - ${endIndex}`,
      `- 本批数量：${items.length}`,
      `- API offset 起点：${stateSnapshot.startOffset}`,
      `- API offset 终点：${stateSnapshot.endOffset}`,
      `- 累计已导出：${stateSnapshot.exportedCountAfter}`,
      `- 是否已到最后：${stateSnapshot.isEndAfter ? '是' : '否'}`,
      '',
      '## 注意',
      '',
      '- 这个版本不使用 JSZip，而是手写 store-only ZIP，速度更稳定。',
      '- ZIP 内文件未压缩，所以体积可能比普通压缩包大。',
      '- 图片仍然是知乎远程链接，尚未本地化。',
      '- `quality_flags` 只是自动检测，不等于人工确认。',
      ''
    ].join('\n');
  }

  // ---------- store-only ZIP writer ----------
  // Avoid JSZip. This creates a valid zip with no compression.

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function dosDateTime(date = new Date()) {
    const year = Math.max(1980, date.getFullYear());
    const dosTime =
      (date.getHours() << 11) |
      (date.getMinutes() << 5) |
      Math.floor(date.getSeconds() / 2);
    const dosDate =
      ((year - 1980) << 9) |
      ((date.getMonth() + 1) << 5) |
      date.getDate();
    return { dosTime, dosDate };
  }

  function writeU16(view, offset, value) {
    view.setUint16(offset, value & 0xFFFF, true);
  }

  function writeU32(view, offset, value) {
    view.setUint32(offset, value >>> 0, true);
  }

  function makeLocalHeader(nameBytes, dataBytes, crc, modTime, modDate) {
    const buf = new ArrayBuffer(30 + nameBytes.length);
    const view = new DataView(buf);
    writeU32(view, 0, 0x04034b50);
    writeU16(view, 4, 20);      // version needed
    writeU16(view, 6, 0x0800);  // UTF-8 file names
    writeU16(view, 8, 0);       // store only
    writeU16(view, 10, modTime);
    writeU16(view, 12, modDate);
    writeU32(view, 14, crc);
    writeU32(view, 18, dataBytes.length);
    writeU32(view, 22, dataBytes.length);
    writeU16(view, 26, nameBytes.length);
    writeU16(view, 28, 0);
    new Uint8Array(buf, 30).set(nameBytes);
    return buf;
  }

  function makeCentralHeader(nameBytes, dataBytes, crc, modTime, modDate, localOffset) {
    const buf = new ArrayBuffer(46 + nameBytes.length);
    const view = new DataView(buf);
    writeU32(view, 0, 0x02014b50);
    writeU16(view, 4, 20);      // version made by
    writeU16(view, 6, 20);      // version needed
    writeU16(view, 8, 0x0800);  // UTF-8 file names
    writeU16(view, 10, 0);      // store only
    writeU16(view, 12, modTime);
    writeU16(view, 14, modDate);
    writeU32(view, 16, crc);
    writeU32(view, 20, dataBytes.length);
    writeU32(view, 24, dataBytes.length);
    writeU16(view, 28, nameBytes.length);
    writeU16(view, 30, 0);      // extra
    writeU16(view, 32, 0);      // comment
    writeU16(view, 34, 0);      // disk start
    writeU16(view, 36, 0);      // internal attrs
    writeU32(view, 38, 0);      // external attrs
    writeU32(view, 42, localOffset);
    new Uint8Array(buf, 46).set(nameBytes);
    return buf;
  }

  function makeEndRecord(fileCount, centralSize, centralOffset) {
    const buf = new ArrayBuffer(22);
    const view = new DataView(buf);
    writeU32(view, 0, 0x06054b50);
    writeU16(view, 4, 0);
    writeU16(view, 6, 0);
    writeU16(view, 8, fileCount);
    writeU16(view, 10, fileCount);
    writeU32(view, 12, centralSize);
    writeU32(view, 16, centralOffset);
    writeU16(view, 20, 0);
    return buf;
  }

  async function createStoreZipBlob(fileEntries, onProgress) {
    const parts = [];
    const centralParts = [];
    const { dosTime, dosDate } = dosDateTime();

    let offset = 0;

    for (let i = 0; i < fileEntries.length; i++) {
      const entry = fileEntries[i];
      const nameBytes = encoder.encode(entry.path);
      const dataBytes = encoder.encode(entry.content || '');
      const crc = crc32(dataBytes);

      const localHeader = makeLocalHeader(nameBytes, dataBytes, crc, dosTime, dosDate);
      const centralHeader = makeCentralHeader(nameBytes, dataBytes, crc, dosTime, dosDate, offset);

      parts.push(localHeader, dataBytes);
      centralParts.push(centralHeader);

      offset += localHeader.byteLength + dataBytes.byteLength;

      if (onProgress && (i % 10 === 0 || i === fileEntries.length - 1)) {
        onProgress(i + 1, fileEntries.length);
        await sleep(0); // yield to UI
      }
    }

    const centralOffset = offset;
    let centralSize = 0;

    for (const c of centralParts) {
      centralSize += c.byteLength;
      parts.push(c);
    }

    parts.push(makeEndRecord(fileEntries.length, centralSize, centralOffset));
    return new Blob(parts, { type: 'application/zip' });
  }

  async function generateAndDownloadZip({ collectionTitle, items, rawItems, failed, stateSnapshot, startIndex, endIndex, onProgress }) {
    const entries = [];

    entries.push({
      path: 'README.md',
      content: buildReadme(collectionTitle, items, stateSnapshot, startIndex, endIndex)
    });

    entries.push({
      path: 'index.md',
      content: buildIndexMarkdown(items, collectionTitle, stateSnapshot, startIndex, endIndex)
    });

    entries.push({
      path: `${CONFIG.rawFolderName}/items.jsonl`,
      content: rawItems.map(x => JSON.stringify(x)).join('\n') + '\n'
    });

    entries.push({
      path: `${CONFIG.rawFolderName}/failed.json`,
      content: JSON.stringify(failed, null, 2)
    });

    entries.push({
      path: `${CONFIG.rawFolderName}/state.json`,
      content: JSON.stringify(stateSnapshot, null, 2)
    });

    for (const item of items) {
      entries.push({
        path: `${CONFIG.folderName}/${item.fileName}`,
        content: item.markdown
      });
    }

    const blob = await createStoreZipBlob(entries, onProgress);

    const zipUrl = URL.createObjectURL(blob);
    const safeCollectionTitle = sanitizeFileName(collectionTitle);
    const zipName = `Zhihu_${safeCollectionTitle}_part${String(stateSnapshot.batchNo).padStart(3, '0')}_${String(startIndex).padStart(5, '0')}-${String(endIndex).padStart(5, '0')}.zip`;

    const a = document.createElement('a');
    a.href = zipUrl;
    a.download = zipName;
    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(zipUrl), 30000);
    return zipName;
  }

  // ---------- export flow ----------

  async function exportNextBatch(btn) {
    const collectionId = getCollectionId();
    if (!collectionId) {
      alert('没有识别到收藏夹 ID。请在 https://www.zhihu.com/collection/<id> 页面使用。');
      return;
    }

    const collectionTitle = getCollectionTitle();
    let state = getState(collectionId);

    if (state.isEnd) {
      const restart = confirm('本地进度显示已经导出完成。是否清除进度并重新开始？');
      if (!restart) return;
      clearState(collectionId);
      state = getState(collectionId);
    }

    const batchInput = prompt(
      `每批导出多少条？建议先用 100。稳定后可试 200。\n\n当前进度：offset=${state.offset}，下一条编号=${state.nextIndex}，下一批 part=${state.batchNo}`,
      String(state.batchSize || CONFIG.defaultBatchSize)
    );

    if (batchInput === null) return;

    const batchSize = normalizeBatchSize(batchInput);
    state.batchSize = batchSize;
    saveState(collectionId, state);

    const startOffset = state.offset;
    const startIndex = state.nextIndex;

    const exportedItems = [];
    const rawItems = [];
    const failed = [];

    let offset = state.offset;
    let nextIndex = state.nextIndex;
    let isEnd = false;

    btn.disabled = true;
    btn.style.backgroundColor = '#888';

    try {
      while (exportedItems.length < batchSize && !isEnd) {
        btn.textContent = `抓取中：${exportedItems.length}/${batchSize}，offset=${offset}`;

        let res;
        try {
          res = await fetchCollectionPage(collectionId, offset, CONFIG.apiLimit);
        } catch (err) {
          failed.push({ offset, error: String(err) });
          break;
        }

        const data = Array.isArray(res.data) ? res.data : [];
        if (!data.length) {
          isEnd = true;
          break;
        }

        for (const rawItem of data) {
          try {
            const item = buildMarkdown(rawItem, nextIndex, collectionTitle);
            exportedItems.push(item);
            rawItems.push(rawItem);
            nextIndex += 1;
          } catch (err) {
            failed.push({ offset, item_index: nextIndex, error: String(err), raw: rawItem });
          }
        }

        offset += CONFIG.apiLimit;
        isEnd = Boolean(res.paging && res.paging.is_end);

        await sleep(CONFIG.delayMs);
      }

      if (!exportedItems.length) {
        state.isEnd = true;
        saveState(collectionId, state);
        alert('没有抓到新的收藏。可能已经到最后，或者接口返回为空。');
        return;
      }

      const endIndex = exportedItems[exportedItems.length - 1].index;
      const exportedCountAfter = state.exportedCount + exportedItems.length;

      const stateSnapshot = {
        collectionId,
        collectionTitle,
        batchNo: state.batchNo,
        batchSize,
        startOffset,
        endOffset: offset,
        startIndex,
        endIndex,
        exportedCountBefore: state.exportedCount,
        exportedCountAfter,
        isEndBefore: state.isEnd,
        isEndAfter: isEnd,
        exportedAt: new Date().toISOString()
      };

      btn.textContent = `生成 ZIP：准备 ${exportedItems.length} 条`;

      const zipName = await generateAndDownloadZip({
        collectionTitle,
        items: exportedItems,
        rawItems,
        failed,
        stateSnapshot,
        startIndex,
        endIndex,
        onProgress: (done, total) => {
          btn.textContent = `生成 ZIP：${done}/${total} 个文件`;
        }
      });

      // ZIP 已经成功生成并触发下载后才推进进度。
      state.offset = offset;
      state.nextIndex = nextIndex;
      state.batchNo += 1;
      state.exportedCount = exportedCountAfter;
      state.isEnd = isEnd;
      saveState(collectionId, state);

      btn.style.backgroundColor = '#2cbe60';

      if (isEnd) {
        alert(`本批已下载：${zipName}\n\n已经导出到最后。累计导出：${state.exportedCount} 条。`);
      } else {
        alert(`本批已下载：${zipName}\n\n累计已导出：${state.exportedCount} 条。\n再次点击按钮可继续导出下一批。`);
      }

    } catch (err) {
      console.error(err);
      alert(`导出失败：${err.message || err}\n\n已经下载成功的批次不会受影响。可以刷新页面后继续。`);
      btn.textContent = '导出失败，点我重试';
      btn.style.backgroundColor = '#d33';
    } finally {
      btn.disabled = false;
      updateButtonText();
    }
  }

  function updateButtonText() {
    const collectionId = getCollectionId();
    const btn = document.getElementById('zhihu-md-safe-zip-exporter');
    const clearBtn = document.getElementById('zhihu-md-safe-zip-clear');
    if (!btn || !collectionId) return;

    const state = getState(collectionId);

    if (state.isEnd) {
      btn.textContent = `已完成：${state.exportedCount} 条`;
    } else if (state.exportedCount > 0) {
      btn.textContent = `导出下一批 ZIP（已 ${state.exportedCount} 条）`;
    } else {
      btn.textContent = '导出下一批 ZIP';
    }

    if (clearBtn) {
      clearBtn.textContent = '清除导出进度';
    }
  }

  function addButtons() {
    if (document.getElementById('zhihu-md-safe-zip-exporter')) return;

    const wrap = document.createElement('div');
    wrap.id = 'zhihu-md-safe-zip-wrap';
    wrap.style.position = 'fixed';
    wrap.style.top = '10px';
    wrap.style.right = '10px';
    wrap.style.zIndex = '999999';
    wrap.style.display = 'flex';
    wrap.style.flexDirection = 'column';
    wrap.style.gap = '8px';
    document.body.appendChild(wrap);

    const btn = document.createElement('button');
    btn.id = 'zhihu-md-safe-zip-exporter';
    btn.style.padding = '10px 14px';
    btn.style.backgroundColor = '#2cbe60';
    btn.style.color = 'white';
    btn.style.border = 'none';
    btn.style.borderRadius = '6px';
    btn.style.cursor = 'pointer';
    btn.style.fontSize = '14px';
    btn.style.boxShadow = '0 2px 8px rgba(0,0,0,.18)';
    btn.onclick = () => exportNextBatch(btn);
    wrap.appendChild(btn);

    const clearBtn = document.createElement('button');
    clearBtn.id = 'zhihu-md-safe-zip-clear';
    clearBtn.style.padding = '7px 10px';
    clearBtn.style.backgroundColor = '#555';
    clearBtn.style.color = 'white';
    clearBtn.style.border = 'none';
    clearBtn.style.borderRadius = '6px';
    clearBtn.style.cursor = 'pointer';
    clearBtn.style.fontSize = '12px';
    clearBtn.onclick = () => {
      const collectionId = getCollectionId();
      if (!collectionId) return;

      const ok = confirm('确认清除这个收藏夹的本地导出进度？清除后会从第 1 条重新导出。已经下载到本地的 zip 不会被删除。');
      if (!ok) return;

      clearState(collectionId);
      updateButtonText();
      alert('已清除进度。');
    };
    wrap.appendChild(clearBtn);

    updateButtonText();
  }

  addButtons();
})();
