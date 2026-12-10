/* =========================================================
   轻词提词器 - 纯本地零依赖 Word (.docx) 解析模块
   直接解包 OOXML ZIP + word/document.xml & word/styles.xml
   支持原生 DecompressionStream 与纯 JS RFC 1951 Inflate 兜底
   ========================================================= */
(function (global) {
  'use strict';

  const NS = (global.LitePrompter = global.LitePrompter || {});

  const MAX_DOCX_XML_BYTES = 12 * 1024 * 1024; // 防 ZIP 炸弹：单个 XML 解压上限 12 MB
  const MAX_DOCX_ENTRIES = 2048;

  /* ==================== 工具：小端读取与字节解码 ==================== */
  function readU16(bytes, off) {
    return bytes[off] | (bytes[off + 1] << 8);
  }

  function readU32(bytes, off) {
    return (
      (bytes[off] |
        (bytes[off + 1] << 8) |
        (bytes[off + 2] << 16) |
        (bytes[off + 3] << 24)) >>>
      0
    );
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function isOle2LegacyDoc(bytes) {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0xd0 &&
      bytes[1] === 0xcf &&
      bytes[2] === 0x11 &&
      bytes[3] === 0xe0 &&
      bytes[4] === 0xa1 &&
      bytes[5] === 0xb1 &&
      bytes[6] === 0x1a &&
      bytes[7] === 0xe1
    );
  }

  /* ==================== 纯 JS RFC 1951 Deflate-Raw 解压兜底 ==================== */
  const LEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
  ];
  const LEN_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
  ];
  const DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
  ];
  const DIST_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
  ];
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function buildHuffmanTable(lengths) {
    let maxBits = 0;
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] > maxBits) maxBits = lengths[i];
    }
    if (maxBits === 0) return { maxBits: 0, counts: new Int32Array(1), symbols: new Int32Array(0) };

    const counts = new Int32Array(maxBits + 1);
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] > 0) counts[lengths[i]] += 1;
    }

    const offsets = new Int32Array(maxBits + 1);
    let total = 0;
    for (let b = 1; b <= maxBits; b++) {
      offsets[b] = total;
      total += counts[b];
    }

    const symbols = new Int32Array(total);
    for (let sym = 0; sym < lengths.length; sym++) {
      const len = lengths[sym];
      if (len > 0) {
        symbols[offsets[len]] = sym;
        offsets[len] += 1;
      }
    }
    return { maxBits: maxBits, counts: counts, symbols: symbols };
  }

  let FIXED_LIT_TABLE = null;
  let FIXED_DIST_TABLE = null;

  function getFixedTables() {
    if (!FIXED_LIT_TABLE) {
      const litLens = new Uint8Array(288);
      for (let i = 0; i <= 143; i++) litLens[i] = 8;
      for (let i = 144; i <= 255; i++) litLens[i] = 9;
      for (let i = 256; i <= 279; i++) litLens[i] = 7;
      for (let i = 280; i <= 287; i++) litLens[i] = 8;
      FIXED_LIT_TABLE = buildHuffmanTable(litLens);

      const distLens = new Uint8Array(32);
      distLens.fill(5);
      FIXED_DIST_TABLE = buildHuffmanTable(distLens);
    }
    return { lit: FIXED_LIT_TABLE, dist: FIXED_DIST_TABLE };
  }

  function inflateRawFallback(src, maxBytes) {
    let pos = 0;
    let bitBuf = 0;
    let bitCnt = 0;

    function needBits(n) {
      while (bitCnt < n) {
        if (pos >= src.length) throw new Error('压缩数据意外截断');
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
    }

    function readBits(n) {
      if (n === 0) return 0;
      needBits(n);
      const val = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return val;
    }

    function decodeSymbol(table) {
      let code = 0;
      let first = 0;
      let index = 0;
      for (let len = 1; len <= table.maxBits; len++) {
        code |= readBits(1);
        const count = table.counts[len];
        if (code - count < first) {
          return table.symbols[index + (code - first)];
        }
        index += count;
        first = (first + count) << 1;
        code <<= 1;
      }
      throw new Error('无效的压缩霍夫曼编码');
    }

    let out = new Uint8Array(Math.min(maxBytes, Math.max(4096, src.length * 3)));
    let outLen = 0;

    function ensureCapacity(extra) {
      const target = outLen + extra;
      if (target > maxBytes) {
        throw new Error('文档内部 XML 解压后超出安全大小上限');
      }
      if (target <= out.length) return;
      let nextCap = out.length * 2;
      while (nextCap < target) nextCap *= 2;
      if (nextCap > maxBytes) nextCap = maxBytes;
      const grown = new Uint8Array(nextCap);
      grown.set(out.subarray(0, outLen));
      out = grown;
    }

    let isFinal = 0;
    while (!isFinal) {
      isFinal = readBits(1);
      const btype = readBits(2);

      if (btype === 0) {
        // 无压缩块：丢弃当前字节剩余位
        bitBuf = 0;
        bitCnt = 0;
        if (pos + 4 > src.length) throw new Error('无压缩块头损坏');
        const len = src[pos] | (src[pos + 1] << 8);
        const nlen = src[pos + 2] | (src[pos + 3] << 8);
        pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Error('无压缩块校验失败');
        if (pos + len > src.length) throw new Error('无压缩块数据截断');
        ensureCapacity(len);
        out.set(src.subarray(pos, pos + len), outLen);
        outLen += len;
        pos += len;
      } else if (btype === 1 || btype === 2) {
        let litTable;
        let distTable;
        if (btype === 1) {
          const fixed = getFixedTables();
          litTable = fixed.lit;
          distTable = fixed.dist;
        } else {
          const hlit = readBits(5) + 257;
          const hdist = readBits(5) + 1;
          const hclen = readBits(4) + 4;
          const clLens = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) {
            clLens[CL_ORDER[i]] = readBits(3);
          }
          const clTable = buildHuffmanTable(clLens);
          const totalCodes = hlit + hdist;
          const lengths = new Uint8Array(totalCodes);
          let idx = 0;
          while (idx < totalCodes) {
            const sym = decodeSymbol(clTable);
            if (sym < 16) {
              lengths[idx++] = sym;
            } else if (sym === 16) {
              if (idx === 0) throw new Error('动态码表重复长度无效');
              const rep = readBits(2) + 3;
              const prev = lengths[idx - 1];
              if (idx + rep > totalCodes) throw new Error('动态码表溢出');
              for (let r = 0; r < rep; r++) lengths[idx++] = prev;
            } else if (sym === 17) {
              const rep = readBits(3) + 3;
              if (idx + rep > totalCodes) throw new Error('动态码表溢出');
              idx += rep;
            } else if (sym === 18) {
              const rep = readBits(7) + 11;
              if (idx + rep > totalCodes) throw new Error('动态码表溢出');
              idx += rep;
            } else {
              throw new Error('动态码表符号无效');
            }
          }
          litTable = buildHuffmanTable(lengths.subarray(0, hlit));
          distTable = buildHuffmanTable(lengths.subarray(hlit, totalCodes));
        }

        while (true) {
          const sym = decodeSymbol(litTable);
          if (sym < 256) {
            ensureCapacity(1);
            out[outLen++] = sym;
          } else if (sym === 256) {
            break;
          } else {
            const lenIdx = sym - 257;
            if (lenIdx < 0 || lenIdx >= LEN_BASE.length) throw new Error('无效的匹配长度符号');
            const copyLen = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx]);
            const distSym = decodeSymbol(distTable);
            if (distSym < 0 || distSym >= DIST_BASE.length) throw new Error('无效的回溯距离符号');
            const dist = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
            if (dist > outLen) throw new Error('解压回溯距离越界');
            ensureCapacity(copyLen);
            for (let c = 0; c < copyLen; c++) {
              out[outLen] = out[outLen - dist];
              outLen += 1;
            }
          }
        }
      } else {
        throw new Error('不支持的压缩块类型');
      }
    }

    return out.subarray(0, outLen);
  }

  async function inflateDeflateRaw(compressed, maxBytes) {
    if (typeof DecompressionStream !== 'undefined') {
      try {
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        let writeError = null;
        const writePromise = writer
          .write(compressed)
          .then(() => writer.close())
          .catch((err) => {
            writeError = err;
          });
        const reader = ds.readable.getReader();
        const chunks = [];
        let total = 0;

        try {
          while (true) {
            const step = await reader.read();
            if (step.done) break;
            total += step.value.byteLength;
            if (total > maxBytes) {
              try {
                await reader.cancel();
              } catch (_) {}
              try {
                await writer.abort();
              } catch (_) {}
              await writePromise;
              throw new Error('文档内部 XML 解压后超出安全大小上限');
            }
            chunks.push(step.value);
          }
          await writePromise;
          if (writeError) throw writeError;
        } catch (streamErr) {
          try {
            await reader.cancel();
          } catch (_) {}
          try {
            await writer.abort();
          } catch (_) {}
          await writePromise;
          throw streamErr;
        }

        const merged = new Uint8Array(total);
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
          merged.set(chunks[i], offset);
          offset += chunks[i].byteLength;
        }
        return merged;
      } catch (err) {
        // 若为安全大小上限错误直接抛出，否则尝试纯 JS 兜底（部分旧 WebView 不支持 deflate-raw）
        if (err && /安全大小上限/.test(String(err.message || ''))) throw err;
      }
    }
    return inflateRawFallback(compressed, maxBytes);
  }

  /* ==================== ZIP 中央目录解析 ==================== */
  function parseZipEntries(bytes) {
    if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new Error('文件不是有效的 Word (.docx) 压缩包格式');
    }

    // 从末尾向前定位 EOCD（支持 ZIP 末尾注释，最长 65535 字节）
    const minSearch = Math.max(0, bytes.length - 65557);
    let eocdPos = -1;
    for (let i = bytes.length - 22; i >= minSearch; i--) {
      if (readU32(bytes, i) === 0x06054b50) {
        const commentLen = readU16(bytes, i + 20);
        if (i + 22 + commentLen === bytes.length) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos < 0) {
      throw new Error('Word (.docx) 文件结构不完整或已损坏');
    }

    const totalEntries = readU16(bytes, eocdPos + 10);
    const cdSize = readU32(bytes, eocdPos + 12);
    const cdOffset = readU32(bytes, eocdPos + 16);

    if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 超大封装的 Word 文档');
    }
    if (totalEntries > MAX_DOCX_ENTRIES) {
      throw new Error('Word 文档内部条目数量过多，无法安全解析');
    }
    if (cdOffset + cdSize > bytes.length) {
      throw new Error('Word (.docx) 目录索引越界或已损坏');
    }

    const entries = new Map();
    let ptr = cdOffset;
    const cdEnd = cdOffset + cdSize;

    for (let i = 0; i < totalEntries && ptr + 46 <= cdEnd; i++) {
      if (readU32(bytes, ptr) !== 0x02014b50) {
        throw new Error('Word (.docx) 目录项签名异常');
      }
      const method = readU16(bytes, ptr + 10);
      const compressedSize = readU32(bytes, ptr + 20);
      const uncompressedSize = readU32(bytes, ptr + 24);
      const nameLen = readU16(bytes, ptr + 28);
      const extraLen = readU16(bytes, ptr + 30);
      const commentLen = readU16(bytes, ptr + 32);
      const localOffset = readU32(bytes, ptr + 42);

      const nameStart = ptr + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > cdEnd) throw new Error('Word (.docx) 文件名越界');

      const rawName = decodeUtf8(bytes.subarray(nameStart, nameEnd));
      const normName = rawName.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      entries.set(normName, {
        name: normName,
        method: method,
        compressedSize: compressedSize,
        uncompressedSize: uncompressedSize,
        localOffset: localOffset
      });

      ptr = nameEnd + extraLen + commentLen;
    }

    return entries;
  }

  async function extractZipEntryText(bytes, entry) {
    if (!entry) return '';
    if (entry.uncompressedSize > MAX_DOCX_XML_BYTES) {
      throw new Error('Word 文档正文 XML 体积超过安全限制');
    }
    const off = entry.localOffset;
    if (off + 30 > bytes.length || readU32(bytes, off) !== 0x04034b50) {
      throw new Error('Word 文档局部文件头损坏');
    }
    const localNameLen = readU16(bytes, off + 26);
    const localExtraLen = readU16(bytes, off + 28);
    const dataStart = off + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length) {
      throw new Error('Word 文档数据块越界或已截断');
    }

    const slice = bytes.subarray(dataStart, dataEnd);
    let rawBytes;
    if (entry.method === 0) {
      rawBytes = slice;
    } else if (entry.method === 8) {
      rawBytes = await inflateDeflateRaw(slice, MAX_DOCX_XML_BYTES);
    } else {
      throw new Error('该 Word 文档使用了不支持的压缩算法（method=' + entry.method + '）');
    }
    return decodeUtf8(rawBytes);
  }

  /* ==================== WordprocessingML XML 转提词文本 ==================== */
  function localTag(node) {
    if (!node || node.nodeType !== 1) return '';
    return String(node.localName || node.nodeName.replace(/^.*:/, '')).toLowerCase();
  }

  function getAttrVal(el, attrName) {
    if (!el || !el.attributes) return '';
    const target = attrName.toLowerCase();
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes[i];
      const local = String(attr.localName || attr.name.replace(/^.*:/, '')).toLowerCase();
      if (local === target) return attr.value || '';
    }
    return '';
  }

  function findFirstChild(el, tagLower) {
    if (!el) return null;
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (localTag(n) === tagLower) return n;
    }
    return null;
  }

  function parseXmlDoc(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (!doc || doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('Word 文档内部 XML 解析失败，文件可能已损坏');
    }
    return doc;
  }

  function buildHeadingStyleSet(stylesXmlText) {
    const headingIds = new Set();
    if (!stylesXmlText) return headingIds;
    try {
      const doc = parseXmlDoc(stylesXmlText);
      const root = doc.documentElement;
      for (let n = root.firstChild; n; n = n.nextSibling) {
        if (localTag(n) !== 'style') continue;
        const styleId = getAttrVal(n, 'styleId');
        if (!styleId) continue;
        const nameEl = findFirstChild(n, 'name');
        const nameVal = getAttrVal(nameEl, 'val').trim();
        const pPr = findFirstChild(n, 'ppr');
        const outlineEl = findFirstChild(pPr, 'outlinelvl');
        const outlineVal = getAttrVal(outlineEl, 'val').trim();

        const isHeadingName = /^(heading|标题)\s*[1-3]$/i.test(nameVal);
        const isHeadingOutline = outlineVal === '0' || outlineVal === '1' || outlineVal === '2';
        if (isHeadingName || isHeadingOutline) {
          headingIds.add(styleId.toLowerCase());
        }
      }
    } catch (_) {
      // styles.xml 非必需，解析失败时优雅降级仅按 pStyle 名称与 outlineLvl 识别
    }
    return headingIds;
  }

  function isHeadingParagraph(pEl, headingStyleIds) {
    const pPr = findFirstChild(pEl, 'ppr');
    if (!pPr) return false;
    const pStyle = findFirstChild(pPr, 'pstyle');
    if (pStyle) {
      const val = getAttrVal(pStyle, 'val').trim();
      if (val) {
        const lower = val.toLowerCase();
        if (headingStyleIds.has(lower)) return true;
        if (/^(heading|标题)\s*[1-3]$/i.test(val) || /^[1-3]$/.test(val)) return true;
      }
    }
    const outlineEl = findFirstChild(pPr, 'outlinelvl');
    if (outlineEl) {
      const lvl = getAttrVal(outlineEl, 'val').trim();
      if (lvl === '0' || lvl === '1' || lvl === '2') return true;
    }
    return false;
  }

  function isRunHighlighted(rEl) {
    const rPr = findFirstChild(rEl, 'rpr');
    if (!rPr) return false;
    const hl = findFirstChild(rPr, 'highlight');
    if (!hl) return false;
    const val = getAttrVal(hl, 'val').trim().toLowerCase();
    return Boolean(val) && val !== 'none';
  }

  function extractRunText(rEl) {
    let text = '';
    for (let n = rEl.firstChild; n; n = n.nextSibling) {
      const tag = localTag(n);
      if (tag === 't') {
        text += n.textContent || '';
      } else if (tag === 'br' || tag === 'cr') {
        text += '\n';
      } else if (tag === 'tab') {
        text += ' ';
      } else if (tag === 'nobreakhyphen') {
        text += '-';
      }
      // 显式忽略 instrText / fldChar / delText / rPr，避免泄露 Word 域代码或已删除修订
    }
    return text;
  }

  function collectInlineSegments(container, segments) {
    for (let n = container.firstChild; n; n = n.nextSibling) {
      const tag = localTag(n);
      if (!tag) continue;
      if (
        tag === 'ppr' ||
        tag === 'del' ||
        tag === 'movefrom' ||
        tag === 'prooferr' ||
        tag === 'bookmarkstart' ||
        tag === 'bookmarkend' ||
        tag === 'commentrangestart' ||
        tag === 'commentrangeend' ||
        tag === 'commentreference'
      ) {
        continue;
      }
      if (tag === 'r') {
        const text = extractRunText(n);
        if (text) {
          segments.push({ text: text, highlight: isRunHighlighted(n) });
        }
      } else if (
        tag === 'hyperlink' ||
        tag === 'fldsimple' ||
        tag === 'ins' ||
        tag === 'moveto' ||
        tag === 'smarttag' ||
        tag === 'customxml' ||
        tag === 'sdt' ||
        tag === 'sdtcontent'
      ) {
        collectInlineSegments(n, segments);
      }
    }
  }

  function extractParagraphText(pEl, headingStyleIds) {
    const isHeading = isHeadingParagraph(pEl, headingStyleIds);
    const segments = [];
    collectInlineSegments(pEl, segments);
    if (!segments.length) return '';

    // 合并相邻同高亮状态的片段，避免把同一个词拆成多个 ==a====b==
    const merged = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const hl = !isHeading && seg.highlight;
      if (merged.length > 0 && merged[merged.length - 1].highlight === hl) {
        merged[merged.length - 1].text += seg.text;
      } else {
        merged.push({ text: seg.text, highlight: hl });
      }
    }

    let line = '';
    for (let i = 0; i < merged.length; i++) {
      const part = merged[i];
      if (part.highlight && part.text.trim()) {
        // 跨手动换行的高亮区按行分别包裹 ==...==，确保每行高亮均保留
        const subLines = part.text.split('\n');
        line += subLines
          .map((sub) => {
            if (!sub.trim() || sub.indexOf('==') !== -1) return sub;
            const lead = sub.match(/^\s*/)[0];
            const trail = sub.match(/\s*$/)[0];
            return lead + '==' + sub.trim() + '==' + trail;
          })
          .join('\n');
      } else {
        line += part.text;
      }
    }

    // 清理行内多余尾部空格与不间断空格
    const cleaned = line
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((l) => l.replace(/[ \t]+$/g, ''))
      .join('\n')
      .trim();

    if (!cleaned) return '';
    if (isHeading) {
      // 多行标题将内部手动换行折叠为空格，确保仍能生成可跳转的章节目录条目
      const singleLineHeading = cleaned.replace(/\s*\n+\s*/g, ' ').trim();
      if (singleLineHeading && !/^#{1,3}\s+/.test(singleLineHeading) && singleLineHeading.length <= 80) {
        return '# ' + singleLineHeading;
      }
      return singleLineHeading || cleaned;
    }
    return cleaned;
  }

  function collectTableElements(container, targetTag, out) {
    for (let n = container.firstChild; n; n = n.nextSibling) {
      const tag = localTag(n);
      if (tag === targetTag) {
        out.push(n);
      } else if (tag === 'sdt' || tag === 'sdtcontent' || tag === 'customxml') {
        collectTableElements(n, targetTag, out);
      }
    }
  }

  function extractTableLines(tblEl, headingStyleIds, blocks) {
    const rows = [];
    collectTableElements(tblEl, 'tr', rows);
    for (let i = 0; i < rows.length; i++) {
      const cells = [];
      collectTableElements(rows[i], 'tc', cells);
      const cellTexts = [];
      for (let j = 0; j < cells.length; j++) {
        const cellParas = [];
        walkBodyContainer(cells[j], headingStyleIds, cellParas);
        if (cellParas.length) {
          cellTexts.push(cellParas.join('\n'));
        }
      }
      if (cellTexts.length) {
        const hasMultiline = cellTexts.some((t) => t.indexOf('\n') !== -1);
        blocks.push(cellTexts.join(hasMultiline ? '\n' : '  '));
      }
    }
  }

  function walkBodyContainer(container, headingStyleIds, blocks) {
    for (let n = container.firstChild; n; n = n.nextSibling) {
      const tag = localTag(n);
      if (tag === 'p') {
        const pt = extractParagraphText(n, headingStyleIds);
        if (pt) blocks.push(pt);
      } else if (tag === 'tbl') {
        extractTableLines(n, headingStyleIds, blocks);
      } else if (tag === 'sdt' || tag === 'sdtcontent' || tag === 'customxml') {
        walkBodyContainer(n, headingStyleIds, blocks);
      }
    }
  }

  async function extractTextFromArrayBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    if (isOle2LegacyDoc(bytes)) {
      throw new Error('暂不支持旧版 .doc（Word 97-2003）或受密码保护的加密 Word 文档，请在 Word 或 WPS 中解除加密并另存为 .docx 后再导入');
    }

    const entries = parseZipEntries(bytes);
    const docEntry = entries.get('word/document.xml');
    if (!docEntry) {
      throw new Error('未在文件中找到 Word 正文（word/document.xml），请确认文件为标准 .docx 格式');
    }

    const stylesEntry = entries.get('word/styles.xml');
    const [docXml, stylesXml] = await Promise.all([
      extractZipEntryText(bytes, docEntry),
      stylesEntry ? extractZipEntryText(bytes, stylesEntry).catch(() => '') : Promise.resolve('')
    ]);

    const headingStyleIds = buildHeadingStyleSet(stylesXml);
    const xmlDoc = parseXmlDoc(docXml);
    const body = findFirstChild(xmlDoc.documentElement, 'body') || xmlDoc.documentElement;
    const blocks = [];
    walkBodyContainer(body, headingStyleIds, blocks);

    return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  NS.Docx = {
    extractTextFromArrayBuffer,
    isOle2LegacyDoc,
    _inflateRawFallback: inflateRawFallback
  };
})(window);
