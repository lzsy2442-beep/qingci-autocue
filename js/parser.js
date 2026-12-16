/* =========================================================
   轻词提词器 - 提词文本标记解析与统计模块
   单一分词器驱动渲染与统计，确保字数、停顿数、章节数与提词视图 100% 一致
   ========================================================= */
(function (global) {
  'use strict';

  const NS = (global.LitePrompter = global.LitePrompter || {});

  const CHAPTER_RE = /^#{1,3}\s+(.+)$/;
  const TOKEN_START = /==|\(\(|（（|\[停顿\]|【停顿】/g;

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function matchChapterLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return null;
    const m = trimmed.match(CHAPTER_RE);
    return m ? m[1].trim() : null;
  }

  /**
   * 将单行文本词法拆分为 token 流，供渲染和统计共用，避免嵌套标记解析分歧
   */
  function tokenizeLine(rawLine) {
    const line = String(rawLine || '');
    const tokens = [];
    let lastIndex = 0;
    // 同一类结束标记一旦查找失败，后面的起始符也不可能配对。
    const exhausted = new Set();
    TOKEN_START.lastIndex = 0;
    let match;
    while ((match = TOKEN_START.exec(line))) {
      const marker = match[0];
      const close = marker === '==' ? '==' : marker === '((' ? '))' : marker === '（（' ? '））' : '';
      if (exhausted.has(marker)) continue;
      const start = TOKEN_START.lastIndex;
      const end = close ? line.indexOf(close, start + 1) : start;
      if (end < 0) {
        exhausted.add(marker);
        continue;
      }
      if (match.index > lastIndex) tokens.push({ type: 'text', text: line.slice(lastIndex, match.index) });
      if (!close) tokens.push({ type: 'pause', text: '停顿' });
      else if (marker === '==') tokens.push({ type: 'hl', text: line.slice(start, end) });
      else {
        const cue = line.slice(start, end).trim();
        if (cue) tokens.push({ type: 'cue', text: cue });
      }
      lastIndex = end + close.length;
      TOKEN_START.lastIndex = lastIndex;
    }

    if (lastIndex < line.length) {
      tokens.push({ type: 'text', text: line.slice(lastIndex) });
    }

    return tokens;
  }

  function formatInlineTokens(rawLine) {
    const tokens = tokenizeLine(rawLine);
    let out = '';
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (tk.type === 'text') {
        out += escapeHtml(tk.text);
      } else if (tk.type === 'hl') {
        out += '<mark class="prompter-hl">' + escapeHtml(tk.text) + '</mark>';
      } else if (tk.type === 'cue') {
        out += '<span class="prompter-cue">💡 ' + escapeHtml(tk.text) + '</span>';
      } else if (tk.type === 'pause') {
        out += '<span class="prompter-pause">⏸ 停顿</span>';
      }
    }
    return out;
  }

  /**
   * 基于与提词舞台完全相同的分词结果统计有效朗读字数、停顿数与章节数
   */
  function analyzeScript(rawText) {
    const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
    let pauseCount = 0;
    let chapterCount = 0;
    const spokenChunks = [];

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;

      const chapterTitle = matchChapterLine(trimmed);
      let bodyToTokenize = trimmed;
      if (chapterTitle !== null) {
        chapterCount += 1;
        bodyToTokenize = chapterTitle;
      }

      const tokens = tokenizeLine(bodyToTokenize);
      for (let j = 0; j < tokens.length; j++) {
        const tk = tokens[j];
        if (tk.type === 'pause') {
          pauseCount += 1;
        } else if (tk.type === 'text' || tk.type === 'hl') {
          spokenChunks.push(tk.text);
        }
      }
    }

    const spokenText = spokenChunks.join(' ');
    const cjkCount = (spokenText.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
    const latinWords = (spokenText.match(/[A-Za-z0-9]+/g) || []).length;
    const totalVisible = spokenText.replace(/\s+/g, '').length;
    const effectiveUnits = cjkCount + latinWords * 1.4 || totalVisible;

    const estimatedSeconds = Math.max(
      0,
      Math.round(effectiveUnits / 3.5 + pauseCount * 1.5)
    );

    return {
      totalChars: totalVisible,
      chapterCount: chapterCount,
      pauseCount: pauseCount,
      estimatedSeconds: estimatedSeconds
    };
  }

  function formatDurationShort(seconds) {
    const s = Math.max(0, Math.round(seconds || 0));
    if (s < 60) return s + ' 秒';
    const min = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? min + ' 分 ' + rem + ' 秒' : min + ' 分钟';
  }

  function formatClock(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return String(m).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
  }

  function parseScriptToHtml(rawText) {
    const normalized = String(rawText || '').replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    const chunks = [];
    const chapters = [];

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;

      const chapterTitle = matchChapterLine(trimmed);
      if (chapterTitle !== null) {
        const idx = chapters.length;
        chapters.push({ index: idx, title: chapterTitle });
        chunks.push(
          '<div class="prompter-chapter" data-chapter-index="' +
            idx +
            '">' +
            formatInlineTokens(chapterTitle) +
            '</div>'
        );
      } else {
        chunks.push(
          '<p class="prompter-para">' +
            formatInlineTokens(trimmed) +
            '</p>'
        );
      }
    }

    const empty = chunks.length === 0;
    if (empty) {
      chunks.push('<p class="prompter-para">（当前稿件内容为空，请返回编辑区输入或粘贴提词内容）</p>');
    } else {
      chunks.push('<div class="prompter-end-marker">— 本篇提词结束 —</div>');
    }

    return {
      empty,
      html: chunks.join(''),
      chapters: chapters
    };
  }

  function tidyText(rawText) {
    return String(rawText || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(function (line) {
        return line.replace(/[ \t]+/g, ' ').trim();
      })
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function deriveTitleFromText(rawText) {
    const lines = String(rawText || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(function (l) {
        return tokenizeLine(l.trim().replace(/^#{1,3}\s+/, ''))
          .filter(token => token.type === 'text' || token.type === 'hl')
          .map(token => token.text).join('').replace(/==/g, '')
          .replace(/\s+/g, ' ')
          .trim();
      })
      .filter(Boolean);
    if (!lines.length) return '剪贴板提词稿';
    const first = lines[0];
    return first.length > 26 ? first.slice(0, 26) + '…' : first;
  }

  NS.Parser = {
    escapeHtml,
    matchChapterLine,
    tokenizeLine,
    formatInlineTokens,
    analyzeScript,
    formatDurationShort,
    formatClock,
    parseScriptToHtml,
    tidyText,
    deriveTitleFromText
  };
})(window);
