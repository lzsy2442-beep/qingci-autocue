/* =========================================================
   轻词提词器 - 本地持久化存储模块
   Web Locks 跨标签互斥锁 + writeToken 冲突校验 + 安全无损回滚 + 孤儿/坏项自检
   ========================================================= */
(function (global) {
  'use strict';

  const NS = (global.LitePrompter = global.LitePrompter || {});

  const KEYS = {
    INDEX: 'liteprompter_index_v2',
    ITEM_PREFIX: 'liteprompter_script_v2_',
    CORRUPT_INDEX_BACKUP: 'liteprompter_corrupt_index_backup_v1',
    LEGACY_SCRIPTS: 'liteprompter_scripts_v1',
    V1_MIGRATED: 'liteprompter_v1_migrated_v1',
    DETACHED_DRAFTS: 'liteprompter_detached_drafts_v1',
    DETACHED_DRAFT_PREFIX: 'liteprompter_draft_v1_',
    FALLBACK_LOCK: 'liteprompter_fallback_lock_v1',
    SETTINGS: 'liteprompter_settings_v1',
    ACTIVE_ID: 'liteprompter_active_id_v1'
  };

  const LOCK_NAME = 'liteprompter_store_lock_v1';
  const TAB_LOCK_OWNER = 'tab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  const FALLBACK_LOCK_LEASE_MS = 1200;
  const FALLBACK_LOCK_TIMEOUT_MS = 3000;
  const FALLBACK_LOCK_VERIFY_MS = 15;
  const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const MAX_BACKUP_SCRIPTS = 500;
  const MAX_SCRIPT_CONTENT_LEN = 500000;
  const MAX_BACKUP_BYTES = 10 * 1024 * 1024;

  const VALID_ENUMS = {
    uiTheme: ['dark', 'light'],
    mirror: ['none', 'horizontal', 'vertical', 'both'],
    align: ['left', 'center'],
    countdown: [0, 3, 5],
    prompterTheme: ['oled-white', 'oled-amber', 'oled-green', 'slate-soft', 'paper-light'],
    arrowMode: ['jump', 'speed']
  };

  const DEFAULT_SETTINGS = Object.freeze({
    uiTheme: 'dark',
    speed: 3.5,
    fontSize: 56,
    lineHeight: 1.55,
    marginX: 10,
    guidePos: 30,
    mirror: 'none',
    align: 'left',
    countdown: 3,
    prompterTheme: 'oled-white',
    showGuide: true,
    focusMask: true,
    arrowMode: 'jump'
  });

  // 同标签页内 Promise 队列，配合浏览器级 Web Locks 或 localStorage 租约锁实现跨标签 + 同页串行临界区
  let localLockChain = Promise.resolve();
  // 记录已提交的延迟 v1 迁移映射与基线版本，防止后续重试或恢复备份触发后覆盖同 ID 新版孤儿稿
  const deferredMigrationRemap = createNullMap();
  const deferredMigrationOriginals = new Map();
  let lastCommittedMigratedScripts = [];

  function createNullMap() {
    return Object.create(null);
  }

  function setNullMapEntry(mapObj, key, value) {
    if (!mapObj || !isSafeId(key) || !isSafeId(value)) return;
    Object.defineProperty(mapObj, key, {
      value: value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  }

  function getOwnMappedId(mapObj, id) {
    if (!mapObj || !isSafeId(id)) return '';
    if (!Object.prototype.hasOwnProperty.call(mapObj, id)) return '';
    const mapped = mapObj[id];
    return isSafeId(mapped) ? mapped : '';
  }

  function hasWebLocks() {
    return typeof navigator !== 'undefined' && Boolean(navigator.locks) && typeof navigator.locks.request === 'function';
  }

  function delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function readFallbackLockRecord() {
    const res = safeStorageGet(KEYS.FALLBACK_LOCK);
    if (!res.ok) return { ok: false, error: res.error, record: null };
    if (!res.value) return { ok: true, record: null };
    const parsed = safeJsonParse(res.value);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
      return { ok: true, record: null };
    }
    return { ok: true, record: parsed.data };
  }

  function makeLockFailureResult(errorCode) {
    return {
      ok: false,
      error: errorCode || 'lock_timeout',
      savedCount: 0,
      repairedCount: 0,
      skippedCount: 0,
      indexedIds: [],
      repairedIds: [],
      recovered: []
    };
  }

  function hasActiveForeignFallbackLock() {
    const cur = readFallbackLockRecord();
    if (!cur.ok || !cur.record) return false;
    const rec = cur.record;
    const exp = Number(rec.expiresAt);
    return Boolean(rec.owner && rec.owner !== TAB_LOCK_OWNER && Number.isFinite(exp) && exp > Date.now());
  }

  function releaseFallbackLock(token) {
    const cur = readFallbackLockRecord();
    if (cur.ok && cur.record && cur.record.owner === TAB_LOCK_OWNER && cur.record.token === token) {
      safeStorageRemove(KEYS.FALLBACK_LOCK);
    }
  }

  async function runWithFallbackLock(taskFn) {
    const initial = readFallbackLockRecord();
    if (!initial.ok) {
      return makeLockFailureResult(initial.error || 'lock_unavailable');
    }

    const deadline = Date.now() + FALLBACK_LOCK_TIMEOUT_MS;
    let acquiredToken = '';
    let acquiredExpiresAt = 0;

    while (Date.now() < deadline) {
      const stateRes = readFallbackLockRecord();
      if (!stateRes.ok) {
        return makeLockFailureResult(stateRes.error || 'lock_unavailable');
      }

      const rec = stateRes.record;
      const now = Date.now();
      const isFree = !rec || !rec.owner || !Number.isFinite(Number(rec.expiresAt)) || Number(rec.expiresAt) <= now;

      if (isFree) {
        const myToken = makeWriteToken();
        const myExpiresAt = now + FALLBACK_LOCK_LEASE_MS;
        const payload = JSON.stringify({
          owner: TAB_LOCK_OWNER,
          token: myToken,
          expiresAt: myExpiresAt
        });
        const w = safeStorageSet(KEYS.FALLBACK_LOCK, payload);
        if (!w.ok) {
          // 租约锁键写入失败时绝不绕过互斥直接写库，交由上层保留编辑内容并提示错误
          return makeLockFailureResult(w.error || 'lock_unavailable');
        }
        // 竞争窗口复验：让出事件循环后再复查锁归属与有效期，防止后台定时器延迟导致过期执行
        await delayMs(FALLBACK_LOCK_VERIFY_MS);
        const verify = readFallbackLockRecord();
        if (!verify.ok) {
          return makeLockFailureResult(verify.error || 'lock_unavailable');
        }
        const nowAfterVerify = Date.now();
        const verifyExp = verify.record ? Number(verify.record.expiresAt) : 0;
        if (
          verify.record &&
          verify.record.owner === TAB_LOCK_OWNER &&
          verify.record.token === myToken
        ) {
          if (Number.isFinite(verifyExp) && verifyExp > nowAfterVerify) {
            acquiredToken = myToken;
            acquiredExpiresAt = verifyExp;
            break;
          }
          // 后台节流导致复验时租约已过期：先清理自己的过期租约再进入下一轮重抢
          releaseFallbackLock(myToken);
        }
      }

      await delayMs(20 + Math.floor(Math.random() * 20));
    }

    if (!acquiredToken) {
      return makeLockFailureResult('lock_timeout');
    }

    try {
      // 临界区执行前再次复核租约归属与有效期
      const preRun = readFallbackLockRecord();
      const nowBeforeRun = Date.now();
      const preExp = preRun.ok && preRun.record ? Number(preRun.record.expiresAt) : 0;
      if (
        !preRun.ok ||
        !preRun.record ||
        preRun.record.owner !== TAB_LOCK_OWNER ||
        preRun.record.token !== acquiredToken ||
        !Number.isFinite(preExp) ||
        preExp <= nowBeforeRun ||
        acquiredExpiresAt <= nowBeforeRun
      ) {
        return makeLockFailureResult('lock_timeout');
      }
      return await Promise.resolve().then(taskFn);
    } finally {
      releaseFallbackLock(acquiredToken);
    }
  }

  function withStoreLock(taskFn) {
    const run = () => {
      if (hasWebLocks()) {
        return navigator.locks.request(LOCK_NAME, { mode: 'exclusive' }, () => Promise.resolve().then(taskFn));
      }
      return runWithFallbackLock(taskFn);
    };
    const next = localLockChain.then(run, run);
    localLockChain = next.catch(() => {});
    return next;
  }

  function uid() {
    return 'sc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function makeWriteToken() {
    return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function isSafeId(id) {
    return typeof id === 'string' && SAFE_ID_RE.test(id);
  }

  function clampNum(val, min, max, fallback, decimals) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    const clamped = Math.max(min, Math.min(max, n));
    if (typeof decimals === 'number') {
      const factor = Math.pow(10, decimals);
      return Math.round(clamped * factor) / factor;
    }
    return clamped;
  }

  function pickEnum(val, list, fallback) {
    return list.indexOf(val) !== -1 ? val : fallback;
  }

  function sanitizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const cdNum = Number(src.countdown);
    return {
      uiTheme: pickEnum(src.uiTheme, VALID_ENUMS.uiTheme, DEFAULT_SETTINGS.uiTheme),
      speed: clampNum(src.speed, 0.5, 15, DEFAULT_SETTINGS.speed, 1),
      fontSize: Math.round(clampNum(src.fontSize, 28, 110, DEFAULT_SETTINGS.fontSize)),
      lineHeight: clampNum(src.lineHeight, 1.2, 2.4, DEFAULT_SETTINGS.lineHeight, 2),
      marginX: Math.round(clampNum(src.marginX, 0, 35, DEFAULT_SETTINGS.marginX)),
      guidePos: Math.round(clampNum(src.guidePos, 15, 55, DEFAULT_SETTINGS.guidePos)),
      mirror: pickEnum(src.mirror, VALID_ENUMS.mirror, DEFAULT_SETTINGS.mirror),
      align: pickEnum(src.align, VALID_ENUMS.align, DEFAULT_SETTINGS.align),
      countdown: VALID_ENUMS.countdown.indexOf(cdNum) !== -1 ? cdNum : DEFAULT_SETTINGS.countdown,
      prompterTheme: pickEnum(src.prompterTheme, VALID_ENUMS.prompterTheme, DEFAULT_SETTINGS.prompterTheme),
      showGuide: typeof src.showGuide === 'boolean' ? src.showGuide : DEFAULT_SETTINGS.showGuide,
      focusMask: typeof src.focusMask === 'boolean' ? src.focusMask : DEFAULT_SETTINGS.focusMask,
      arrowMode: pickEnum(src.arrowMode, VALID_ENUMS.arrowMode, DEFAULT_SETTINGS.arrowMode)
    };
  }

  function toggleHorizontalMirrorMode(currentMirror) {
    if (currentMirror === 'horizontal') return 'none';
    if (currentMirror === 'both') return 'vertical';
    if (currentMirror === 'vertical') return 'both';
    return 'horizontal';
  }

  function classifyStorageError(err) {
    if (!err) return 'storage_error';
    const name = err.name || '';
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      return 'quota_exceeded';
    }
    if (name === 'SecurityError') {
      return 'storage_disabled';
    }
    return 'storage_error';
  }

  function safeStorageGet(key) {
    try {
      return { ok: true, value: localStorage.getItem(key) };
    } catch (err) {
      return { ok: false, value: null, error: classifyStorageError(err) };
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: classifyStorageError(err) };
    }
  }

  function safeStorageRemove(key) {
    try {
      localStorage.removeItem(key);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: classifyStorageError(err) };
    }
  }

  function safeJsonParse(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: true, empty: true, data: null };
    try {
      return { ok: true, empty: false, data: JSON.parse(raw) };
    } catch (_) {
      return { ok: false, empty: false, data: null };
    }
  }

  function normalizeScript(item, forcedId, opts) {
    if (!item || typeof item.content !== 'string' || Array.isArray(item)) return null;
    const options = opts || {};
    const now = Date.now();
    const rev = Number(item.rev);
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    const resolvedId = forcedId && isSafeId(forcedId) ? forcedId : isSafeId(rawId) ? rawId : uid();
    const rawContent = item.content;
    const content =
      options.preserveContentLength || rawContent.length <= MAX_SCRIPT_CONTENT_LEN
        ? rawContent
        : rawContent.slice(0, MAX_SCRIPT_CONTENT_LEN);
    return {
      id: resolvedId,
      title: typeof item.title === 'string' ? item.title.slice(0, 120) : '未命名稿件',
      content: content,
      pinned: Boolean(item.pinned),
      createdAt: Number.isFinite(Number(item.createdAt)) && Number(item.createdAt) > 0 ? Number(item.createdAt) : now,
      updatedAt: Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0 ? Number(item.updatedAt) : now,
      rev: Number.isInteger(rev) && rev >= 1 ? rev : 1,
      writeToken: typeof item.writeToken === 'string' && item.writeToken ? item.writeToken : ''
    };
  }

  function isV1Migrated() {
    const flag = safeStorageGet(KEYS.V1_MIGRATED);
    return flag.ok && flag.value === '1';
  }

  function markV1Migrated() {
    return safeStorageSet(KEYS.V1_MIGRATED, '1');
  }

  function isMatchingMigratedLegacyDraft(candidate, legacyDraft) {
    if (!candidate || !legacyDraft) return false;
    if (candidate.content !== legacyDraft.content) return false;
    if (Number(candidate.createdAt || 0) !== Number(legacyDraft.createdAt || 0)) return false;
    if (Number(candidate.updatedAt || 0) !== Number(legacyDraft.updatedAt || 0)) return false;
    if (Boolean(candidate.pinned) !== Boolean(legacyDraft.pinned)) return false;
    if (candidate.migratedFromDraftId && candidate.migratedFromDraftId === legacyDraft.id) return true;
    const baseTitle = legacyDraft.title || '未命名提词稿';
    return candidate.title === legacyDraft.title || candidate.title === baseTitle + '（草稿备份）';
  }

  function loadDetachedDrafts() {
    const drafts = [];
    const seen = new Set();

    // 1. 优先扫描按稿件 ID 独立存储的草稿键（O(1) 单键读写、跨标签不互相覆盖、无静默淘汰）
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(KEYS.DETACHED_DRAFT_PREFIX)) continue;
        const id = key.slice(KEYS.DETACHED_DRAFT_PREFIX.length);
        if (!isSafeId(id) || seen.has(id)) continue;
        const res = safeStorageGet(key);
        if (!res.ok || !res.value) continue;
        const parsed = safeJsonParse(res.value);
        if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') continue;
        const sc = normalizeScript(parsed.data, id, { preserveContentLength: true });
        if (sc) {
          seen.add(sc.id);
          sc.draftPersisted = true;
          if (typeof parsed.data.migratedFromDraftId === 'string' && isSafeId(parsed.data.migratedFromDraftId)) {
            sc.migratedFromDraftId = parsed.data.migratedFromDraftId;
          }
          if (typeof parsed.data.recoveredFromId === 'string' && isSafeId(parsed.data.recoveredFromId)) {
            sc.recoveredFromId = parsed.data.recoveredFromId;
          }
          drafts.push(sc);
        }
      }
    } catch (_) {}

    // 2. 兼容读取旧版数组键并自动平滑迁移到独立键（识别已迁移副本防重复，写盘失败时仍返回内存待迁移草稿）
    const legacyRes = safeStorageGet(KEYS.DETACHED_DRAFTS);
    if (legacyRes.ok && legacyRes.value) {
      const parsed = safeJsonParse(legacyRes.value);
      if (parsed.ok && Array.isArray(parsed.data)) {
        const byId = new Map(drafts.map((d) => [d.id, d]));
        const remainingLegacy = [];
        parsed.data.forEach((raw) => {
          const sc = normalizeScript(raw, null, { preserveContentLength: true });
          if (!sc) {
            if (raw !== null && raw !== undefined) remainingLegacy.push(raw);
            return;
          }
          if (seen.has(sc.id)) {
            const existing = byId.get(sc.id);
            const sameDraft =
              existing &&
              existing.content === sc.content &&
              existing.title === sc.title &&
              Boolean(existing.pinned) === Boolean(sc.pinned) &&
              Number(existing.createdAt || 0) === Number(sc.createdAt || 0) &&
              Number(existing.updatedAt || 0) === Number(sc.updatedAt || 0);
            if (sameDraft || drafts.some((d) => isMatchingMigratedLegacyDraft(d, sc))) return;

            let newId = uid();
            while (seen.has(newId)) newId = uid();
            const migratedCopy = Object.assign({}, sc, {
              id: newId,
              title: (sc.title || '未命名提词稿') + '（草稿备份）',
              migratedFromDraftId: sc.id
            });
            const wCopy = safeStorageSet(KEYS.DETACHED_DRAFT_PREFIX + migratedCopy.id, JSON.stringify(migratedCopy));
            if (wCopy.ok) {
              seen.add(migratedCopy.id);
              byId.set(migratedCopy.id, migratedCopy);
              migratedCopy.draftPersisted = true;
              drafts.push(migratedCopy);
            } else {
              remainingLegacy.push(raw);
              migratedCopy.draftPersisted = false;
              migratedCopy.migrationPending = true;
              seen.add(migratedCopy.id);
              byId.set(migratedCopy.id, migratedCopy);
              drafts.push(migratedCopy);
            }
            return;
          }

          const w = safeStorageSet(KEYS.DETACHED_DRAFT_PREFIX + sc.id, JSON.stringify(sc));
          if (w.ok) {
            seen.add(sc.id);
            byId.set(sc.id, sc);
            sc.draftPersisted = true;
            drafts.push(sc);
          } else {
            remainingLegacy.push(raw);
            sc.draftPersisted = false;
            sc.migrationPending = true;
            seen.add(sc.id);
            byId.set(sc.id, sc);
            drafts.push(sc);
          }
        });
        if (remainingLegacy.length === 0) {
          safeStorageRemove(KEYS.DETACHED_DRAFTS);
        } else if (remainingLegacy.length !== parsed.data.length) {
          safeStorageSet(KEYS.DETACHED_DRAFTS, JSON.stringify(remainingLegacy));
        }
      }
    }

    drafts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return drafts;
  }

  function saveDetachedDraft(script) {
    if (!script || typeof script !== 'object') return { ok: false, error: 'invalid_script' };
    if (typeof script.content === 'string' && script.content.length > MAX_SCRIPT_CONTENT_LEN) {
      return { ok: false, error: 'content_too_large', maxLen: MAX_SCRIPT_CONTENT_LEN, actualLen: script.content.length };
    }
    const norm = normalizeScript(script);
    if (!norm) return { ok: false, error: 'invalid_script' };
    const key = KEYS.DETACHED_DRAFT_PREFIX + norm.id;
    const prior = safeStorageGet(key);
    if (!prior.ok) return prior;
    const previous = prior.value && safeJsonParse(prior.value).data;
    if ((prior.value !== null && (!previous || (previous.writeToken || '') !== norm.writeToken)) ||
        (prior.value === null && script.draftPersisted)) {
      return { ok: false, conflict: true, error: 'version_conflict' };
    }
    norm.writeToken = makeWriteToken();
    const migratedFromDraftId =
      (typeof script.migratedFromDraftId === 'string' && isSafeId(script.migratedFromDraftId) && script.migratedFromDraftId) ||
      (previous && typeof previous.migratedFromDraftId === 'string' && isSafeId(previous.migratedFromDraftId) && previous.migratedFromDraftId) ||
      '';
    const recoveredFromId =
      (typeof script.recoveredFromId === 'string' && isSafeId(script.recoveredFromId) && script.recoveredFromId) ||
      (previous && typeof previous.recoveredFromId === 'string' && isSafeId(previous.recoveredFromId) && previous.recoveredFromId) ||
      '';
    const payloadToStore = Object.assign({}, norm);
    if (migratedFromDraftId) payloadToStore.migratedFromDraftId = migratedFromDraftId;
    if (recoveredFromId) payloadToStore.recoveredFromId = recoveredFromId;
    const result = safeStorageSet(key, JSON.stringify(payloadToStore));
    if (result.ok) {
      Object.assign(script, { writeToken: norm.writeToken, draftPersisted: true });
      if (migratedFromDraftId) script.migratedFromDraftId = migratedFromDraftId;
      if (recoveredFromId) script.recoveredFromId = recoveredFromId;
    }
    return result;
  }

  function removeDetachedDraft(id, expectedToken) {
    if (typeof expectedToken === 'string') {
      const prior = safeStorageGet(KEYS.DETACHED_DRAFT_PREFIX + id);
      if (!prior.ok) return prior;
      const previous = prior.value && safeJsonParse(prior.value).data;
      if (prior.value !== null && (!previous || (previous.writeToken || '') !== expectedToken)) {
        return { ok: false, conflict: true, error: 'version_conflict' };
      }
    }
    if (!isSafeId(id)) return { ok: true };

    // 1. 先清理旧版数组键中的同 ID 副本并校验结果；若失败则立即中止，保留新版独立键防止丢失较新正文
    const legacyRes = safeStorageGet(KEYS.DETACHED_DRAFTS);
    if (!legacyRes.ok) return { ok: false, error: legacyRes.error };
    if (legacyRes.value) {
      const parsed = safeJsonParse(legacyRes.value);
      if (parsed.ok && Array.isArray(parsed.data)) {
        const next = parsed.data.filter((d) => !d || d.id !== id);
        if (next.length === 0) {
          const rmLegacy = safeStorageRemove(KEYS.DETACHED_DRAFTS);
          if (!rmLegacy.ok) return rmLegacy;
        } else if (next.length !== parsed.data.length) {
          const setLegacy = safeStorageSet(KEYS.DETACHED_DRAFTS, JSON.stringify(next));
          if (!setLegacy.ok) return setLegacy;
        }
      }
    }

    // 2. 确认旧副本已清理后再删除新版独立键
    const rm = safeStorageRemove(KEYS.DETACHED_DRAFT_PREFIX + id);
    if (!rm.ok) return rm;
    return { ok: true };
  }

  function createDefaultScripts() {
    const now = Date.now();
    return [
      {
        id: uid(),
        title: '欢迎使用轻词提词器（上手示例）',
        pinned: true,
        createdAt: now,
        updatedAt: now,
        rev: 1,
        writeToken: makeWriteToken(),
        content: [
          '# 一、开场白',
          '大家好，欢迎使用 ==轻词提词器==！这是一款专为平板打造的纯本地轻量级提词软件。((微笑，眼神直视镜头))',
          '',
          '无需联网，也不需要登录账号，你写下的每一句台词都 ==完全保存在本地设备== 里。[停顿]',
          '',
          '# 二、拍摄现场高效技巧',
          '1. 在右侧「参数设置」里适当增大 ==左右留白==，可以大幅减少眼睛左右扫视的幅度，让成片看起来更自然。',
          '2. 如果你使用实体分光镜提词器，直接点击顶部 ==水平镜像== 按钮（或按键盘 M 键），文字会自动翻转，而控制按钮依然正常显示。[停顿]',
          '3. 把 ==阅读基准线位置== 调到靠近平板前置摄像头的一侧，眼神就会非常贴合镜头。((放慢语速，重点强调))',
          '',
          '# 三、平板手势与外设',
          '提词时轻触屏幕即可播放或暂停；随时可以上下滑动微调位置。',
          '如果你连接了 ==蓝牙翻页笔或外接键盘==，空格键控制播放暂停，左右键微调速度，上下键快进快退，单人录制也能游刃有余！'
        ].join('\n')
      },
      {
        id: uid(),
        title: '短视频口播模板（60秒黄金结构）',
        pinned: false,
        createdAt: now - 60000,
        updatedAt: now - 60000,
        rev: 1,
        writeToken: makeWriteToken(),
        content: [
          '# 黄金前三秒（痛点钩子）',
          '拍口播总忘词、NG 十几遍？其实不是你记性差，而是没用对 ==轻量提词方法==！((语速稍快，有节奏感))',
          '',
          '# 核心干货展开',
          '第一，把讲稿按 ==章节分段==，每段只说一个核心观点。[停顿]',
          '第二，把关键词加上高亮，眼睛一扫就能抓住重音，读起来绝不会像念课文。',
          '第三，录前调好 ==3秒倒计时==，按下播放从容整理状态，一次过不是梦！',
          '',
          '# 结尾互动引导',
          '点击右上角「粘贴」按钮，把你的讲稿直接粘进来试试吧！((微笑点头))'
        ].join('\n')
      }
    ];
  }

  function readIndex() {
    const res = safeStorageGet(KEYS.INDEX);
    if (!res.ok) return { ok: false, error: res.error, ids: null };
    if (res.value === null) return { ok: true, missing: true, ids: null };
    const parsed = safeJsonParse(res.value);
    if (!parsed.ok || !Array.isArray(parsed.data)) {
      return { ok: false, error: 'corrupted_index', rawValue: res.value, ids: null };
    }
    const ids = [];
    const seen = new Set();
    let hadInvalidEntry = false;
    parsed.data.forEach((id) => {
      if (isSafeId(id) && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      } else {
        hadInvalidEntry = true;
      }
    });
    if (hadInvalidEntry) return { ok: false, error: 'corrupted_index', ids, rawValue: res.value };
    return { ok: true, missing: false, ids };
  }

  function writeIndex(ids) {
    return safeStorageSet(KEYS.INDEX, JSON.stringify(ids));
  }

  /**
   * 严格校验记录内部 id 与索引键 expectedId 完全一致，防止缺失/错配 id 导致不幂等随机 ID
   */
  function readScriptById(expectedId) {
    if (!isSafeId(expectedId)) return null;
    const res = safeStorageGet(KEYS.ITEM_PREFIX + expectedId);
    if (!res.ok || !res.value) return null;
    const parsed = safeJsonParse(res.value);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return null;
    }
    const rawId = typeof parsed.data.id === 'string' ? parsed.data.id.trim() : '';
    if (!isSafeId(rawId) || rawId !== expectedId) {
      return null;
    }
    // 读取已有记录绝不静默截断，保留磁盘完整原文供查看或导出
    return normalizeScript(parsed.data, expectedId, { preserveContentLength: true });
  }

  /**
   * 抢救扫描：强制把记录绑定到其存储键名 keyId，保证幂等可读且不截断原文
   */
  function readScriptForSalvage(keyId) {
    if (!isSafeId(keyId)) return null;
    const res = safeStorageGet(KEYS.ITEM_PREFIX + keyId);
    if (!res.ok || !res.value) return null;
    const parsed = safeJsonParse(res.value);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return null;
    }
    return normalizeScript(parsed.data, keyId, { preserveContentLength: true });
  }

  function scanExistingScriptItems(excludeIdSet) {
    const found = [];
    const seen = new Set();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(KEYS.ITEM_PREFIX)) continue;
        const id = key.slice(KEYS.ITEM_PREFIX.length);
        if (!isSafeId(id) || seen.has(id)) continue;
        if (excludeIdSet && excludeIdSet.has(id)) continue;
        const sc = readScriptForSalvage(id);
        if (sc) {
          seen.add(id);
          found.push(sc);
        }
      }
    } catch (_) {}
    return found;
  }

  function readLegacyScriptsRaw() {
    const res = safeStorageGet(KEYS.LEGACY_SCRIPTS);
    if (!res.ok) return { ok: false, error: res.error };
    if (res.value === null || res.value.trim() === '') return { ok: true, empty: true, scripts: [] };
    const parsed = safeJsonParse(res.value);
    if (!parsed.ok || !Array.isArray(parsed.data)) {
      return { ok: false, error: 'corrupted_legacy', rawValue: res.value };
    }
    const migrated = [];
    const seen = new Set();
    parsed.data.forEach((rawItem) => {
      // 迁移历史 v1 文稿时完整保留原文，绝不静默截断超长正文
      const sc = normalizeScript(rawItem, null, { preserveContentLength: true });
      if (sc && !seen.has(sc.id)) {
        seen.add(sc.id);
        migrated.push(sc);
      }
    });
    if (migrated.length === 0 && parsed.data.length > 0) {
      return { ok: false, error: 'corrupted_legacy', rawValue: res.value };
    }
    return { ok: true, empty: migrated.length === 0, scripts: migrated };
  }

  /**
   * 原子迁移旧版 v1 数据：仅规范化一次并返回同一份 scripts 数组，
   * 确保写入磁盘的 ID 与 loadAll() 返回给页面的 ID 100% 一致。
   */
  function ensurePendingLegacyMigration(allowOverwriteCorrupt, preNormalizedScripts) {
    const idxRes = readIndex();
    if (!idxRes.ok) return idxRes;

    // 若已有非空 v2 索引，或已完成过 v1 迁移（即使用户主动删空了全部稿件），均不再重复迁移旧版 v1 数据
    if (!idxRes.missing && idxRes.ids.length > 0) return idxRes;
    if (isV1Migrated()) return idxRes;

    // 当 v2 索引缺失或为空数组且尚未完成迁移时，检查是否有待迁移的 v1 数据
    let legacyScripts = preNormalizedScripts;
    if (!legacyScripts) {
      const legacy = readLegacyScriptsRaw();
      if (!legacy.ok) {
        if (legacy.error === 'corrupted_legacy' && !allowOverwriteCorrupt) {
          return { ok: false, error: 'corrupted_index_locked', ids: null };
        }
        if (legacy.error !== 'corrupted_legacy') {
          return { ok: false, error: legacy.error, ids: null };
        }
        return idxRes;
      }
      if (legacy.empty) return idxRes;
      legacyScripts = legacy.scripts;
    }

    if (!legacyScripts.length) return idxRes;

    legacyScripts = legacyScripts.slice();
    const createdFreshIds = [];
    const createdBaseline = [];
    const writtenIds = [];
    const idRemap = createNullMap();
    for (let i = 0; i < legacyScripts.length; i++) {
      const sc = legacyScripts[i];
      const origId = sc.id;
      const prior = safeStorageGet(KEYS.ITEM_PREFIX + origId);
      if (!prior.ok) {
        createdFreshIds.forEach(id => safeStorageRemove(KEYS.ITEM_PREFIX + id));
        return prior;
      }
      // 保留同 ID 孤儿稿，旧版正文另存并记录 idRemap；失败时只需删除本轮新键。
      if (prior.value !== null) {
        const existing = readScriptById(origId);
        if (existing) writtenIds.push(existing.id);
        let newId = uid();
        while (writtenIds.indexOf(newId) !== -1 || safeStorageGet(KEYS.ITEM_PREFIX + newId).value !== null) {
          newId = uid();
        }
        legacyScripts[i] = Object.assign({}, sc, { id: newId, title: sc.title + '（旧版）' });
        setNullMapEntry(idRemap, origId, newId);
      }
      const migrated = legacyScripts[i];
      const w = safeStorageSet(KEYS.ITEM_PREFIX + migrated.id, JSON.stringify(migrated));
      if (!w.ok) {
        createdFreshIds.forEach((id) => safeStorageRemove(KEYS.ITEM_PREFIX + id));
        return { ok: false, error: w.error, ids: null };
      }
      createdFreshIds.push(migrated.id);
      createdBaseline.push({ id: migrated.id, rev: migrated.rev, writeToken: migrated.writeToken });
      writtenIds.push(migrated.id);
    }

    const idxWrite = writeIndex(writtenIds);
    if (!idxWrite.ok) {
      createdFreshIds.forEach((id) => safeStorageRemove(KEYS.ITEM_PREFIX + id));
      return { ok: false, error: idxWrite.error, ids: null };
    }

    // 强校验迁移完成标记写入成功；若标记落盘失败，回滚索引和新建项，防止后续删空复活旧稿
    const flagWrite = markV1Migrated();
    if (!flagWrite.ok) {
      if (idxRes.missing) safeStorageRemove(KEYS.INDEX);
      else writeIndex(idxRes.ids || []);
      createdFreshIds.forEach((id) => safeStorageRemove(KEYS.ITEM_PREFIX + id));
      return { ok: false, error: flagWrite.error, ids: null };
    }

    Object.keys(idRemap).forEach((origId) => {
      setNullMapEntry(deferredMigrationRemap, origId, idRemap[origId]);
    });
    createdBaseline.forEach((item) => {
      deferredMigrationOriginals.set(item.id, { rev: item.rev, writeToken: item.writeToken });
    });
    const migratedScripts = writtenIds.map(readScriptById).filter(Boolean);
    lastCommittedMigratedScripts = migratedScripts.slice();

    return {
      ok: true,
      missing: false,
      ids: writtenIds,
      didMigrate: true,
      idRemap: idRemap,
      migratedScripts: migratedScripts
    };
  }

  function inspectStorageHealth() {
    const idxRes = readIndex();
    if (!idxRes.ok) {
      return { healthy: false, reason: idxRes.error, corruptIds: [], orphanScripts: [] };
    }
    if (idxRes.missing || !idxRes.ids.length) {
      const orphanScripts = scanExistingScriptItems();
      const legacy = isV1Migrated() ? { ok: true, empty: true } : readLegacyScriptsRaw();
      if (!legacy.ok && legacy.error === 'corrupted_legacy') {
        return { healthy: false, reason: 'corrupted_legacy', corruptIds: [], orphanScripts: orphanScripts };
      }
      return { healthy: true, reason: idxRes.missing ? 'missing' : 'ok', corruptIds: [], orphanScripts: orphanScripts };
    }

    const corruptIds = [];
    const indexedSet = new Set(idxRes.ids);
    idxRes.ids.forEach((id) => {
      if (!readScriptById(id)) corruptIds.push(id);
    });
    const orphanScripts = scanExistingScriptItems(indexedSet);
    const healthy = corruptIds.length === 0;
    return {
      healthy: healthy,
      reason: corruptIds.length === idxRes.ids.length && idxRes.ids.length > 0 ? 'all_items_corrupted' : corruptIds.length > 0 ? 'partial_corrupted' : 'ok',
      corruptIds: corruptIds,
      orphanScripts: orphanScripts
    };
  }

  function loadAll() {
    const idxRes = readIndex();

    if (!idxRes.ok && idxRes.error === 'storage_disabled') {
      return {
        scripts: createDefaultScripts(),
        status: 'storage_disabled',
        corruptIds: [],
        orphanScripts: [],
        errorMessage: '浏览器禁用了本地存储，本次编辑仅临时保存在内存中，关闭页面将丢失。'
      };
    }

    if (!idxRes.ok && idxRes.error === 'corrupted_index') {
      const salvaged = scanExistingScriptItems();
      return {
        scripts: salvaged.length > 0 ? salvaged : createDefaultScripts(),
        status: 'corrupted',
        indexLocked: true,
        corruptIds: [],
        orphanScripts: salvaged,
        errorMessage:
          salvaged.length > 0
            ? '检测到本地稿件索引损坏（已保护原索引并抢救出 ' + salvaged.length + ' 篇文稿），可在「导入/导出」中修复索引或导出备份。'
            : '检测到本地稿件索引损坏（原数据已保留），可在「导入/导出」中修复索引或恢复备份。'
      };
    }

    if (idxRes.ok && !idxRes.missing) {
      const scripts = [];
      const corruptIds = [];
      const indexedSet = new Set(idxRes.ids);

      idxRes.ids.forEach((id) => {
        const sc = readScriptById(id);
        if (sc) scripts.push(sc);
        else corruptIds.push(id);
      });

      const orphanScripts = scanExistingScriptItems(indexedSet);

      if (scripts.length > 0) {
        const hasIssues = corruptIds.length > 0 || orphanScripts.length > 0;
        const msgParts = [];
        if (corruptIds.length > 0) msgParts.push(corruptIds.length + ' 篇稿件条目损坏（可通过同 ID 备份修复或导出抢救）');
        if (orphanScripts.length > 0) msgParts.push('发现 ' + orphanScripts.length + ' 篇未索引的本地孤儿稿件，可在「导入/导出」一键找回');
        return {
          scripts: scripts,
          status: corruptIds.length > 0 ? 'partial_corrupted' : 'ok',
          corruptIds: corruptIds,
          orphanScripts: orphanScripts,
          errorMessage: hasIssues ? msgParts.join('；') : ''
        };
      }

      if (idxRes.ids.length > 0 && corruptIds.length > 0) {
        const salvaged = scanExistingScriptItems();
        return {
          scripts: salvaged.length > 0 ? salvaged : createDefaultScripts(),
          status: 'corrupted',
          indexLocked: true,
          corruptIds: corruptIds,
          orphanScripts: salvaged,
          errorMessage: '本地索引指向的稿件条目全部无法解析（原数据已保留），请在「导入/导出」中导出或修复索引。'
        };
      }

      // 空索引数组 [] 且尚未完成迁移时，才检查是否有未迁移的 v1 数据；已迁移过则视为空库绝不复活旧稿
      if (!isV1Migrated()) {
        const legacy = readLegacyScriptsRaw();
        if (!legacy.ok) {
          return { scripts: orphanScripts.length ? orphanScripts : createDefaultScripts(),
            status: 'corrupted', indexLocked: true, corruptIds: [], orphanScripts,
            errorMessage: '旧版稿库损坏，请在导入/导出中备份并修复索引。' };
        }
        if (!legacy.empty) {
          const migRes = ensurePendingLegacyMigration(false, legacy.scripts);
          if (migRes.ok) {
            return { scripts: migRes.migratedScripts, status: 'ok', corruptIds: [], orphanScripts: [], errorMessage: '' };
          }
          return {
            scripts: legacy.scripts,
            status: 'write_restricted',
            pendingMigration: true,
            corruptIds: [],
            orphanScripts: [],
            errorMessage: '旧版稿件迁移时存储空间不足（原旧版数据完整保留），后续保存将先完成全量迁移。'
          };
        }
      }

      const fresh = [createScript({ title: '未命名提词稿', content: '' })];
      const initRes = saveScriptItem(fresh[0], { force: true, keepRev: true });
      if (initRes.ok) markV1Migrated();
      return {
        scripts: initRes.ok ? [initRes.script] : fresh,
        status: initRes.ok ? 'ok' : 'write_restricted',
        corruptIds: [],
        orphanScripts: orphanScripts,
        errorMessage: initRes.ok ? '' : '本地存储写入失败，当前新建稿件仅暂存于内存。'
      };
    }

    // 检查旧版 v1 数据并原子迁移（若已完成迁移则跳过，避免用户删除键后误复活）
    if (!isV1Migrated()) {
      const legacy = readLegacyScriptsRaw();
      if (!legacy.ok) {
        if (legacy.error === 'corrupted_legacy') {
          return {
            scripts: createDefaultScripts(),
            status: 'corrupted',
            indexLocked: true,
            corruptIds: [],
            orphanScripts: [],
            errorMessage: '检测到旧版本地稿件数据格式损坏（原数据已保留），请在「导入/导出」中修复索引或恢复备份。'
          };
        }
        return {
          scripts: createDefaultScripts(),
          status: 'storage_disabled',
          corruptIds: [],
          orphanScripts: [],
          errorMessage: '无法访问本地存储，当前运行在临时内存模式。'
        };
      }

      if (!legacy.empty) {
        const migRes = ensurePendingLegacyMigration(false, legacy.scripts);
        if (!migRes.ok) {
          return {
            scripts: legacy.scripts,
            status: 'write_restricted',
            pendingMigration: true,
            corruptIds: [],
            orphanScripts: [],
            errorMessage: '旧版稿件迁移时存储空间不足（原旧版数据完整保留），后续保存将先完成全量迁移。'
          };
        }
        return {
          scripts: migRes.migratedScripts,
          status: 'ok',
          corruptIds: [],
          orphanScripts: [],
          errorMessage: ''
        };
      }
    }

    const defaults = createDefaultScripts();
    const seedRes = saveScriptsBulk(defaults, { replaceIndex: true });
    if (seedRes.ok) markV1Migrated();
    return {
      scripts: seedRes.ok ? defaults.map(sc => readScriptById(sc.id) || sc) : defaults,
      status: seedRes.ok ? 'seeded' : 'write_restricted',
      corruptIds: [],
      orphanScripts: scanExistingScriptItems(new Set(defaults.map((d) => d.id))),
      errorMessage: seedRes.ok ? '' : '本地存储写入失败，示例稿件仅在当前会话可用。'
    };
  }

  /**
   * 备份原损坏索引（强校验备份写盘成功）并原子重建索引；
   * 若另一标签页已经把索引修复为健康状态，拒绝覆盖并返回 alreadyRepaired。
   */
  function repairCorruptedIndexWithScripts(scripts, opts) {
    const options = opts || {};
    const health = inspectStorageHealth();
    if (health.healthy && !options.forceWhenHealthy) {
      return { ok: false, alreadyRepaired: true, error: 'already_repaired', savedCount: 0 };
    }

    // 必须先成功留存损坏原值的只读备份，备份失败绝不覆盖原索引
    const idxRaw = safeStorageGet(KEYS.INDEX);
    const legacyRaw = safeStorageGet(KEYS.LEGACY_SCRIPTS);
    const rawToBackup = health.reason === 'corrupted_legacy' ? legacyRaw.value : idxRaw.ok && idxRaw.value !== null ? idxRaw.value : legacyRaw.ok && legacyRaw.value !== null ? legacyRaw.value : null;

    if (rawToBackup !== null) {
      const stampedKey = KEYS.CORRUPT_INDEX_BACKUP + '_' + uid();
      let backupRes = safeStorageSet(stampedKey, rawToBackup);
      if (!backupRes.ok) {
        backupRes = safeStorageSet(KEYS.CORRUPT_INDEX_BACKUP, rawToBackup);
      }
      if (!backupRes.ok) {
        return { ok: false, error: backupRes.error || 'backup_failed', savedCount: 0 };
      }
    }

    // 仅重建索引。锁内重新读取所有有效记录，并合并尚未迁移的健康 v1 旧稿，避免重标后隐藏可迁移旧库
    const current = readIndex();
    const ids = (current.ids || []).filter(id => readScriptById(id));
    const known = new Set(ids);
    for (const sc of scanExistingScriptItems(known)) {
      if (readScriptById(sc.id)) {
        known.add(sc.id);
        ids.push(sc.id);
      }
    }
    const needsMarker = !isV1Migrated();
    const createdV1Ids = [];
    if (needsMarker) {
      const legacy = readLegacyScriptsRaw();
      if (!legacy.ok && legacy.error !== 'corrupted_legacy') {
        return { ok: false, error: legacy.error || 'storage_disabled', savedCount: 0 };
      }
      if (legacy.ok && !legacy.empty && legacy.scripts.length > 0) {
        for (let i = 0; i < legacy.scripts.length; i++) {
          let v1sc = legacy.scripts[i];
          let targetId = v1sc.id;
          if (known.has(targetId) || safeStorageGet(KEYS.ITEM_PREFIX + targetId).value !== null) {
            let newId = uid();
            while (known.has(newId) || safeStorageGet(KEYS.ITEM_PREFIX + newId).value !== null) {
              newId = uid();
            }
            v1sc = Object.assign({}, v1sc, {
              id: newId,
              title: (v1sc.title || '未命名提词稿') + '（旧版）'
            });
            targetId = newId;
          }
          const wv1 = safeStorageSet(KEYS.ITEM_PREFIX + targetId, JSON.stringify(v1sc));
          if (!wv1.ok) {
            createdV1Ids.forEach((cid) => safeStorageRemove(KEYS.ITEM_PREFIX + cid));
            return { ok: false, error: wv1.error, savedCount: 0 };
          }
          createdV1Ids.push(targetId);
          known.add(targetId);
          ids.push(targetId);
        }
      }
      const marked = markV1Migrated();
      if (!marked.ok) {
        createdV1Ids.forEach((cid) => safeStorageRemove(KEYS.ITEM_PREFIX + cid));
        return marked;
      }
    }
    const written = writeIndex(ids);
    if (!written.ok) {
      createdV1Ids.forEach((cid) => safeStorageRemove(KEYS.ITEM_PREFIX + cid));
      if (needsMarker) safeStorageRemove(KEYS.V1_MIGRATED);
      return written;
    }
    return { ok: true, indexedIds: ids, savedCount: ids.length, migratedV1Count: createdV1Ids.length };
  }

  /**
   * 将磁盘上存在但不在当前索引里的孤儿稿件一键并入索引
   */
  function recoverOrphanScripts() {
    const idxRes = readIndex();
    if (!idxRes.ok) return { ok: false, error: idxRes.error, recovered: [] };
    const currentIds = Array.isArray(idxRes.ids) ? idxRes.ids.slice() : [];
    const currentSet = new Set(currentIds);
    const orphans = scanExistingScriptItems(currentSet);
    if (!orphans.length) return { ok: true, recovered: [] };

    const validOrphans = [];
    for (let i = 0; i < orphans.length; i++) {
      const sc = orphans[i];
      // 顺便将内部 id 规范写正为与键名一致
      const w = safeStorageSet(KEYS.ITEM_PREFIX + sc.id, JSON.stringify(sc));
      if (!w.ok) return { ok: false, error: w.error, recovered: [] };
      currentIds.push(sc.id);
      validOrphans.push(sc);
    }

    const iw = writeIndex(currentIds);
    if (!iw.ok) return { ok: false, error: iw.error, recovered: [] };
    return { ok: true, recovered: validOrphans };
  }

  function saveScriptItem(script, opts) {
    const options = opts || {};
    if (script && typeof script.content === 'string' && script.content.length > MAX_SCRIPT_CONTENT_LEN) {
      return {
        ok: false,
        error: 'content_too_large',
        maxLen: MAX_SCRIPT_CONTENT_LEN,
        actualLen: script.content.length
      };
    }
    const normalized = normalizeScript(script);
    if (!normalized) return { ok: false, error: 'invalid_script' };

    const idxRes = ensurePendingLegacyMigration(Boolean(options.allowOverwriteCorruptIndex));
    if (!idxRes.ok && idxRes.error === 'corrupted_index' && !options.allowOverwriteCorruptIndex) {
      return { ok: false, error: 'corrupted_index_locked' };
    }
    if (!idxRes.ok) {
      return { ok: false, error: idxRes.error };
    }

    // 若本次或此前已提交延迟 v1 迁移：
    // 1) 仅认可自身显式记录的安全字符串映射（防 constructor/toString/__proto__ 原型污染），将未落盘编辑导向新 ID；
    // 2) 允许未落盘旧稿首次写盘更新由迁移创建的同名基线记录，若另一页已率先更新则正常拦截冲突。
    const activeRemap = idxRes.didMigrate ? idxRes.idRemap : deferredMigrationRemap;
    const unpersistedMode = !options.requireExistsInIndex;
    let migratedFromId = '';
    const remappedTargetId = unpersistedMode ? getOwnMappedId(activeRemap, normalized.id) : '';
    if (remappedTargetId) {
      migratedFromId = normalized.id;
      normalized.id = remappedTargetId;
    }

    function withMigrationMeta(result) {
      const out = Object.assign({}, result);
      if (migratedFromId) out.migratedFromId = migratedFromId;
      if (idxRes.didMigrate) {
        out.idRemap = idxRes.idRemap;
        out.newlyMigratedScripts = idxRes.migratedScripts;
      } else if (migratedFromId || remappedTargetId) {
        out.idRemap = activeRemap;
        out.newlyMigratedScripts = lastCommittedMigratedScripts;
      }
      return out;
    }

    const currentIds = Array.isArray(idxRes.ids) ? idxRes.ids : [];
    const existsInIndex = currentIds.indexOf(normalized.id) !== -1;

    if (options.requireExistsInIndex && !existsInIndex) {
      return withMigrationMeta({ ok: false, deletedRemotely: true, error: 'deleted_remotely' });
    }

    const existing = readScriptById(normalized.id);
    if (!existing && options.requireExistsInIndex && !options.force) {
      return withMigrationMeta({ ok: false, deletedRemotely: true, error: 'deleted_remotely' });
    }
    const origBaseline = unpersistedMode ? deferredMigrationOriginals.get(normalized.id) : null;
    const matchesMigrationBaseline = Boolean(
      origBaseline &&
      existing &&
      existing.rev === origBaseline.rev &&
      existing.writeToken === origBaseline.writeToken
    );
    const justMigratedUnpersisted = Boolean(idxRes.didMigrate && unpersistedMode);
    if (!options.force && !justMigratedUnpersisted && !matchesMigrationBaseline && existing) {
      const revConflict = typeof options.expectedRev === 'number' && existing.rev !== options.expectedRev;
      const tokenConflict =
        typeof options.expectedRev === 'number' &&
        existing.rev === options.expectedRev &&
        typeof options.expectedWriteToken === 'string' &&
        existing.writeToken !== options.expectedWriteToken;

      if (revConflict || tokenConflict) {
        return withMigrationMeta({
          ok: false,
          conflict: true,
          latest: existing,
          error: 'version_conflict'
        });
      }
    }

    const nextRev = options.keepRev
      ? normalized.rev
      : Math.max(normalized.rev || 1, existing ? existing.rev : 0, options.expectedRev || 0) + (existing ? 1 : 0);

    const toStore = Object.assign({}, normalized, {
      rev: nextRev,
      writeToken: makeWriteToken()
    });

    const itemWrite = safeStorageSet(KEYS.ITEM_PREFIX + toStore.id, JSON.stringify(toStore));
    if (!itemWrite.ok) return withMigrationMeta(itemWrite);

    if (!existsInIndex) {
      // 写索引前再即时重读最新索引，最大限度降低无 Web Locks 环境下的并发覆盖
      const latestIdx = readIndex();
      const baseIds = latestIdx.ok && Array.isArray(latestIdx.ids) ? latestIdx.ids.slice() : currentIds.slice();
      if (baseIds.indexOf(toStore.id) === -1) {
        baseIds.unshift(toStore.id);
        const idxWrite = writeIndex(baseIds);
        if (!idxWrite.ok) {
          if (!existing) safeStorageRemove(KEYS.ITEM_PREFIX + toStore.id);
          return withMigrationMeta(idxWrite);
        }
      }
    }

    deferredMigrationOriginals.delete(toStore.id);

    return withMigrationMeta({
      ok: true,
      script: toStore
    });
  }

  function togglePinById(id, expected) {
    if (!isSafeId(id)) return { ok: false, error: 'invalid_id' };
    const idxRes = ensurePendingLegacyMigration(false);
    if (!idxRes.ok) {
      return {
        ok: false,
        error: idxRes.error === 'corrupted_index' ? 'corrupted_index_locked' : idxRes.error
      };
    }

    const currentIds = Array.isArray(idxRes.ids) ? idxRes.ids : [];
    const latest = readScriptById(id);
    if (!latest || (!idxRes.missing && currentIds.indexOf(id) === -1)) {
      return { ok: false, deletedRemotely: true, error: 'deleted_remotely' };
    }

    if (expected && (latest.rev !== expected.rev || latest.writeToken !== expected.writeToken)) {
      return { ok: false, conflict: true, error: 'version_conflict' };
    }
    const updated = Object.assign({}, latest, {
      pinned: !latest.pinned,
      rev: latest.rev + 1,
      writeToken: makeWriteToken()
    });

    const w = safeStorageSet(KEYS.ITEM_PREFIX + updated.id, JSON.stringify(updated));
    if (!w.ok) return w;

    return { ok: true, script: updated };
  }

  /**
   * 批量写入/恢复/重建：
   * - 逐条记录写入前状态（existedBefore / prevRaw），回滚只删除原本不存在的键，绝不删除既有正文！
   * - replaceIndex 模式下绝不发布部分索引，保证全成或全回滚！
   * - skipExistingIds 模式下，若索引有该 ID 但磁盘正文损坏（readScriptById === null），允许用有效备份覆写修复！
   */
  function saveScriptsBulk(scripts, opts) {
    const options = opts || {};
    const rawList = scripts || [];
    for (let k = 0; k < rawList.length; k++) {
      const item = rawList[k];
      if (item && typeof item.content === 'string' && item.content.length > MAX_SCRIPT_CONTENT_LEN) {
        return {
          ok: false,
          error: 'content_too_large',
          maxLen: MAX_SCRIPT_CONTENT_LEN,
          actualLen: item.content.length,
          savedCount: 0,
          repairedCount: 0,
          skippedCount: 0,
          indexedIds: [],
          repairedIds: []
        };
      }
    }
    const valid = rawList.map((it) => normalizeScript(it)).filter(Boolean);

    const idxRes = ensurePendingLegacyMigration(Boolean(options.allowOverwriteCorruptIndex));
    if (!idxRes.ok && idxRes.error === 'corrupted_index' && !options.allowOverwriteCorruptIndex) {
      return { ok: false, error: 'corrupted_index_locked', savedCount: 0, repairedCount: 0, skippedCount: 0, indexedIds: [], repairedIds: [] };
    }
    if (!idxRes.ok && !options.allowOverwriteCorruptIndex) {
      return { ok: false, error: idxRes.error, savedCount: 0, repairedCount: 0, skippedCount: 0, indexedIds: [], repairedIds: [] };
    }

    const existingIdsInStore = idxRes.ok && Array.isArray(idxRes.ids) ? idxRes.ids.slice() : [];
    const baseIds = options.replaceIndex ? [] : existingIdsInStore.slice();
    const existingSet = new Set(baseIds);

    const newlyIndexedIds = [];
    const repairedIds = [];
    const recoveredOrphanIds = [];
    const rescuedScripts = [];
    const rollbackOps = []; // { id, existedBefore, prevRaw, isRescue, rescueForId, rescueScript, title }
    let skippedCount = 0;

    function attachBulkMigration(res) {
      if (idxRes.ok && idxRes.didMigrate) {
        res.didMigrate = true;
        res.idRemap = idxRes.idRemap;
        res.newlyMigratedScripts = idxRes.migratedScripts;
      }
      return res;
    }

    // 三阶段安全回滚：
    // 1. 先清理本轮新建的普通写入键释放配额；
    // 2. 再倒序恢复所有被覆写原值并核验写回结果；
    // 3. 仅在配对原键未覆盖或确认恢复成功时才删除抢救副本；若原键写回失败，则保留唯一可读的抢救副本并上报。
    function rollbackAll() {
      const failedIds = [];
      const failedItems = [];
      const restoredOkIds = new Set();
      const overwrittenIds = new Set();
      const preservedRescueScripts = [];

      for (let r = rollbackOps.length - 1; r >= 0; r--) {
        const op = rollbackOps[r];
        if (op.existedBefore) {
          overwrittenIds.add(op.id);
        } else if (!op.isRescue) {
          const rm = safeStorageRemove(KEYS.ITEM_PREFIX + op.id);
          if (!rm.ok) {
            failedIds.push(op.id);
            failedItems.push({ id: op.id, title: op.title || op.id });
          }
        }
      }
      for (let r = rollbackOps.length - 1; r >= 0; r--) {
        const op = rollbackOps[r];
        if (op.existedBefore && op.prevRaw !== null) {
          const rs = safeStorageSet(KEYS.ITEM_PREFIX + op.id, op.prevRaw);
          const verify = rs.ok ? safeStorageGet(KEYS.ITEM_PREFIX + op.id) : { ok: false };
          if (rs.ok && verify.ok && verify.value === op.prevRaw) {
            restoredOkIds.add(op.id);
          } else {
            failedIds.push(op.id);
            failedItems.push({ id: op.id, title: op.title || op.id });
          }
        }
      }
      for (let r = rollbackOps.length - 1; r >= 0; r--) {
        const op = rollbackOps[r];
        if (!op.existedBefore && op.isRescue) {
          const canSafeRemove = !overwrittenIds.has(op.rescueForId) || restoredOkIds.has(op.rescueForId);
          if (canSafeRemove) {
            const rmRescue = safeStorageRemove(KEYS.ITEM_PREFIX + op.id);
            if (!rmRescue.ok) {
              failedIds.push(op.id);
              failedItems.push({ id: op.id, title: op.title || op.id });
            }
          } else if (op.rescueScript) {
            preservedRescueScripts.push(op.rescueScript);
          }
        }
      }
      return {
        ok: failedIds.length === 0,
        failedIds: failedIds,
        failedItems: failedItems,
        preservedRescueScripts: preservedRescueScripts
      };
    }

    const occupiedIds = new Set(existingIdsInStore);
    valid.forEach((v) => occupiedIds.add(v.id));

    for (let i = 0; i < valid.length; i++) {
      const sc = Object.assign({}, valid[i], { writeToken: makeWriteToken() });
      const prevGet = safeStorageGet(KEYS.ITEM_PREFIX + sc.id);
      const existedBefore = prevGet.ok && prevGet.value !== null;
      const healthyExisting = readScriptById(sc.id);

      // 备份合并模式：跳过磁盘上已有健康正文且已在索引的稿件；若为健康未入索引孤儿稿，则安全纳入索引同时保留本地原文
      if (options.skipExistingIds && healthyExisting !== null) {
        if (!existingSet.has(sc.id)) {
          existingSet.add(sc.id);
          newlyIndexedIds.push(sc.id);
          recoveredOrphanIds.push(sc.id);
        } else {
          skippedCount += 1;
        }
        continue;
      }

      // 若原键下存有内部 ID 错配但正文可读的记录，先用独立 ID 抢救留存，失败则中止覆盖！
      if (existedBefore && healthyExisting === null) {
        const salvaged = readScriptForSalvage(sc.id);
        if (salvaged && (salvaged.content !== sc.content || salvaged.title !== sc.title)) {
          let rescueId = uid();
          while (occupiedIds.has(rescueId) || safeStorageGet(KEYS.ITEM_PREFIX + rescueId).value !== null) {
            rescueId = uid();
          }
          occupiedIds.add(rescueId);
          const rescuedCopy = Object.assign({}, salvaged, {
            id: rescueId,
            title: (salvaged.title || '未命名提词稿') + '（抢救原稿）',
            writeToken: makeWriteToken()
          });
          const rw = safeStorageSet(KEYS.ITEM_PREFIX + rescuedCopy.id, JSON.stringify(rescuedCopy));
          if (!rw.ok) {
            const rbRescue = rollbackAll();
            return attachBulkMigration({
              ok: false,
              error: rw.error,
              rollbackIncomplete: !rbRescue.ok,
              rollbackFailedIds: rbRescue.failedIds,
              rollbackFailedItems: rbRescue.failedItems,
              preservedRescueScripts: rbRescue.preservedRescueScripts,
              savedCount: 0,
              repairedCount: 0,
              skippedCount: skippedCount,
              indexedIds: [],
              repairedIds: [],
              recoveredOrphanIds: [],
              rescuedScripts: []
            });
          }
          rollbackOps.push({
            id: rescuedCopy.id,
            existedBefore: false,
            prevRaw: null,
            isRescue: true,
            rescueForId: sc.id,
            rescueScript: rescuedCopy,
            title: rescuedCopy.title
          });
          newlyIndexedIds.push(rescuedCopy.id);
          rescuedScripts.push(rescuedCopy);
        }
      }

      const isRepairingCorrupt = options.skipExistingIds && existingSet.has(sc.id) && healthyExisting === null;

      const w = safeStorageSet(KEYS.ITEM_PREFIX + sc.id, JSON.stringify(sc));
      if (!w.ok) {
        // replaceIndex 模式绝不发布不完整索引，完整回滚保留全部原正文与旧索引
        if (options.replaceIndex) {
          const rb = rollbackAll();
          return attachBulkMigration({
            ok: false,
            error: w.error,
            rollbackIncomplete: !rb.ok,
            rollbackFailedIds: rb.failedIds,
            rollbackFailedItems: rb.failedItems,
            preservedRescueScripts: rb.preservedRescueScripts,
            savedCount: 0,
            repairedCount: 0,
            skippedCount: skippedCount,
            indexedIds: [],
            repairedIds: [],
            recoveredOrphanIds: [],
            rescuedScripts: []
          });
        }

        // 增量恢复模式：若已有部分成功写入，尝试把已成功条目并入最新索引；若连索引都写不下则完整回滚
        if (newlyIndexedIds.length > 0 || repairedIds.length > 0) {
          const latestIdx = readIndex();
          const curBase = latestIdx.ok && Array.isArray(latestIdx.ids) ? latestIdx.ids.slice() : baseIds.slice();
          const curSet = new Set(curBase);
          newlyIndexedIds.forEach((id) => {
            if (!curSet.has(id)) {
              curSet.add(id);
              curBase.push(id);
            }
          });
          const partialIdx = writeIndex(curBase);
          if (partialIdx.ok) {
            return attachBulkMigration({
              ok: false,
              error: w.error,
              savedCount: newlyIndexedIds.length,
              repairedCount: repairedIds.length,
              skippedCount: skippedCount,
              indexedIds: newlyIndexedIds,
              repairedIds: repairedIds,
              recoveredOrphanIds: recoveredOrphanIds,
              rescuedScripts: rescuedScripts,
              preservedRescueScripts: []
            });
          }
        }
        const rb = rollbackAll();
        return attachBulkMigration({
          ok: false,
          error: w.error,
          rollbackIncomplete: !rb.ok,
          rollbackFailedIds: rb.failedIds,
          rollbackFailedItems: rb.failedItems,
          preservedRescueScripts: rb.preservedRescueScripts,
          savedCount: 0,
          repairedCount: 0,
          skippedCount: skippedCount,
          indexedIds: [],
          repairedIds: [],
          recoveredOrphanIds: [],
          rescuedScripts: []
        });
      }

      rollbackOps.push({
        id: sc.id,
        existedBefore: existedBefore,
        prevRaw: existedBefore ? prevGet.value : null,
        isRescue: false,
        title: sc.title
      });

      if (isRepairingCorrupt) {
        repairedIds.push(sc.id);
      } else if (!existingSet.has(sc.id)) {
        existingSet.add(sc.id);
        newlyIndexedIds.push(sc.id);
      }
    }

    let finalIds;
    if (options.replaceIndex) {
      finalIds = newlyIndexedIds.slice();
    } else {
      const latestIdx = readIndex();
      const curBase = latestIdx.ok && Array.isArray(latestIdx.ids) ? latestIdx.ids.slice() : baseIds.slice();
      const curSet = new Set(curBase);
      newlyIndexedIds.forEach((id) => {
        if (!curSet.has(id)) {
          curSet.add(id);
          curBase.push(id);
        }
      });
      finalIds = curBase;
    }

    const idxWrite = writeIndex(finalIds);
    if (!idxWrite.ok) {
      const rb = rollbackAll();
      return attachBulkMigration({
        ok: false,
        error: idxWrite.error,
        rollbackIncomplete: !rb.ok,
        rollbackFailedIds: rb.failedIds,
        rollbackFailedItems: rb.failedItems,
        preservedRescueScripts: rb.preservedRescueScripts,
        savedCount: 0,
        repairedCount: 0,
        skippedCount: skippedCount,
        indexedIds: [],
        repairedIds: [],
        recoveredOrphanIds: [],
        rescuedScripts: []
      });
    }

    if (options.replaceIndex) markV1Migrated();

    return attachBulkMigration({
      ok: true,
      savedCount: newlyIndexedIds.length,
      repairedCount: repairedIds.length,
      skippedCount: skippedCount,
      indexedIds: newlyIndexedIds,
      repairedIds: repairedIds,
      recoveredOrphanIds: recoveredOrphanIds,
      rescuedScripts: rescuedScripts,
      preservedRescueScripts: []
    });
  }

  function deleteScriptById(id, expected) {
    if (!isSafeId(id)) return { ok: false, error: 'invalid_id' };
    const idxRes = ensurePendingLegacyMigration(false);
    if (!idxRes.ok) {
      return {
        ok: false,
        error: idxRes.error === 'corrupted_index' ? 'corrupted_index_locked' : idxRes.error
      };
    }

    if (expected) {
      const latest = readScriptById(id);
      if (!latest || latest.rev !== expected.rev || latest.writeToken !== expected.writeToken) {
        return { ok: false, conflict: true, error: 'version_conflict' };
      }
    }
    // 写索引前即时重读最新索引，避免覆盖其他标签页刚新增的稿件
    const latestIdx = readIndex();
    const baseIds = latestIdx.ok && Array.isArray(latestIdx.ids) ? latestIdx.ids : idxRes.ids;
    if (Array.isArray(baseIds)) {
      const nextIds = baseIds.filter((itemId) => itemId !== id);
      // 若本次删除将清空索引，必须先确保 v1 迁移完成标记落盘成功；若失败则保留原索引与原稿，防止旧稿复活
      if (nextIds.length === 0 && !isV1Migrated()) {
        const flagWrite = markV1Migrated();
        if (!flagWrite.ok) return flagWrite;
      }
      const iw = writeIndex(nextIds);
      if (!iw.ok) return iw;
    }

    const removed = safeStorageRemove(KEYS.ITEM_PREFIX + id);
    if (!removed.ok && Array.isArray(baseIds) && baseIds.includes(id)) {
      const restored = writeIndex(baseIds);
      if (!restored.ok) return { ...removed, rollbackIncomplete: true };
    }
    return removed;
  }

  function createScript(opts) {
    const now = Date.now();
    const o = opts || {};
    return {
      id: uid(),
      title: (o.title || '').trim() || '未命名提词稿',
      content: typeof o.content === 'string' ? o.content : '',
      pinned: Boolean(o.pinned),
      createdAt: now,
      updatedAt: now,
      rev: 1,
      writeToken: makeWriteToken()
    };
  }

  function loadSettings() {
    const res = safeStorageGet(KEYS.SETTINGS);
    if (!res.ok || !res.value) return Object.assign({}, DEFAULT_SETTINGS);
    const parsed = safeJsonParse(res.value);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
      return Object.assign({}, DEFAULT_SETTINGS);
    }
    return sanitizeSettings(parsed.data);
  }

  function saveSettings(settings) {
    const clean = sanitizeSettings(settings);
    return safeStorageSet(KEYS.SETTINGS, JSON.stringify(clean));
  }

  function getActiveId() {
    const res = safeStorageGet(KEYS.ACTIVE_ID);
    return res.ok && isSafeId(res.value) ? res.value : '';
  }

  function setActiveId(id) {
    return safeStorageSet(KEYS.ACTIVE_ID, isSafeId(id) ? id : '');
  }

  function buildBackupPayload(scripts, settings) {
    return JSON.stringify(
      {
        app: 'LitePrompter',
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: sanitizeSettings(settings),
        // 备份导出绝不静默截断长文稿，保留完整正文供抢救
        scripts: (scripts || []).map((it) => normalizeScript(it, null, { preserveContentLength: true })).filter(Boolean)
      },
      null,
      2
    );
  }

  function parseBackupPayload(jsonText) {
    const data = JSON.parse(jsonText);
    if (!data || typeof data !== 'object' || !Array.isArray(data.scripts)) {
      throw new Error('备份文件格式无效：未找到 scripts 列表');
    }
    if (data.app !== undefined && data.app !== 'LitePrompter') {
      throw new Error('不是轻词提词器（LitePrompter）导出的备份文件');
    }
    if (data.scripts.length > MAX_BACKUP_SCRIPTS) {
      throw new Error('备份稿件数量超过上限（最多支持 ' + MAX_BACKUP_SCRIPTS + ' 篇）');
    }

    const scripts = [];
    const seenIds = new Set();
    let invalidCount = 0;
    let duplicateInFile = 0;
    let oversizeCount = 0;

    for (let i = 0; i < data.scripts.length; i++) {
      const rawItem = data.scripts[i];
      if (rawItem && typeof rawItem.content === 'string' && rawItem.content.length > MAX_SCRIPT_CONTENT_LEN) {
        oversizeCount += 1;
        continue;
      }
      const norm = normalizeScript(rawItem);
      if (!norm) {
        invalidCount += 1;
        continue;
      }
      if (seenIds.has(norm.id)) {
        duplicateInFile += 1;
        continue;
      }
      seenIds.add(norm.id);
      scripts.push(norm);
    }

    const settings =
      data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)
        ? sanitizeSettings(data.settings)
        : null;

    return { scripts, settings, invalidCount, duplicateInFile, oversizeCount };
  }

  // 跨标签页互斥锁异步封装（常规 UI 写入路径统一使用）
  function saveScriptItemLocked(script, opts) {
    return withStoreLock(() => saveScriptItem(script, opts));
  }
  function togglePinByIdLocked(id, expected) {
    return withStoreLock(() => togglePinById(id, expected));
  }
  function deleteScriptByIdLocked(id, expected) {
    return withStoreLock(() => deleteScriptById(id, expected));
  }
  function saveScriptsBulkLocked(scripts, opts) {
    return withStoreLock(() => saveScriptsBulk(scripts, opts));
  }
  function repairCorruptedIndexLocked(scripts, opts) {
    return withStoreLock(() => repairCorruptedIndexWithScripts(scripts, opts));
  }
  function recoverOrphanScriptsLocked() {
    return withStoreLock(() => recoverOrphanScripts());
  }
  function saveDetachedDraftLocked(script) {
    return withStoreLock(() => saveDetachedDraft(script));
  }
  function removeDetachedDraftLocked(id, expectedToken) {
    return withStoreLock(() => removeDetachedDraft(id, expectedToken));
  }

  NS.Storage = {
    KEYS,
    DEFAULT_SETTINGS,
    MAX_BACKUP_SCRIPTS,
    MAX_SCRIPT_CONTENT_LEN,
    MAX_BACKUP_BYTES,
    uid,
    isSafeId,
    hasWebLocks,
    hasActiveForeignFallbackLock,
    withStoreLock,
    sanitizeSettings,
    toggleHorizontalMirrorMode,
    inspectStorageHealth,
    loadAll,
    readIndex,
    readScriptById,
    loadDetachedDrafts,
    saveDetachedDraft,
    saveDetachedDraftLocked,
    removeDetachedDraft,
    removeDetachedDraftLocked,
    saveScriptItem,
    saveScriptItemLocked,
    togglePinById,
    togglePinByIdLocked,
    saveScriptsBulk,
    saveScriptsBulkLocked,
    repairCorruptedIndexWithScripts,
    repairCorruptedIndexLocked,
    recoverOrphanScripts,
    recoverOrphanScriptsLocked,
    deleteScriptById,
    deleteScriptByIdLocked,
    createScript,
    loadSettings,
    saveSettings,
    getActiveId,
    setActiveId,
    buildBackupPayload,
    parseBackupPayload
  };
})(window);
