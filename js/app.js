/* =========================================================
   轻词提词器 LitePrompter - 主应用控制器
   Web Locks 跨标签互斥持久化、writeToken 冲突校验、分离草稿与孤儿恢复
   ========================================================= */
(function (global) {
  'use strict';

  const NS = (global.LitePrompter = global.LitePrompter || {});
  const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
  const MAX_DOCX_IMPORT_BYTES = 10 * 1024 * 1024;
  const EXPECTED_SW_VERSION = 'v1.7.6';

  const state = {
    scripts: [],
    activeId: '',
    editorScriptId: '',
    editorBaseRev: 1,
    editorWriteToken: '',
    searchQuery: '',
    settings: null,
    dirtyIds: new Set(),
    unpersistedIds: new Set(),  // 从未成功落盘的新建稿件
    detachedDraftIds: new Set(), // 独立恢复草稿，需要另存为新稿件
    exitDrafts: new Map(),
    recoveryFailures: new Map(),
    unsavedDraftIds: new Set(),  // 独立草稿尚在防抖或写入失败（仅存在内存），退出页面前需提醒用户
    editSeqs: new Map(),         // 每篇稿件递增的编辑序号，防止异步写盘回调误清期间新输入的 dirty 标记
    lastPersistedSeqs: new Map(), // 记录最近一次成功落盘的编辑序号，防止滞后异步保存覆写较新同步刷盘正文
    inFlightSaves: new Map(),    // 同稿并发保存串行链，防止同页两次排队保存互相误判跨标签冲突
    corruptIds: [],
    orphanCount: 0,
    saveTimers: new Map(),
    healthCheckTimer: null,
    busyAction: false,
    warnedOversizeIds: new Set(),
    indexLocked: false,
    conflictPromptOpen: false,
    activeModal: null,
    lastFocusedEl: null,
    confirmCallback: null,
    confirmCancelCallback: null
  };

  let prompter = null;
  const dom = {};

  function $(id) {
    return document.getElementById(id);
  }

  function getNativeBridge() {
    try {
      const nb = global.LitePrompterNative;
      if (nb && typeof nb.isNativeApp === 'function' && nb.isNativeApp()) {
        return nb;
      }
    } catch (_) {}
    return null;
  }

  function init() {
    cacheDom();
    state.settings = NS.Storage.loadSettings();

    const loaded = NS.Storage.loadAll();
    state.scripts = loaded.scripts;
    state.indexLocked = Boolean(loaded.indexLocked);
    state.corruptIds = Array.isArray(loaded.corruptIds) ? loaded.corruptIds : [];
    state.orphanCount = Array.isArray(loaded.orphanScripts) ? loaded.orphanScripts.length : 0;

    if (loaded.status === 'write_restricted' || loaded.status === 'storage_disabled') {
      state.scripts.forEach((s) => state.unpersistedIds.add(s.id));
    }

    // 恢复此前保存在独立草稿区的分离草稿：
    // 1) 同 ID 碰撞且正文不同时拆分为独立恢复副本，并识别历史已拆副本避免重复生成；
    // 2) 因旧数组迁移写盘失败而仅存内存的草稿同样纳入视图与导出范围，确保用户可导出与后续自动重试。
    const savedDrafts = NS.Storage.loadDetachedDrafts();
    let restoredDraftCount = 0;
    let migrationPendingCount = 0;
    if (savedDrafts.length > 0) {
      const formalMap = new Map(state.scripts.map((s) => [s.id, s]));
      const existingIds = new Set(formalMap.keys());
      const restoredList = [];

      function isMatchingRecoveredSplit(candidate, srcDraft) {
        if (!candidate || !srcDraft) return false;
        if (formalMap.has(candidate.id) || candidate.id === srcDraft.id) return false;
        if (candidate.content !== srcDraft.content) return false;
        if (Number(candidate.createdAt || 0) !== Number(srcDraft.createdAt || 0)) return false;
        if (Number(candidate.updatedAt || 0) !== Number(srcDraft.updatedAt || 0)) return false;
        if (candidate.recoveredFromId && candidate.recoveredFromId === srcDraft.id) return true;
        const baseTitle = srcDraft.title || '未命名提词稿';
        return candidate.title === srcDraft.title || candidate.title === baseTitle + '（恢复副本）';
      }

      // 先登记非碰撞草稿（含既有恢复副本），再处理与正式稿同 ID 的碰撞条目
      savedDrafts.forEach((draft) => {
        if (!formalMap.has(draft.id) && !existingIds.has(draft.id)) {
          restoredList.push(draft);
          state.detachedDraftIds.add(draft.id);
          state.dirtyIds.add(draft.id);
          existingIds.add(draft.id);
          if (!draft.draftPersisted || draft.migrationPending) {
            state.unsavedDraftIds.add(draft.id);
            state.recoveryFailures.set(draft.id, 'quota_exceeded');
            migrationPendingCount += 1;
          }
          restoredDraftCount += 1;
        }
      });

      savedDrafts.forEach((draft) => {
        if (!formalMap.has(draft.id)) return;
        const formal = formalMap.get(draft.id);
        if (formal && formal.content === draft.content && formal.title === draft.title) {
          NS.Storage.removeDetachedDraft(draft.id, draft.writeToken);
          return;
        }
        if (savedDrafts.some((cand) => isMatchingRecoveredSplit(cand, draft))) {
          // 前次启动已成功生成恢复副本但清理源键失败，本次直接重清源键，不再制造重复副本
          NS.Storage.removeDetachedDraft(draft.id, draft.writeToken);
          return;
        }
        let newId = NS.Storage.uid();
        while (existingIds.has(newId)) newId = NS.Storage.uid();
        const splitDraft = Object.assign({}, draft, {
          id: newId,
          draftPersisted: false,
          writeToken: '',
          recoveredFromId: draft.id,
          title: (draft.title || '未命名提词稿') + '（恢复副本）'
        });
        const migSave = NS.Storage.saveDetachedDraft(splitDraft);
        if (migSave.ok) {
          NS.Storage.removeDetachedDraft(draft.id, draft.writeToken);
        } else {
          state.unsavedDraftIds.add(splitDraft.id);
          state.recoveryFailures.set(splitDraft.id, migSave.error || 'storage_disabled');
          migrationPendingCount += 1;
        }
        restoredList.unshift(splitDraft);
        state.detachedDraftIds.add(splitDraft.id);
        state.dirtyIds.add(splitDraft.id);
        existingIds.add(splitDraft.id);
        restoredDraftCount += 1;
      });

      if (restoredList.length > 0) {
        state.scripts = restoredList.concat(state.scripts);
      }
    }

    const savedActive = NS.Storage.getActiveId();
    const exists = state.scripts.some((s) => s.id === savedActive);
    state.activeId = exists ? savedActive : state.scripts[0].id;
    NS.Storage.setActiveId(state.activeId);

    prompter = new NS.PrompterEngine({
      getSettings: () => state.settings,
      updateSettings: (patch) => updateSettings(patch),
      resetSettings: () => resetAllSettings(),
      showToast: showToast,
      requestAccess: requestAccess,
      onClose: () => {
        syncQuickBar();
        applyUiTheme(state.settings.uiTheme);
      }
    });

    applyUiTheme(state.settings.uiTheme);
    syncQuickBar();
    syncStorageMaintenanceUi();
    renderScriptList();
    loadActiveScriptIntoEditor();
    initResponsiveSidebar();
    bindEvents();
    updateEnvironmentBadge();
    registerServiceWorker();

    if (
      loaded.status === 'storage_disabled' ||
      loaded.status === 'corrupted' ||
      loaded.status === 'partial_corrupted' ||
      loaded.status === 'write_restricted'
    ) {
      setSaveStatus('error', loaded.status === 'storage_disabled' ? '存储受限' : state.indexLocked ? '索引已锁定' : '数据异常');
      showToast(loaded.errorMessage);
    } else if (migrationPendingCount > 0) {
      refreshActiveSaveStatus();
      syncRecoveryStatus();
      showToast('有 ' + migrationPendingCount + ' 篇旧草稿迁移待重试（仅在当前页面），请尽快导出或清理存储空间');
    } else if (restoredDraftCount > 0) {
      showToast('已恢复 ' + restoredDraftCount + ' 份独立暂存草稿，可在顶部横幅点击「另存为新稿件」');
    } else if (state.orphanCount > 0 && loaded.errorMessage) {
      showToast(loaded.errorMessage);
    }
  }

  function cacheDom() {
    dom.studioView = $('studioView');
    dom.prompterOverlay = $('prompterOverlay');
    dom.sidebar = $('sidebar');
    dom.sidebarBackdrop = $('sidebarBackdrop');
    dom.btnToggleSidebar = $('btnToggleSidebar');
    dom.saveStatus = $('saveStatus');
    dom.btnExportUnsaved = $('btnExportUnsaved');
    dom.envStatusBadge = $('envStatusBadge');

    dom.btnQuickPaste = $('btnQuickPaste');
    dom.btnImportExport = $('btnImportExport');
    dom.btnThemeToggle = $('btnThemeToggle');
    dom.iconSun = $('iconSun');
    dom.iconMoon = $('iconMoon');
    dom.btnShortcutsHelp = $('btnShortcutsHelp');
    dom.btnStartPrompter = $('btnStartPrompter');

    dom.btnNewScript = $('btnNewScript');
    dom.btnPasteNewScript = $('btnPasteNewScript');
    dom.searchInput = $('searchInput');
    dom.scriptList = $('scriptList');
    dom.librarySummary = $('librarySummary');

    dom.editorPane = $('editorPane');
    dom.dropOverlay = $('dropOverlay');
    dom.detachedDraftBanner = $('detachedDraftBanner');
    dom.btnSaveDetachedAsNew = $('btnSaveDetachedAsNew');
    dom.btnDiscardDetached = $('btnDiscardDetached');
    dom.titleInput = $('scriptTitleInput');
    dom.contentInput = $('scriptContentInput');
    dom.statChars = $('statChars');
    dom.statDuration = $('statDuration');
    dom.statChapters = $('statChapters');

    dom.quickSpeed = $('quickSpeed');
    dom.quickSpeedVal = $('quickSpeedVal');
    dom.quickFontSize = $('quickFontSize');
    dom.quickFontSizeVal = $('quickFontSizeVal');
    dom.quickStepButtons = Array.from(document.querySelectorAll('.quick-bar button[data-quick-key]'));
    dom.quickMirrorBtn = $('quickMirrorBtn');
    dom.quickMirrorState = $('quickMirrorState');
    dom.quickCountdownBtn = $('quickCountdownBtn');
    dom.quickCountdownState = $('quickCountdownState');

    dom.pasteModal = $('pasteModal');
    dom.pasteModalHint = $('pasteModalHint');
    dom.pasteTextarea = $('pasteTextarea');
    dom.btnReadClipboardDirect = $('btnReadClipboardDirect');
    dom.btnClearPasteArea = $('btnClearPasteArea');
    dom.btnPasteAsNew = $('btnPasteAsNew');
    dom.btnPasteReplace = $('btnPasteReplace');
    dom.btnPasteAppend = $('btnPasteAppend');

    dom.ioModal = $('ioModal');
    dom.corruptRepairSection = $('corruptRepairSection');
    dom.corruptRepairDesc = $('corruptRepairDesc');
    dom.btnRepairIndex = $('btnRepairIndex');
    dom.orphanRecoverSection = $('orphanRecoverSection');
    dom.orphanRecoverDesc = $('orphanRecoverDesc');
    dom.btnRecoverOrphans = $('btnRecoverOrphans');
    dom.btnImportTextFile = $('btnImportTextFile');
    dom.fileImportText = $('fileImportText');
    dom.btnExportTxt = $('btnExportTxt');
    dom.btnExportMd = $('btnExportMd');
    dom.btnBackupJson = $('btnBackupJson');
    dom.btnRestoreJson = $('btnRestoreJson');
    dom.fileRestoreJson = $('fileRestoreJson');

    dom.shortcutsModal = $('shortcutsModal');

    dom.accessModal = $('accessModal');
    dom.accessSettings = $('permissionSettings');
    dom.confirmModal = $('confirmModal');
    dom.confirmTitle = $('confirmTitle');
    dom.confirmMessage = $('confirmMessage');
    dom.btnConfirmCancel = $('btnConfirmCancel');
    dom.btnConfirmOk = $('btnConfirmOk');

    dom.toastContainer = $('toastContainer');
  }

  function bindEvents() {
    $('accessDeny').addEventListener('click', () => finishAccess('deny'));
    $('accessOnce').addEventListener('click', () => finishAccess('once'));
    $('accessAlways').addEventListener('click', () => finishAccess('always'));
    dom.accessSettings.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-access]');
      if (!button || !Object.prototype.hasOwnProperty.call(accessTypes, button.dataset.access)) return;
      const kind = button.dataset.access;
      try {
        localStorage.removeItem('liteprompter.access.' + kind);
        updateAccessSettings();
        showToast('已撤销' + accessTypes[kind][0] + '授权');
      } catch (_) {
        showToast('无法撤销权限，请检查本机存储设置');
      }
    });

    dom.btnToggleSidebar.addEventListener('click', toggleSidebar);
    dom.sidebarBackdrop.addEventListener('click', () => setSidebarCollapsed(true));

    dom.btnThemeToggle.addEventListener('click', () => {
      const next = state.settings.uiTheme === 'dark' ? 'light' : 'dark';
      updateSettings({ uiTheme: next });
      applyUiTheme(next);
    });

    dom.btnStartPrompter.addEventListener('click', () => startPrompter());

    dom.btnNewScript.addEventListener('click', async () => {
      const created = await createAndSelectScript({ title: '未命名提词稿', content: '' });
      if (created.conflict) return;
      if (created.saved) {
        dom.titleInput.focus();
        dom.titleInput.select();
        if (isNarrowScreen()) setSidebarCollapsed(true);
        showToast('已新建稿件');
      } else if (created.script) {
        dom.titleInput.focus();
        if (isNarrowScreen()) setSidebarCollapsed(true);
      }
    });

    document.addEventListener('paste', handleManualPaste);
    document.addEventListener('input', cancelPendingPaste, true);
    document.addEventListener('pointerdown', cancelPendingPaste, true);
    dom.btnPasteNewScript.addEventListener('click', () => requestAccess('clipboard', handleDirectPasteNewScript));
    dom.btnQuickPaste.addEventListener('click', () => {
      requestAccess('clipboard', async () => {
        const result = await readForPaste();
        if (result) await openPasteModal(result);
      },
        () => openPasteModal({ ok: true, text: '' }));
    });

    dom.searchInput.addEventListener('input', () => {
      state.searchQuery = dom.searchInput.value.trim().toLowerCase();
      renderScriptList();
    });

    dom.titleInput.addEventListener('input', onEditorChanged);
    dom.contentInput.addEventListener('input', onEditorChanged);

    if (dom.btnSaveDetachedAsNew) {
      dom.btnSaveDetachedAsNew.addEventListener('click', () => {
        const sc = getActiveScript();
        if (sc && state.detachedDraftIds.has(sc.id)) {
          saveDetachedDraftAsNewScript(sc);
        }
      });
    }
    if (dom.btnDiscardDetached) {
      dom.btnDiscardDetached.addEventListener('click', () => {
        const sc = getActiveScript();
        if (sc && state.detachedDraftIds.has(sc.id)) {
          discardDetachedDraft(sc);
        }
      });
    }

    // Web 切后台仍走互斥保存。退出时使用独立恢复草稿，不争抢正式库的锁。
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (getNativeBridge()) {
          flushAllDirtyScriptsSync();
        } else {
          checkpointDirtyScripts();
          flushAllDirtyScriptsLocked();
        }
      }
    });
    window.addEventListener('pagehide', () => {
      if (getNativeBridge()) {
        flushAllDirtyScriptsSync();
      } else {
        checkpointDirtyScripts();
      }
    });
    window.addEventListener('beforeunload', (e) => {
      if (getNativeBridge()) {
        flushAllDirtyScriptsSync();
        return;
      }
      if (hasPendingRegularDirty()) {
        checkpointDirtyScripts();
        if (NS.Storage.hasWebLocks()) {
          flushAllDirtyScriptsLocked();
        }
        e.preventDefault();
        e.returnValue = '';
      }
    });

    window.addEventListener('storage', handleCrossTabStorage);
    dom.btnExportUnsaved.addEventListener('click', () => exportCurrentScript('txt', { skipSave: true }));

    document.querySelector('.editor-toolbar').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      handleToolbarAction(btn.dataset.action);
    });

    dom.quickSpeed.addEventListener('input', () => {
      updateSettings({ speed: Number(dom.quickSpeed.value) });
      syncQuickBar();
    });
    dom.quickFontSize.addEventListener('input', () => {
      updateSettings({ fontSize: Number(dom.quickFontSize.value) });
      syncQuickBar();
    });

    // 底部快捷栏速度/字号「− / +」精细步进按钮（按指针与具体按钮隔离抑制态，触控取消绝不吞掉键盘点击）
    let quickHoldDelay = null;
    let quickHoldInterval = null;
    let quickActiveBtn = null;
    let quickActivePointerId = null;
    let quickSuppressedBtn = null;
    let quickSuppressTimer = null;
    const clearQuickSuppress = () => {
      quickSuppressedBtn = null;
      if (quickSuppressTimer) {
        clearTimeout(quickSuppressTimer);
        quickSuppressTimer = null;
      }
    };
    const stopQuickHold = () => {
      if (quickHoldDelay) {
        clearTimeout(quickHoldDelay);
        quickHoldDelay = null;
      }
      if (quickHoldInterval) {
        clearInterval(quickHoldInterval);
        quickHoldInterval = null;
      }
      quickActiveBtn = null;
      quickActivePointerId = null;
    };
    const applyQuickStep = (btn) => {
      if (!btn || btn.disabled) {
        stopQuickHold();
        return;
      }
      const key = btn.dataset.quickKey;
      const delta = Number(btn.dataset.quickDelta);
      if (!key || !Number.isFinite(delta)) return;
      const cur = Number(state.settings[key]);
      if (!Number.isFinite(cur)) return;
      const patch = {};
      patch[key] = Math.round((cur + delta) * 1000) / 1000;
      updateSettings(patch);
      syncQuickBar();
    };
    dom.quickStepButtons.forEach((btn) => {
      btn.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (btn.disabled) return;
        e.preventDefault();
        stopQuickHold();
        clearQuickSuppress();
        quickActiveBtn = btn;
        quickActivePointerId = e.pointerId;
        quickSuppressedBtn = btn;
        applyQuickStep(btn);
        quickHoldDelay = setTimeout(() => {
          quickHoldInterval = setInterval(() => {
            if (btn.disabled || (prompter && prompter.isOpen)) {
              stopQuickHold();
              return;
            }
            applyQuickStep(btn);
          }, 75);
        }, 380);
      });
      btn.addEventListener('pointerup', (e) => {
        if (quickActiveBtn === btn && (quickActivePointerId === null || e.pointerId === quickActivePointerId)) {
          stopQuickHold();
          if (quickSuppressedBtn === btn) {
            if (quickSuppressTimer) clearTimeout(quickSuppressTimer);
            quickSuppressTimer = setTimeout(clearQuickSuppress, 350);
          }
          if (typeof btn.blur === 'function') btn.blur();
        }
      });
      const cancelQuickPointer = (e) => {
        if (quickActiveBtn === btn && (quickActivePointerId === null || e.pointerId === quickActivePointerId)) {
          stopQuickHold();
          clearQuickSuppress();
        }
      };
      btn.addEventListener('pointercancel', cancelQuickPointer);
      btn.addEventListener('pointerleave', cancelQuickPointer);
      btn.addEventListener('click', (e) => {
        if (e.detail > 0 && quickSuppressedBtn === btn) {
          clearQuickSuppress();
          return;
        }
        applyQuickStep(btn);
      });
    });
    window.addEventListener('blur', () => {
      stopQuickHold();
      clearQuickSuppress();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopQuickHold();
        clearQuickSuppress();
      }
    });
    dom.quickMirrorBtn.addEventListener('click', () => {
      const next = NS.Storage.toggleHorizontalMirrorMode(state.settings.mirror);
      updateSettings({ mirror: next });
      syncQuickBar();
      showToast(next === 'horizontal' || next === 'both' ? '已开启水平镜像模式' : '已关闭水平镜像模式');
    });
    dom.quickCountdownBtn.addEventListener('click', () => {
      const order = [0, 3, 5];
      const idx = order.indexOf(Number(state.settings.countdown));
      const next = order[(idx + 1) % order.length];
      updateSettings({ countdown: next });
      syncQuickBar();
    });

    let dragCounter = 0;
    const hasFileDrag = (e) =>
      e.dataTransfer && e.dataTransfer.types && Array.from(e.dataTransfer.types).includes('Files');

    dom.editorPane.addEventListener('dragenter', (e) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dragCounter += 1;
      dom.dropOverlay.hidden = false;
    });
    dom.editorPane.addEventListener('dragover', (e) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
    });
    dom.editorPane.addEventListener('dragleave', (e) => {
      if (dragCounter === 0) return;
      if (!hasFileDrag(e) && dom.dropOverlay.hidden) return;
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) dom.dropOverlay.hidden = true;
    });
    dom.editorPane.addEventListener('drop', (e) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dragCounter = 0;
      dom.dropOverlay.hidden = true;
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) requestAccess('file', () => importLocalTextFile(file));
    });

    dom.btnReadClipboardDirect.addEventListener('click', () => requestAccess('clipboard', readIntoPasteArea));
    async function readIntoPasteArea() {
      const original = dom.pasteTextarea.value;
      const res = await readForPaste();
      if (!res || state.activeModal !== dom.pasteModal || dom.pasteTextarea.value !== original) return;
      if (res.ok) {
        dom.pasteTextarea.value = res.text;
        showToast(res.text ? '已读取系统剪贴板' : '剪贴板当前为空');
      } else {
        allowNextPaste(dom.pasteTextarea);
        showToast(res.reason || '请直接在下方输入框内长按粘贴或按 Ctrl+V');
        dom.pasteTextarea.focus();
      }
    }
    dom.btnClearPasteArea.addEventListener('click', () => {
      dom.pasteTextarea.value = '';
      dom.pasteTextarea.focus();
    });
    dom.btnPasteAsNew.addEventListener('click', () => applyPastedContent('new'));
    dom.btnPasteReplace.addEventListener('click', () => applyPastedContent('replace'));
    dom.btnPasteAppend.addEventListener('click', () => applyPastedContent('append'));

    dom.btnImportExport.addEventListener('click', () => {
      refreshHealthFlagsFromDisk();
      syncStorageMaintenanceUi();
      updateAccessSettings();
      openModal(dom.ioModal);
    });
    if (dom.btnRepairIndex) {
      dom.btnRepairIndex.addEventListener('click', handleRepairCorruptedIndex);
    }
    if (dom.btnRecoverOrphans) {
      dom.btnRecoverOrphans.addEventListener('click', handleRecoverOrphans);
    }
    bindFilePicker(dom.btnImportTextFile, dom.fileImportText, importLocalTextFile);
    dom.btnExportTxt.addEventListener('click', () => exportCurrentScript('txt'));
    dom.btnExportMd.addEventListener('click', () => exportCurrentScript('md'));
    dom.btnBackupJson.addEventListener('click', exportFullBackup);
    bindFilePicker(dom.btnRestoreJson, dom.fileRestoreJson, restoreBackupFile);

    dom.btnShortcutsHelp.addEventListener('click', () => openModal(dom.shortcutsModal));

    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = $(btn.dataset.close);
        if (target) closeModal(target, { asCancel: true });
      });
    });

    [dom.accessModal, dom.pasteModal, dom.ioModal, dom.shortcutsModal, dom.confirmModal].forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop, { asCancel: true });
      });
    });

    dom.btnConfirmCancel.addEventListener('click', () => {
      closeModal(dom.confirmModal, { asCancel: true });
    });
    dom.btnConfirmOk.addEventListener('click', () => {
      const okCb = state.confirmCallback;
      state.confirmCallback = null;
      state.confirmCancelCallback = null;
      closeModal(dom.confirmModal, { asCancel: false });
      if (typeof okCb === 'function') okCb();
    });

    document.addEventListener('keydown', (e) => {
      if (state.activeModal) {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeModal(state.activeModal, { asCancel: true });
          return;
        }
        if (e.key === 'Tab') {
          trapModalTab(e, state.activeModal);
        }
        return;
      }

      if (prompter && prompter.isOpen) return;

      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        startPrompter();
      }
    });
  }

  /* ==================== 保存状态、健康检查与统一解锁 ==================== */
  function setSaveStatus(mode, text) {
    if (mode === 'saved' && Array.from(state.exitDrafts.values()).some(draft => draft.cleanupPending)) {
      mode = 'error';
      text = '正文已保存，恢复副本待清理';
    }
    dom.saveStatus.textContent = text;
    dom.saveStatus.classList.toggle('is-saving', mode === 'saving');
    dom.saveStatus.classList.toggle('is-error', mode === 'error');
    syncRecoveryStatus();
  }

  function syncRecoveryStatus() {
    const error = state.recoveryFailures.get(state.activeId);
    dom.btnExportUnsaved.hidden = !error;
    dom.btnExportUnsaved.title = error ? formatWriteError(error) : '';
  }

  function refreshActiveSaveStatus() {
    const active = getActiveScript();
    if (state.indexLocked) {
      setSaveStatus('error', '索引已锁定');
    } else if (active && state.detachedDraftIds.has(active.id)) {
      setSaveStatus('error', state.unsavedDraftIds.has(active.id) ? '草稿仅内存' : '已暂存草稿区');
    } else if (active && active.content.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN) {
      setSaveStatus('error', '超出 50 万字上限');
    } else if (active && state.recoveryFailures.has(active.id)) {
      setSaveStatus('error', '恢复未落盘，请导出');
    } else if (active && (state.dirtyIds.has(active.id) || state.unpersistedIds.has(active.id))) {
      setSaveStatus('error', '未保存（待重试）');
    } else if (state.dirtyIds.size > 0 || state.unpersistedIds.size > 0) {
      setSaveStatus('error', '部分未保存');
    } else {
      setSaveStatus('saved', '已本地保存');
    }
  }

  function refreshHealthFlagsFromDisk() {
    const health = NS.Storage.inspectStorageHealth();
    state.corruptIds = health.corruptIds || [];
    state.orphanCount = (health.orphanScripts || []).length;
    if (health.healthy && state.indexLocked) {
      state.indexLocked = false;
    }
  }

  function syncStorageMaintenanceUi() {
    if (dom.corruptRepairSection) {
      const showRepair = state.indexLocked || state.corruptIds.length > 0;
      dom.corruptRepairSection.hidden = !showRepair;
      if (dom.corruptRepairDesc) {
        dom.corruptRepairDesc.textContent = state.indexLocked
          ? '检测到原有本地索引损坏，当前处于防覆盖保护状态。建议先导出当前抢救的文稿，再点击下方按钮备份原损坏数据并重建索引。'
          : '检测到 ' + state.corruptIds.length + ' 篇稿件条目损坏，可直接导入含同 ID 的有效备份自动修复，或点击下方按钮清理异常索引条目。';
      }
    }
    if (dom.orphanRecoverSection) {
      dom.orphanRecoverSection.hidden = state.indexLocked || state.orphanCount === 0;
      if (dom.orphanRecoverDesc && state.orphanCount > 0) {
        dom.orphanRecoverDesc.textContent =
          '检测到 ' + state.orphanCount + ' 篇本地存储中未加入目录的孤儿稿件，点击即可安全找回至左侧列表。';
      }
    }
  }

  function getNativeDeviceLabel() {
    const nb = getNativeBridge();
    if (nb && typeof nb.getPlatform === 'function') {
      try {
        if (nb.getPlatform() === 'windows') return '本机';
      } catch (_) {}
    }
    return '平板';
  }

  function formatWriteError(errCode, extra) {
    if (errCode === 'lock_timeout') {
      return '另一标签页正在写入本地数据，请稍后重试';
    }
    if (errCode === 'lock_unavailable') {
      return '本地存储受限，无法获取跨标签页写入锁，当前修改已保留在编辑区';
    }
    if (errCode === 'content_too_large') {
      return '单篇正文超过 50 万字符上限，未能自动保存，请拆分文稿或先导出备份';
    }
    if (errCode === 'quota_exceeded') return '本地存储空间已满，请删除旧稿件或导出备份后重试';
    if (errCode === 'storage_disabled') return '浏览器禁止了本地存储写入，当前修改仅暂存在内存中';
    if (errCode === 'corrupted_index_locked') {
      return '原有本地索引已损坏且受保护，请在右上角「导入/导出」中修复索引或恢复备份';
    }
    if (errCode === 'version_conflict') return '另一页面已修改稿件，请检查最新内容后重试';
    if (errCode === 'already_repaired') return '另一标签页已修复索引，当前列表已同步';
    if (extra && extra.rollbackIncomplete) {
      return '写入失败且有 ' + (extra.rollbackFailedIds ? extra.rollbackFailedIds.length : 1) + ' 条原记录未能完全回滚，请立即导出当前文稿备份';
    }
    return '本地保存失败，请及时导出文稿以防丢失';
  }

  /**
   * 统一解锁重建后的状态清理与同步（独立修复入口和备份恢复解锁共用，避免遗留未落盘标记）
   */
  function finalizeIndexUnlock(persistedIds) {
    state.indexLocked = false;
    state.corruptIds = [];
    const ids = NS.Storage.readIndex().ids || persistedIds || [];
    const disk = ids.map(NS.Storage.readScriptById).filter(Boolean);
    const edited = state.scripts.filter(sc => state.dirtyIds.has(sc.id) || state.unpersistedIds.has(sc.id));
    for (const sc of edited) {
      if (state.detachedDraftIds.has(sc.id)) continue;
      const stored = disk.find(item => item.id === sc.id);
      if (!stored || stored.rev !== sc.rev || stored.writeToken !== sc.writeToken) {
        // 冲突时把页面里的编辑移入独立草稿，同时展示磁盘新版。
        const oldId = sc.id;
        const seq = getEditSeq(oldId);
        cancelScriptSaveTimer(oldId);
        sc.id = NS.Storage.uid();
        sc.title += '（修复前编辑）';
        if (state.activeId === oldId) state.activeId = sc.id;
        state.dirtyIds.delete(oldId);
        state.unpersistedIds.delete(oldId);
        state.dirtyIds.add(sc.id);
        state.detachedDraftIds.add(sc.id);
        state.unsavedDraftIds.add(sc.id);
        if (persistDetachedDraftNow(sc).ok) cleanupSavedCheckpoint(oldId, seq);
      } else {
        scheduleScriptSave(sc);
      }
    }
    const held = new Set(edited.map(sc => sc.id));
    state.scripts = edited.concat(disk.filter(sc => !held.has(sc.id)));
    if (!state.scripts.length) {
      const fresh = NS.Storage.loadAll();
      state.scripts = fresh.scripts;
      if (fresh.status === 'write_restricted') state.scripts.forEach(sc => state.unpersistedIds.add(sc.id));
    }
    if (!state.scripts.some(sc => sc.id === state.activeId)) state.activeId = state.scripts[0].id;
    loadActiveScriptIntoEditor();
    refreshHealthFlagsFromDisk();
    syncStorageMaintenanceUi();
    renderScriptList();
  }

  function handleRepairCorruptedIndex() {
    if (state.activeModal === dom.ioModal) {
      closeModal(dom.ioModal, { asCancel: false });
    }
    // 修复索引时排除已远端删除的分离草稿，避免按原 ID 复活
    const repairable = state.scripts.filter((s) => !state.detachedDraftIds.has(s.id));
    openConfirm(
      '备份原异常数据并重建索引',
      '系统将先校验并留存原损坏数据的只读备份，再从本机最新有效稿件重建索引，保留待保存的编辑。是否继续？',
      async () => {
        const res = await NS.Storage.repairCorruptedIndexLocked(repairable);
        if (res.alreadyRepaired) {
          finalizeIndexUnlock();
          showToast('另一标签页已修复本地索引，本页已自动同步');
          return;
        }
        if (res.ok) {
          finalizeIndexUnlock(res.indexedIds);
          if (!state.dirtyIds.size && !state.unpersistedIds.size) setSaveStatus('saved', '已修复并保存');
          showToast('本地索引已重建，共保存 ' + res.savedCount + ' 篇稿件');
        } else {
          showToast(formatWriteError(res.error, res));
        }
      }
    );
  }

  async function handleRecoverOrphans() {
    const res = await NS.Storage.recoverOrphanScriptsLocked();
    if (!res.ok) {
      showToast(formatWriteError(res.error));
      return;
    }
    const localIds = new Set(state.scripts.map((s) => s.id));
    let added = 0;
    (res.recovered || []).forEach((sc) => {
      if (!localIds.has(sc.id)) {
        state.scripts.push(sc);
        localIds.add(sc.id);
        added += 1;
      }
    });
    state.orphanCount = 0;
    syncStorageMaintenanceUi();
    renderScriptList();
    if (state.activeModal === dom.ioModal) closeModal(dom.ioModal, { asCancel: false });
    showToast(added > 0 ? '已成功找回 ' + added + ' 篇未索引稿件' : '未发现可新增找回的孤儿稿件');
  }

  /* ==================== 响应式侧边栏 ==================== */
  function isNarrowScreen() {
    return window.innerWidth <= 900;
  }

  function initResponsiveSidebar() {
    setSidebarCollapsed(isNarrowScreen());
    window.addEventListener('resize', () => {
      const collapsed = dom.studioView.classList.contains('sidebar-collapsed');
      dom.sidebarBackdrop.hidden = !isNarrowScreen() || collapsed;
      dom.sidebar.inert = collapsed;
      dom.sidebar.setAttribute('aria-hidden', String(collapsed));
    });
  }

  function toggleSidebar() {
    const collapsed = dom.studioView.classList.contains('sidebar-collapsed');
    setSidebarCollapsed(!collapsed);
  }

  function setSidebarCollapsed(collapsed) {
    dom.studioView.classList.toggle('sidebar-collapsed', collapsed);
    dom.sidebarBackdrop.hidden = collapsed || !isNarrowScreen();
    dom.sidebar.inert = Boolean(collapsed);
    dom.sidebar.setAttribute('aria-hidden', String(Boolean(collapsed)));
    if (collapsed && dom.sidebar.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }

  /* ==================== 主题与设置 ==================== */
  function applyUiTheme(theme) {
    const isLight = theme === 'light';
    document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');
    dom.iconSun.classList.toggle('is-hidden', isLight);
    dom.iconMoon.classList.toggle('is-hidden', !isLight);
    if (isLight) {
      dom.iconSun.setAttribute('hidden', '');
      dom.iconMoon.removeAttribute('hidden');
    } else {
      dom.iconSun.removeAttribute('hidden');
      dom.iconMoon.setAttribute('hidden', '');
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', isLight ? '#EEECE6' : '#0A0B0D');
    }
    const nb = getNativeBridge();
    if (nb && typeof nb.setStatusBarTheme === 'function') {
      try {
        nb.setStatusBarTheme(isLight);
      } catch (_) {}
    }
  }

  function updateSettings(patch) {
    state.settings = NS.Storage.sanitizeSettings(Object.assign({}, state.settings, patch));
    const res = NS.Storage.saveSettings(state.settings);
    if (!res.ok) {
      showToast(formatWriteError(res.error));
    }
    return res.ok;
  }

  function resetAllSettings() {
    const keepUiTheme = state.settings.uiTheme;
    state.settings = NS.Storage.sanitizeSettings(
      Object.assign({}, NS.Storage.DEFAULT_SETTINGS, { uiTheme: keepUiTheme })
    );
    const res = NS.Storage.saveSettings(state.settings);
    if (!res.ok) showToast(formatWriteError(res.error));
    syncQuickBar();
  }

  function syncRangeFill(el) {
    if (!el) return;
    const min = Number(el.min) || 0;
    const max = Number(el.max) || 100;
    const val = Number(el.value);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    el.style.setProperty('--range-pct', pct.toFixed(2) + '%');
  }

  function syncQuickBar() {
    const s = state.settings;
    dom.quickSpeed.value = String(s.speed);
    dom.quickSpeedVal.textContent = Number(s.speed).toFixed(1);
    syncRangeFill(dom.quickSpeed);
    dom.quickFontSize.value = String(s.fontSize);
    dom.quickFontSizeVal.textContent = s.fontSize + 'px';
    syncRangeFill(dom.quickFontSize);

    if (dom.quickStepButtons) {
      const quickBounds = { speed: [0.5, 15], fontSize: [28, 110] };
      dom.quickStepButtons.forEach((btn) => {
        const key = btn.dataset.quickKey;
        const delta = Number(btn.dataset.quickDelta);
        const range = quickBounds[key];
        if (!range) return;
        const val = Number(s[key]);
        btn.disabled = delta < 0 ? val <= range[0] + 1e-6 : val >= range[1] - 1e-6;
      });
    }

    const mirrored = s.mirror === 'horizontal' || s.mirror === 'both';
    dom.quickMirrorBtn.classList.toggle('active', mirrored);
    dom.quickMirrorState.textContent = mirrored ? '开' : '关';

    const cd = Number(s.countdown) || 0;
    dom.quickCountdownBtn.classList.toggle('active', cd > 0);
    dom.quickCountdownState.textContent = cd > 0 ? cd + '秒' : '关闭';
  }

  /* ==================== 稿件管理、互斥锁持久化与冲突协调 ==================== */
  function getActiveScript() {
    return state.scripts.find((s) => s.id === state.activeId) || state.scripts[0];
  }

  function getEditSeq(scriptId) {
    return state.editSeqs.get(scriptId) || 0;
  }

  function bumpEditSeq(scriptId) {
    const next = getEditSeq(scriptId) + 1;
    state.editSeqs.set(scriptId, next);
    return next;
  }

  function hasPendingRegularDirty() {
    if (state.unsavedDraftIds.size > 0) return true;
    for (const id of state.dirtyIds) {
      if (!state.detachedDraftIds.has(id)) return true;
    }
    return false;
  }

  function migratePerScriptState(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    [state.dirtyIds, state.unpersistedIds, state.detachedDraftIds, state.unsavedDraftIds, state.warnedOversizeIds].forEach(
      (setObj) => {
        if (setObj.has(oldId)) {
          setObj.delete(oldId);
          setObj.add(newId);
        }
      }
    );
    [state.editSeqs, state.lastPersistedSeqs, state.recoveryFailures, state.exitDrafts].forEach((mapObj) => {
      if (mapObj.has(oldId)) {
        const v = mapObj.get(oldId);
        mapObj.delete(oldId);
        if (!mapObj.has(newId)) mapObj.set(newId, v);
      }
    });
    if (state.saveTimers.has(oldId)) {
      clearTimeout(state.saveTimers.get(oldId));
      state.saveTimers.delete(oldId);
    }
    if (state.activeId === oldId) {
      state.activeId = newId;
      NS.Storage.setActiveId(newId);
    }
    if (state.editorScriptId === oldId) {
      state.editorScriptId = newId;
    }
  }

  function applyDeferredMigrationResult(res) {
    if (!res) return;
    const remap = res.idRemap;
    const migratedList = Array.isArray(res.newlyMigratedScripts) ? res.newlyMigratedScripts : [];
    const byId = new Map(state.scripts.map((s) => [s.id, s]));
    const remappedKeys = remap && typeof remap === 'object' ? Object.keys(remap) : [];
    const savedId = res.ok && res.script ? res.script.id : '';
    let changed = false;

    remappedKeys.forEach((oldId) => {
      if (!NS.Storage.isSafeId(oldId)) return;
      if (!Object.prototype.hasOwnProperty.call(remap, oldId)) return;
      const newId = remap[oldId];
      if (!NS.Storage.isSafeId(newId) || oldId === newId) return;
      const sc = byId.get(oldId);
      const isUnpersistedOld = state.unpersistedIds.has(oldId) && !state.detachedDraftIds.has(oldId);
      if (sc && (isUnpersistedOld || oldId === res.migratedFromId)) {
        sc.id = newId;
        migratePerScriptState(oldId, newId);
        byId.delete(oldId);
        byId.set(newId, sc);
        changed = true;
      }
    });

    if (migratedList.length > 0) {
      migratedList.forEach((diskSc) => {
        if (!diskSc || !NS.Storage.isSafeId(diskSc.id)) return;
        const existingLocal = byId.get(diskSc.id);
        if (!existingLocal) {
          state.scripts.push(diskSc);
          byId.set(diskSc.id, diskSc);
          changed = true;
        } else if (!state.dirtyIds.has(diskSc.id) && !state.unpersistedIds.has(diskSc.id)) {
          Object.assign(existingLocal, diskSc);
          changed = true;
        } else if (state.unpersistedIds.has(diskSc.id) && (!res.ok || (savedId && diskSc.id !== savedId))) {
          // 迁移已在磁盘建立该新键但当前稿尚有待落盘编辑：同步磁盘基准 rev/writeToken，并取消未入索引标记
          existingLocal.rev = diskSc.rev;
          existingLocal.writeToken = diskSc.writeToken;
          if (diskSc.id === state.editorScriptId) {
            state.editorBaseRev = diskSc.rev;
            state.editorWriteToken = diskSc.writeToken;
          }
          state.unpersistedIds.delete(diskSc.id);
          changed = true;
        }
      });
    }
    if (changed) {
      renderScriptList();
    }
  }

  function persistDetachedDraftNow(script) {
    if (!script) return { ok: false, error: 'invalid_script' };
    if (script.draftPersisted && !state.unsavedDraftIds.has(script.id)) return { ok: true };
    const snapSeq = getEditSeq(script.id);
    let res = NS.Storage.saveDetachedDraft(script);
    if (res.conflict) {
      // 另一标签页已修改或删除原草稿：立即把当前草稿对象迁移到全新冲突副本 ID，避免后续重复新建副本与状态卡死
      const oldId = script.id;
      const newId = NS.Storage.uid();
      const baseTitle = script.title || '未命名提词稿';
      const newTitle = baseTitle.endsWith('（冲突副本）') ? baseTitle : baseTitle + '（冲突副本）';
      const copy = {
        ...script,
        id: newId,
        draftPersisted: false,
        writeToken: '',
        title: newTitle
      };
      res = NS.Storage.saveDetachedDraft(copy);
      if (res.ok) {
        migratePerScriptState(oldId, newId);
        state.exitDrafts.delete(newId);
        state.recoveryFailures.delete(newId);
        script.id = newId;
        script.title = newTitle;
        script.writeToken = copy.writeToken;
        script.draftPersisted = true;
        if (getEditSeq(newId) === snapSeq) {
          state.unsavedDraftIds.delete(newId);
        } else {
          state.unsavedDraftIds.add(newId);
        }
        if (state.activeId === newId && dom.titleInput) {
          dom.titleInput.value = newTitle;
        }
        renderScriptList();
        syncDetachedDraftBanner();
        setSaveStatus('error', '已转存为冲突副本');
        showToast('独立草稿已在另一页面变化，本页输入已转存为冲突副本');
        return Object.assign({}, res, { conflictMigrated: true, oldId: oldId, newId: newId });
      }
      state.unsavedDraftIds.add(oldId);
      recordCheckpointResult(oldId, res);
      if (oldId === state.activeId) {
        setSaveStatus('error', res.error === 'content_too_large' ? '超出 50 万字上限' : '草稿仅内存');
      }
      return res;
    }
    if (res.ok && getEditSeq(script.id) === snapSeq) {
      state.unsavedDraftIds.delete(script.id);
      cleanupSavedCheckpoint(script.id, snapSeq);
    } else {
      state.unsavedDraftIds.add(script.id);
    }
    recordCheckpointResult(script.id, res);
    if (script.id === state.activeId && state.detachedDraftIds.has(script.id)) {
      setSaveStatus('error', res.ok ? '已暂存草稿区' : res.error === 'content_too_large' ? '超出 50 万字上限' : '草稿仅内存');
    }
    return res;
  }

  function scheduleDetachedDraftSave(script) {
    const targetId = script.id;
    cancelScriptSaveTimer(targetId);
    state.unsavedDraftIds.add(targetId);
    const timer = setTimeout(() => {
      state.saveTimers.delete(targetId);
      if (!state.detachedDraftIds.has(script.id) || !state.scripts.includes(script)) return;
      NS.Storage.withStoreLock(() => {
        if (state.detachedDraftIds.has(script.id) && state.scripts.includes(script)) {
          return persistDetachedDraftNow(script);
        }
        return { ok: true };
      }).then(
        (lockRes) => {
          if (!lockRes || !lockRes.ok) {
            state.unsavedDraftIds.add(script.id);
            recordCheckpointResult(script.id, lockRes || { ok: false, error: 'lock_timeout' });
            if (script.id === state.activeId) {
              setSaveStatus('error', '草稿待重试（请导出）');
            }
            if (lockRes && (lockRes.error === 'lock_timeout' || lockRes.error === 'lock_unavailable')) {
              showToast(formatWriteError(lockRes.error, lockRes));
            }
          }
        },
        () => {
          state.unsavedDraftIds.add(script.id);
          recordCheckpointResult(script.id, { ok: false, error: 'lock_timeout' });
          if (script.id === state.activeId) {
            setSaveStatus('error', '草稿待重试（请导出）');
          }
        }
      );
    }, 280);
    state.saveTimers.set(targetId, timer);
  }

  function syncDetachedDraftBanner() {
    if (!dom.detachedDraftBanner) return;
    const sc = getActiveScript();
    const show = Boolean(sc && state.detachedDraftIds.has(sc.id));
    dom.detachedDraftBanner.hidden = !show;
  }

  function cancelScriptSaveTimer(scriptId) {
    const timer = state.saveTimers.get(scriptId);
    if (timer) {
      clearTimeout(timer);
      state.saveTimers.delete(scriptId);
    }
  }

  function scheduleScriptSave(script) {
    const targetId = script.id;
    cancelScriptSaveTimer(targetId);
    const timer = setTimeout(() => {
      state.saveTimers.delete(targetId);
      persistScript(script);
    }, 280);
    state.saveTimers.set(targetId, timer);
  }

  async function saveDetachedDraftAsNewScript(localScript) {
    if (!localScript) return { ok: false };
    if (state.busyAction) {
      showToast('正在保存处理中，请稍候…');
      return { ok: false, busy: true };
    }
    state.busyAction = true;
    try {
      const oldId = localScript.id;
      cancelScriptSaveTimer(oldId);
      let snapSeq = getEditSeq(oldId);
      const res = await NS.Storage.withStoreLock(() => {
        // 在互斥锁内即时读取最新编辑内容并冻结 snapSeq，保证等锁期间的新输入直接随新稿落盘，绝不在未保存时先删草稿
        snapSeq = getEditSeq(oldId);
        const newCopy = NS.Storage.createScript({
          title: localScript.title || '未命名提词稿',
          content: localScript.content,
          pinned: localScript.pinned
        });
        return NS.Storage.saveScriptItem(newCopy, { force: true, keepRev: true });
      });
      if (res.ok) {
        const savedScript = res.script;
        const editedDuringSave = getEditSeq(oldId) !== snapSeq;
        if (editedDuringSave) {
          savedScript.title = localScript.title;
          savedScript.content = localScript.content;
          savedScript.updatedAt = Date.now();
        }

        // 若等锁后微任务阶段又产生新输入，仅先建立新保护，不提前删除唯一草稿副本
        let rmDraftRes = { ok: true };
        if (editedDuringSave) {
          checkpointScript(localScript);
        } else {
          rmDraftRes = removeDraftCopies(oldId, snapSeq);
        }

        const idx = state.scripts.findIndex((s) => s.id === oldId);
        if (rmDraftRes.ok) {
          if (idx >= 0) state.scripts[idx] = savedScript;
          else state.scripts.unshift(savedScript);

          state.dirtyIds.delete(oldId);
          state.unpersistedIds.delete(oldId);
          state.detachedDraftIds.delete(oldId);
          state.unsavedDraftIds.delete(oldId);
          state.recoveryFailures.delete(oldId);
          state.editSeqs.delete(oldId);
          state.lastPersistedSeqs.delete(oldId);
        } else {
          // 旧草稿持久化清理失败时保留旧草稿条目在列表，同时新增已保存的新稿并明确提醒用户
          state.scripts.unshift(savedScript);
        }

        if (editedDuringSave) {
          bumpEditSeq(savedScript.id);
          state.dirtyIds.add(savedScript.id);
        }

        if (state.activeId === oldId) {
          state.activeId = savedScript.id;
          NS.Storage.setActiveId(state.activeId);
          if (editedDuringSave) {
            state.editorScriptId = savedScript.id;
            state.editorBaseRev = savedScript.rev;
            state.editorWriteToken = savedScript.writeToken || '';
            updateEditorStats(savedScript.content);
          } else {
            loadActiveScriptIntoEditor();
          }
        }
        renderScriptList();
        syncDetachedDraftBanner();

        if (editedDuringSave) {
          scheduleScriptSave(savedScript);
        }

        if (!rmDraftRes.ok) {
          setSaveStatus('error', editedDuringSave ? '旧草稿清理失败，同步新输入…' : '旧草稿清理失败');
          showToast(
            editedDuringSave
              ? '已另存为新稿件并正在同步刚输入的内容，但旧暂存草稿未能从本地存储清除，请稍后手动删除重试'
              : '已另存为新稿件，但旧暂存草稿未能从本地存储清除，请稍后手动删除重试'
          );
        } else if (editedDuringSave) {
          setSaveStatus('saving', '同步新输入…');
          showToast('已另存为新稿件，正在同步刚输入的内容');
        } else {
          setSaveStatus('saved', '已另存为新稿件');
          showToast(rmDraftRes.remoteModified ? '已另存为新稿件（另一页面更新后的原草稿已保留）' : '已将本地草稿另存为新稿件');
        }
        return { ok: true, script: savedScript, draftCleanupFailed: !rmDraftRes.ok };
      }
      state.dirtyIds.add(oldId);
      state.detachedDraftIds.add(oldId);
      persistDetachedDraftNow(localScript);
      syncDetachedDraftBanner();
      showToast(formatWriteError(res.error, res));
      return { ok: false, error: res.error };
    } finally {
      state.busyAction = false;
    }
  }

  function discardDetachedDraft(localScript) {
    if (!localScript) return;
    const oldId = localScript.id;
    openConfirm(
      '放弃独立暂存草稿',
      '确定永久放弃草稿「' + (localScript.title || '未命名提词稿') + '」吗？此操作无法撤销。',
      async () => {
        cancelScriptSaveTimer(oldId);
        const rmRes = removeDraftCopies(oldId);
        if (!rmRes.ok) {
          showToast('删除本地草稿失败，请重试：' + formatWriteError(rmRes.error));
          return;
        }
        state.dirtyIds.delete(oldId);
        state.unpersistedIds.delete(oldId);
        state.detachedDraftIds.delete(oldId);
        state.unsavedDraftIds.delete(oldId);
        state.recoveryFailures.delete(oldId);
        state.editSeqs.delete(oldId);
        state.lastPersistedSeqs.delete(oldId);
        const curIdx = state.scripts.findIndex((s) => s.id === oldId);
        if (curIdx >= 0) state.scripts.splice(curIdx, 1);
        await ensureNonEmptyLibraryAfterRemoval(oldId);
        syncDetachedDraftBanner();
        showToast(rmRes.remoteModified ? '另一页面已接管该草稿，已保留对方更新并从当前列表移除' : '已放弃该独立草稿');
      }
    );
  }

  async function createAndSelectScript(opts) {
    if (state.busyAction) {
      showToast('正在保存处理中，请稍候…');
      return { script: null, saved: false, busy: true };
    }
    state.busyAction = true;
    try {
      const flushRes = await flushPendingSave(state.activeId);
      if (flushRes.conflict || flushRes.deletedRemotely || state.conflictPromptOpen) {
        return { script: null, saved: false, conflict: true };
      }

      const item = NS.Storage.createScript(opts);
      let saveRes;
      if (state.indexLocked) {
        saveRes = { ok: false, error: 'corrupted_index_locked' };
      } else {
        saveRes = await NS.Storage.saveScriptItemLocked(item, { force: true, keepRev: true });
      }

      if (!saveRes.ok) {
        state.dirtyIds.add(item.id);
        state.unpersistedIds.add(item.id);
        setSaveStatus('error', state.indexLocked ? '索引已锁定' : '未保存（仅内存）');
        showToast(formatWriteError(saveRes.error, saveRes));
      } else {
        setSaveStatus(state.dirtyIds.size > 0 ? 'error' : 'saved', state.dirtyIds.size > 0 ? '部分未保存' : '已本地保存');
      }

      const finalScript = saveRes.ok ? saveRes.script : item;
      state.scripts.unshift(finalScript);
      state.activeId = finalScript.id;
      NS.Storage.setActiveId(state.activeId);
      renderScriptList();
      loadActiveScriptIntoEditor();
      return { script: finalScript, saved: saveRes.ok, error: saveRes.error, conflict: false };
    } finally {
      state.busyAction = false;
    }
  }

  function loadActiveScriptIntoEditor() {
    const script = getActiveScript();
    if (!script) return;
    dom.titleInput.value = script.title;
    dom.contentInput.value = script.content;
    state.editorScriptId = script.id;
    state.editorBaseRev = script.rev;
    state.editorWriteToken = script.writeToken || '';
    updateEditorStats(script.content);
    syncDetachedDraftBanner();

    if (state.indexLocked) {
      setSaveStatus('error', '索引已锁定');
    } else if (state.detachedDraftIds.has(script.id)) {
      setSaveStatus('error', state.unsavedDraftIds.has(script.id) ? '草稿仅内存' : '已暂存草稿区');
    } else if (script.content.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN) {
      setSaveStatus('error', '超出 50 万字上限');
    } else if (state.dirtyIds.has(script.id) || state.unpersistedIds.has(script.id)) {
      setSaveStatus('error', '未保存（待重试）');
    } else if (state.dirtyIds.size === 0) {
      setSaveStatus('saved', '已本地保存');
    }
  }

  function onEditorChanged() {
    const script = getActiveScript();
    if (!script) return;
    const targetId = script.id;
    script.title = dom.titleInput.value;
    script.content = dom.contentInput.value;
    script.updatedAt = Date.now();
    bumpEditSeq(targetId);
    state.dirtyIds.add(targetId);

    updateEditorStats(script.content);
    updateActiveCardDom(script, { reorder: false });

    // 超出 50 万字符上限时立即提示，绝不静默截断
    if (script.content.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN) {
      cancelScriptSaveTimer(targetId);
      if (state.detachedDraftIds.has(targetId)) {
        state.unsavedDraftIds.add(targetId);
      }
      setSaveStatus('error', '超出 50 万字上限');
      if (!state.warnedOversizeIds.has(targetId)) {
        state.warnedOversizeIds.add(targetId);
        showToast(formatWriteError('content_too_large'));
      }
      return;
    }
    state.warnedOversizeIds.delete(targetId);

    // 若是已被远端删除的分离草稿，按 280ms 防抖持久化到独立草稿单键（绝不复活原 ID）
    if (state.detachedDraftIds.has(targetId)) {
      syncDetachedDraftBanner();
      setSaveStatus('saving', '暂存草稿中…');
      scheduleDetachedDraftSave(script);
      return;
    }

    setSaveStatus('saving', '保存中…');
    scheduleScriptSave(script);
  }

  async function flushPendingSave(targetId) {
    const id = targetId || state.activeId;
    if (!id) return { ok: true };
    cancelScriptSaveTimer(id);
    if (state.detachedDraftIds.has(id)) {
      const sc = state.scripts.find((s) => s.id === id);
      const draftRes = sc ? persistDetachedDraftNow(sc) : { ok: true };
      return {
        ok: Boolean(draftRes && draftRes.ok),
        detached: true,
        conflictMigrated: Boolean(draftRes && draftRes.conflictMigrated),
        error: draftRes && draftRes.error ? draftRes.error : undefined
      };
    }
    // 若当前已有同稿在途保存，先等待其完成后再决定是否还需落盘新编辑
    const existingFlight = state.inFlightSaves.get(id);
    if (existingFlight) {
      await existingFlight.catch(() => {});
    }
    if (!state.dirtyIds.has(id)) return { ok: true };
    const script = state.scripts.find((s) => s.id === id);
    if (!script) {
      state.dirtyIds.delete(id);
      state.unpersistedIds.delete(id);
      return { ok: true };
    }
    return persistScript(script);
  }

  async function flushAllDirtyScriptsLocked() {
    // 跟踪稿件对象引用而非静态 ID 快照，确保延迟迁移重映射后续待保存稿件不会漏存
    const targets = state.scripts.filter((sc) => state.dirtyIds.has(sc.id));
    for (let i = 0; i < targets.length; i++) {
      const sc = targets[i];
      const curId = sc.id;
      if (!state.dirtyIds.has(curId)) continue;
      if (state.detachedDraftIds.has(curId)) {
        cancelScriptSaveTimer(curId);
        persistDetachedDraftNow(sc);
        continue;
      }
      if (state.indexLocked) continue;
      await flushPendingSave(curId);
    }
  }

  function recordCheckpointResult(id, result) {
    if (result.ok) state.recoveryFailures.delete(id);
    else state.recoveryFailures.set(id, result.error || 'storage_disabled');
    if (id === state.activeId) syncRecoveryStatus();
  }

  function cleanupExitDraft(id, savedSeq = Infinity) {
    const draft = state.exitDrafts.get(id);
    if (!draft || draft.seq > savedSeq) return { ok: true };
    const result = NS.Storage.removeDetachedDraft(draft.draftId, draft.token);
    if (result.ok) {
      state.exitDrafts.delete(id);
      return result;
    }
    if (result.conflict) {
      // 该检查点已被另一标签页修改或删除，解除旧关联不再覆写或重复删除对方的副本
      state.exitDrafts.delete(id);
      return { ok: true, conflictBypassed: true };
    }
    return result;
  }

  // 仅重试已被正式保存取代的副本。后续编辑重写检查点后，旧定时器不得删除它。
  function cleanupSavedCheckpoint(id, seq) {
    const result = cleanupExitDraft(id, seq);
    if (result.ok) return;
    const draft = state.exitDrafts.get(id);
    if (!draft || draft.retryScheduled) return;
    draft.cleanupPending = true;
    showToast('正文已保存，旧恢复副本清理失败，将重试');
    draft.retryScheduled = true;
    let attempts = 0;
    function retry() {
      if (state.exitDrafts.get(id) !== draft) return;
      if (cleanupExitDraft(id, seq).ok) {
        refreshActiveSaveStatus();
      } else if (++attempts < 4) {
        setTimeout(retry, 2000 * 2 ** attempts);
      } else {
        draft.retryScheduled = false;
        showToast('旧恢复副本仍待清理，下次保存时将重试');
      }
    }
    setTimeout(retry, 2000);
  }

  function removeDraftCopies(id, savedSeq = Infinity) {
    const checkpoint = cleanupExitDraft(id, savedSeq);
    if (!checkpoint.ok) return checkpoint;
    const draft = state.scripts.find(sc => sc.id === id);
    if (!draft || !state.detachedDraftIds.has(id)) return { ok: true };
    const result = NS.Storage.removeDetachedDraft(id, draft.writeToken);
    if (result.ok) {
      recordCheckpointResult(id, result);
      return result;
    }
    if (result.conflict) {
      // 另一标签页已接管更新磁盘上的独立草稿：保留对方新版，同时允许本页安全移除过期视图
      state.recoveryFailures.delete(id);
      if (id === state.activeId) syncRecoveryStatus();
      return { ok: true, remoteModified: true };
    }
    return result;
  }

  function checkpointScript(script) {
    const id = script.id;
    if (state.detachedDraftIds.has(id)) return persistDetachedDraftNow(script);
    const previous = state.exitDrafts.get(id);
    const draftId = previous ? previous.draftId : NS.Storage.createScript().id;
    const seq = getEditSeq(id);
    const copy = { ...script, id: draftId, writeToken: previous ? previous.token : '', draftPersisted: !!previous };
    let result = NS.Storage.saveDetachedDraft(copy);
    if (result.conflict) {
      // 原检查点被其他页面修改或清理：解除旧关联并用新恢复键保存当前输入
      state.exitDrafts.delete(id);
      const freshId = NS.Storage.createScript().id;
      const freshCopy = { ...script, id: freshId, writeToken: '', draftPersisted: false };
      result = NS.Storage.saveDetachedDraft(freshCopy);
      if (result.ok) {
        state.exitDrafts.set(id, { draftId: freshId, seq, token: freshCopy.writeToken });
      }
      recordCheckpointResult(id, result);
      return result;
    }
    if (result.ok) state.exitDrafts.set(id, { draftId, seq, token: copy.writeToken });
    recordCheckpointResult(id, result);
    return result;
  }

  function checkpointDirtyScripts() {
    for (const script of state.scripts) {
      if (state.dirtyIds.has(script.id) && (!state.detachedDraftIds.has(script.id) || state.unsavedDraftIds.has(script.id))) {
        checkpointScript(script);
      }
    }
  }

  // 原生单窗口生命周期同步刷盘：跟踪稿件对象引用并在重映射后追踪新 ID，确保全部待保存稿落盘才报告成功。
  function flushAllDirtyScriptsSync() {
    const failures = [];
    for (const [id, draft] of state.exitDrafts) {
      if (draft.cleanupPending) cleanupExitDraft(id, draft.seq);
    }
    const targets = state.scripts.filter((sc) => state.dirtyIds.has(sc.id));
    for (let i = 0; i < targets.length; i++) {
      const sc = targets[i];
      const curId = sc.id;
      cancelScriptSaveTimer(curId);
      if (!state.dirtyIds.has(curId)) continue;
      if (state.detachedDraftIds.has(curId)) {
        const result = persistDetachedDraftNow(sc);
        if (!result.ok) failures.push({ id: sc.id, error: result.error });
        continue;
      }
      const snapSeq = getEditSeq(curId);
      const isUnpersisted = state.unpersistedIds.has(curId);
      const res = state.indexLocked ? { ok: false, error: 'corrupted_index_locked' } : NS.Storage.saveScriptItem(sc, {
        expectedRev: curId === state.editorScriptId ? state.editorBaseRev : sc.rev,
        expectedWriteToken: curId === state.editorScriptId ? state.editorWriteToken : sc.writeToken,
        requireExistsInIndex: !isUnpersisted
      });
      if (res.migratedFromId || res.idRemap || (res.newlyMigratedScripts && res.newlyMigratedScripts.length)) {
        applyDeferredMigrationResult(res);
      }
      const finalId = sc.id;
      if (res.ok) {
        sc.rev = res.script.rev;
        sc.writeToken = res.script.writeToken;
        if (finalId === state.editorScriptId) {
          state.editorBaseRev = res.script.rev;
          state.editorWriteToken = res.script.writeToken;
        }
        state.lastPersistedSeqs.set(finalId, snapSeq);
        if (getEditSeq(finalId) === snapSeq) {
          state.dirtyIds.delete(finalId);
        }
        state.unpersistedIds.delete(finalId);
        recordCheckpointResult(finalId, res);
        cleanupSavedCheckpoint(finalId, snapSeq);
      } else {
        checkpointScript(sc);
        const error = res.error || (res.conflict ? 'conflict' : 'storage_disabled');
        recordCheckpointResult(finalId, { ok: false, error });
        failures.push({ id: finalId, error });
      }
    }
    for (const id of state.dirtyIds) {
      if ((!state.detachedDraftIds.has(id) || state.unsavedDraftIds.has(id)) && !failures.some((f) => f.id === id)) {
        failures.push({ id, error: 'unflushed_dirty' });
      }
    }
    if (failures.length) setSaveStatus('error', '未保存，请重试或导出正文');
    else if (targets.length && !state.dirtyIds.size) setSaveStatus('saved', '已本地保存');
    return failures;
  }

  async function persistScript(script, opts) {
    const options = opts || {};
    const targetId = script.id;
    if (state.indexLocked && !options.allowOverwriteCorruptIndex) {
      if (state.dirtyIds.has(targetId)) checkpointScript(script);
      setSaveStatus('error', '索引已锁定');
      showToast(formatWriteError('corrupted_index_locked'));
      return { ok: false, error: 'corrupted_index_locked' };
    }

    // 若为远端已删除后暂存的分离草稿，转入独立草稿区保存并提示另存，绝不按原 ID 写回
    if (state.detachedDraftIds.has(targetId) && !options.saveAsNewCopy) {
      persistDetachedDraftNow(script);
      syncDetachedDraftBanner();
      promptRemoteDeletionRecovery(script);
      return { ok: false, deletedRemotely: true };
    }

    // 按稿件 ID 串行排队；进入互斥锁后原子捕获当前最新正文快照、editSeq 与版本号，
    // 既杜绝同页排队假冲突，也彻底根治 Android 切后台同步刷盘后被滞后旧快照覆写！
    const prevFlight = state.inFlightSaves.get(targetId) || Promise.resolve();
    const runTask = async () => {
      if (state.detachedDraftIds.has(targetId) && !options.saveAsNewCopy) {
        persistDetachedDraftNow(script);
        syncDetachedDraftBanner();
        return { ok: false, deletedRemotely: true };
      }

      let snapSeq = 0;
      const res = await NS.Storage.withStoreLock(() => {
        if (!state.scripts.includes(script)) {
          return { ok: true, skippedRemoved: true };
        }
        snapSeq = getEditSeq(targetId);
        const alreadyPersisted =
          !options.force &&
          typeof options.expectedRev !== 'number' &&
          !state.dirtyIds.has(targetId) &&
          (state.lastPersistedSeqs.get(targetId) || 0) >= snapSeq;
        if (alreadyPersisted) {
          return { ok: true, alreadyPersisted: true };
        }

        const snapPayload = {
          id: script.id,
          title: script.title,
          content: script.content,
          pinned: script.pinned,
          createdAt: script.createdAt,
          updatedAt: script.updatedAt,
          rev: script.rev,
          writeToken: script.writeToken
        };

        const isUnpersisted = state.unpersistedIds.has(targetId);
        const expectedRev =
          typeof options.expectedRev === 'number'
            ? options.expectedRev
            : targetId === state.editorScriptId
              ? state.editorBaseRev
              : script.rev;

        const expectedWriteToken =
          typeof options.expectedWriteToken === 'string'
            ? options.expectedWriteToken
            : targetId === state.editorScriptId
              ? state.editorWriteToken
              : script.writeToken;

        const requireExists =
          typeof options.requireExistsInIndex === 'boolean'
            ? options.requireExistsInIndex
            : !isUnpersisted;

        return NS.Storage.saveScriptItem(snapPayload, {
          expectedRev: expectedRev,
          expectedWriteToken: expectedWriteToken,
          force: Boolean(options.force),
          requireExistsInIndex: requireExists,
          allowOverwriteCorruptIndex: Boolean(options.allowOverwriteCorruptIndex)
        });
      });

      if (res.skippedRemoved || res.alreadyPersisted) {
        return { ok: true };
      }

      if (res.migratedFromId || res.idRemap || (res.newlyMigratedScripts && res.newlyMigratedScripts.length)) {
        applyDeferredMigrationResult(res);
      }

      if (res.ok) {
        const finalId = script.id;
        script.rev = res.script.rev;
        script.writeToken = res.script.writeToken;
        if (finalId === state.editorScriptId) {
          state.editorBaseRev = res.script.rev;
          state.editorWriteToken = res.script.writeToken;
        }
        state.lastPersistedSeqs.set(finalId, snapSeq);
        cleanupSavedCheckpoint(finalId, snapSeq);
        state.unpersistedIds.delete(finalId);
        state.detachedDraftIds.delete(finalId);
        state.unsavedDraftIds.delete(finalId);

        // 仅当写盘期间没有产生新的本地编辑时才清除 dirtyIds，避免丢失新输入文字
        if (getEditSeq(finalId) === snapSeq) {
          state.recoveryFailures.delete(finalId);
          state.dirtyIds.delete(finalId);
          setSaveStatus(state.dirtyIds.size > 0 ? 'error' : 'saved', state.dirtyIds.size > 0 ? '部分未保存' : '已本地保存');
        } else {
          state.dirtyIds.add(finalId);
          setSaveStatus('saving', '保存中…');
          scheduleScriptSave(script);
        }
        updateActiveCardDom(script, { reorder: true });
        return { ok: true };
      }

      const curId = script.id;
      if (res.deletedRemotely) {
        state.detachedDraftIds.add(curId);
        persistDetachedDraftNow(script);
        syncDetachedDraftBanner();
        setSaveStatus('error', '远端已删除');
        promptRemoteDeletionRecovery(script);
        return { ok: false, deletedRemotely: true };
      }

      if (res.conflict && res.latest) {
        if (!options.skipFailureCheckpoint) checkpointScript(script);
        setSaveStatus('error', '存在版本冲突');
        promptVersionConflict(script, res.latest);
        return { ok: false, conflict: true };
      }

      if (state.dirtyIds.has(curId) && !options.skipFailureCheckpoint) checkpointScript(script);
      setSaveStatus('error', res.error === 'content_too_large' ? '超出 50 万字上限' : '保存失败');
      showToast(formatWriteError(res.error, res));
      return { ok: false, error: res.error };
    };

    const flight = prevFlight.then(runTask, runTask);
    state.inFlightSaves.set(targetId, flight);
    try {
      return await flight;
    } finally {
      if (state.inFlightSaves.get(targetId) === flight) {
        state.inFlightSaves.delete(targetId);
      }
    }
  }

  function promptVersionConflict(localScript, latestScript) {
    if (state.conflictPromptOpen) return;
    state.conflictPromptOpen = true;
    openConfirm(
      '检测到多标签页编辑冲突',
      '稿件「' + (localScript.title || '未命名提词稿') + '」在另一个标签页已被更新。点击「确认」将以当前页面编辑内容覆盖保存；点击「取消」则加载另一标签页的最新版本。',
      () => {
        state.conflictPromptOpen = false;
        persistScript(localScript, { force: true });
      },
      () => {
        state.conflictPromptOpen = false;
        // 先检查磁盘上的正式稿件是否仍然存在；若已在另一页删除，绝不删除本地恢复副本，改走删除恢复流程
        const fresh = NS.Storage.readScriptById(localScript.id);
        if (!fresh) {
          state.dirtyIds.add(localScript.id);
          state.detachedDraftIds.add(localScript.id);
          state.unsavedDraftIds.add(localScript.id);
          persistDetachedDraftNow(localScript);
          syncDetachedDraftBanner();
          setSaveStatus('error', '远端已删除');
          promptRemoteDeletionRecovery(localScript);
          return;
        }
        const cleanup = cleanupExitDraft(localScript.id);
        if (!cleanup.ok) {
          showToast('本地恢复草稿清理失败，编辑内容已保留，请重试');
          return;
        }
        recordCheckpointResult(localScript.id, cleanup);
        Object.assign(localScript, fresh);
        state.dirtyIds.delete(localScript.id);
        state.unpersistedIds.delete(localScript.id);
        cancelScriptSaveTimer(localScript.id);
        if (localScript.id === state.activeId) {
          loadActiveScriptIntoEditor();
        }
        renderScriptList();
        setSaveStatus('saved', '已同步最新版本');
        showToast('已加载另一标签页的最新内容');
      }
    );
  }

  function promptRemoteDeletionRecovery(localScript) {
    if (state.conflictPromptOpen) return;
    state.conflictPromptOpen = true;
    openConfirm(
      '当前稿件已在另一标签页被删除',
      '您正在编辑的「' + (localScript.title || '未命名提词稿') + '」在另一个标签页已被删除。点击「确认」以新稿件副本另存到本地库（不复活原 ID）；点击「取消」将自动转存到独立本地草稿区，可随时在顶部横幅一键另存。',
      async () => {
        state.conflictPromptOpen = false;
        await saveDetachedDraftAsNewScript(localScript);
      },
      () => {
        // 取消/关闭转入独立本地草稿区持久化保存，不复活原 ID 也不怕关页丢失
        state.conflictPromptOpen = false;
        state.dirtyIds.add(localScript.id);
        state.detachedDraftIds.add(localScript.id);
        const saved = persistDetachedDraftNow(localScript);
        syncDetachedDraftBanner();
        showToast(saved.ok ? '已转存到独立本地草稿区，可随时在顶部点击「另存为新稿件」' : '草稿仅暂存于内存，建议尽快另存或导出');
      }
    );
  }

  function handleCrossTabStorage(e) {
    if (!e) return;

    if (e.key === null || e.key.startsWith('liteprompter.access.')) {
      updateAccessSettings();
      if (e.key !== null) return;
    }
    // 处理另一标签页调用 localStorage.clear()（e.key === null）
    if (e.key === null) {
      const preserved = state.scripts.filter(
        (s) => state.dirtyIds.has(s.id) || state.unpersistedIds.has(s.id) || state.detachedDraftIds.has(s.id)
      );
      preserved.forEach((s) => {
        state.detachedDraftIds.add(s.id);
        // 清空事件后重置落盘标志，确保受保护草稿真实重新写回被清空的存储
        s.draftPersisted = false;
        s.writeToken = '';
        state.unsavedDraftIds.add(s.id);
      });
      const reloaded = NS.Storage.loadAll();
      // loadAll 播种完成后立刻把受保护草稿写入独立草稿区，确保刷新不丢且横幅立即可见
      let allDraftsSaved = true;
      preserved.forEach((s) => {
        const wr = persistDetachedDraftNow(s);
        if (!wr.ok) allDraftsSaved = false;
      });
      const ids = new Set(preserved.map((s) => s.id));
      state.scripts = preserved.concat(reloaded.scripts.filter((s) => !ids.has(s.id)));
      state.indexLocked = Boolean(reloaded.indexLocked);
      refreshHealthFlagsFromDisk();
      syncStorageMaintenanceUi();
      renderScriptList();
      if (!state.scripts.some((s) => s.id === state.activeId)) {
        state.activeId = state.scripts[0].id;
        loadActiveScriptIntoEditor();
      } else {
        syncDetachedDraftBanner();
        refreshActiveSaveStatus();
      }
      showToast(
        allDraftsSaved
          ? '检测到其他标签页清空了本地存储，已刷新列表并保护未保存草稿'
          : '检测到其他标签页清空了本地存储，部分草稿仅保存在内存，请尽快导出'
      );
      return;
    }

    if (e.key === NS.Storage.KEYS.SETTINGS) {
      state.settings = NS.Storage.loadSettings();
      applyUiTheme(state.settings.uiTheme);
      syncQuickBar();
      if (prompter && prompter.isOpen) prompter.applySettings(true);
      return;
    }

    if (e.key === NS.Storage.KEYS.INDEX) {
      const idxRes = NS.Storage.readIndex();
      // 若其他标签页已将索引修复为健康状态，节流复核健康状态避免高频编辑全库重解析掉帧
      if (idxRes.ok && !idxRes.missing) {
        if (state.indexLocked) {
          refreshHealthFlagsFromDisk();
          if (!state.indexLocked) {
            setSaveStatus(state.dirtyIds.size > 0 ? 'error' : 'saved', state.dirtyIds.size > 0 ? '部分未保存' : '已本地保存');
            showToast('另一标签页已修复本地索引，本页已自动解除锁定');
          }
          syncStorageMaintenanceUi();
        } else {
          clearTimeout(state.healthCheckTimer);
          state.healthCheckTimer = setTimeout(() => {
            refreshHealthFlagsFromDisk();
            syncStorageMaintenanceUi();
          }, 800);
        }
      }

      if (!idxRes.ok || !Array.isArray(idxRes.ids)) return;
      const newIds = idxRes.ids;
      const newIdSet = new Set(newIds);
      const map = new Map(state.scripts.map((s) => [s.id, s]));
      const nextScripts = [];
      let activeUpdatedFromDisk = false;

      newIds.forEach((id) => {
        if (state.dirtyIds.has(id) && map.has(id)) {
          nextScripts.push(map.get(id));
        } else {
          const fresh = NS.Storage.readScriptById(id);
          if (fresh) {
            if (
              id === state.activeId &&
              (fresh.rev !== state.editorBaseRev ||
                (fresh.rev === state.editorBaseRev && fresh.writeToken !== state.editorWriteToken))
            ) {
              activeUpdatedFromDisk = true;
            }
            nextScripts.push(fresh);
          } else if (map.has(id)) {
            nextScripts.push(map.get(id));
          }
        }
      });

      let deletedActiveDraft = null;
      const preservedIds = new Set(
        Array.from(state.dirtyIds)
          .concat(Array.from(state.unpersistedIds))
          .concat(Array.from(state.detachedDraftIds))
      );
      preservedIds.forEach((pid) => {
        if (!newIdSet.has(pid) && map.has(pid)) {
          const draft = map.get(pid);
          nextScripts.unshift(draft);
          if (pid === state.activeId && !state.unpersistedIds.has(pid) && !state.detachedDraftIds.has(pid)) {
            deletedActiveDraft = draft;
          }
        }
      });

      if (nextScripts.length > 0) {
        state.scripts = nextScripts;
        if (!state.scripts.some((s) => s.id === state.activeId)) {
          state.activeId = state.scripts[0].id;
          loadActiveScriptIntoEditor();
        } else if (activeUpdatedFromDisk && !state.dirtyIds.has(state.activeId)) {
          loadActiveScriptIntoEditor();
        }
        renderScriptList();
      } else {
        // 索引变空且无本地保留草稿时重刷同步
        const fresh = NS.Storage.createScript({ title: '未命名提词稿', content: '' });
        state.scripts = [fresh];
        state.activeId = fresh.id;
        state.unpersistedIds.add(fresh.id);
        loadActiveScriptIntoEditor();
        renderScriptList();
      }

      if (deletedActiveDraft) {
        promptRemoteDeletionRecovery(deletedActiveDraft);
      }
      return;
    }

    if (e.key.startsWith(NS.Storage.KEYS.ITEM_PREFIX)) {
      const changedId = e.key.slice(NS.Storage.KEYS.ITEM_PREFIX.length);
      const latest = NS.Storage.readScriptById(changedId);
      if (!latest) return;

      const idx = state.scripts.findIndex((s) => s.id === changedId);
      if (changedId === state.activeId) {
        const local = state.scripts[idx];
        if (!local) return;
        const isNewer =
          latest.rev !== state.editorBaseRev ||
          (latest.rev === state.editorBaseRev && latest.writeToken !== state.editorWriteToken);
        if (!isNewer) return;

        if (!state.dirtyIds.has(changedId)) {
          Object.assign(local, latest);
          loadActiveScriptIntoEditor();
          renderScriptList();
          showToast('已自动同步另一标签页的更新');
        } else {
          promptVersionConflict(local, latest);
        }
      } else {
        if (idx >= 0) {
          if (!state.dirtyIds.has(changedId)) state.scripts[idx] = latest;
        } else {
          state.scripts.unshift(latest);
        }
        renderScriptList();
      }
    }
  }

  const cardStats = new WeakMap();
  function statsFor(script) {
    const previous = cardStats.get(script);
    if (previous && previous.content === script.content) return previous.stats;
    const stats = NS.Parser.analyzeScript(script.content);
    cardStats.set(script, { content: script.content, stats });
    return stats;
  }

  function updateEditorStats(content) {
    const active = getActiveScript();
    const stats = active && active.content === content ? statsFor(active) : NS.Parser.analyzeScript(content);
    dom.statChars.textContent = stats.totalChars + ' 字';
    dom.statDuration.textContent = '预计 ' + NS.Parser.formatDurationShort(stats.estimatedSeconds);
    dom.statChapters.textContent = stats.chapterCount + ' 章节';
  }

  function buildCardExcerpt(content) {
    return (content || '')
      .replace(/^\s*#{1,3}\s+/gm, '')
      .replace(/==/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getSortedFilteredScripts() {
    const q = state.searchQuery;
    return state.scripts
      .slice()
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })
      .filter((s) => {
        if (!q) return true;
        return (
          (s.title || '').toLowerCase().includes(q) ||
          (s.content || '').toLowerCase().includes(q)
        );
      });
  }

  function updateActiveCardDom(script, opts) {
    const options = opts || {};
    const cards = dom.scriptList.children;
    let targetCard = null;
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].dataset && cards[i].dataset.scriptId === script.id) {
        targetCard = cards[i];
        break;
      }
    }

    if (!targetCard) {
      if (options.reorder && state.searchQuery) renderScriptList();
      return;
    }

    const stats = statsFor(script);
    const titleEl = targetCard.querySelector('.script-card-title');
    const excerptEl = targetCard.querySelector('.script-card-excerpt');
    const metaCountsEl = targetCard.querySelector('.script-meta-counts');
    const metaTimeEl = targetCard.querySelector('.script-meta-time');

    if (titleEl) titleEl.textContent = script.title || '未命名提词稿';
    if (excerptEl) excerptEl.textContent = buildCardExcerpt(script.content) || '暂无正文内容';
    if (metaCountsEl) metaCountsEl.textContent = stats.totalChars + ' 字 · ' + NS.Parser.formatDurationShort(stats.estimatedSeconds);
    if (metaTimeEl) metaTimeEl.textContent = formatRelativeDate(script.updatedAt);

    if (options.reorder) {
      const sorted = getSortedFilteredScripts();
      const targetPos = sorted.findIndex((s) => s.id === script.id);
      if (targetPos === -1) {
        renderScriptList();
        return;
      }
      const currentPos = Array.prototype.indexOf.call(cards, targetCard);
      if (currentPos !== targetPos) {
        const refNode = cards[targetPos + (currentPos < targetPos ? 1 : 0)] || null;
        dom.scriptList.insertBefore(targetCard, refNode);
      }
    }
  }

  function renderScriptList() {
    const sorted = getSortedFilteredScripts();

    dom.librarySummary.textContent = '共 ' + state.scripts.length + ' 篇本地稿件';
    dom.scriptList.innerHTML = '';

    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-list-hint';
      empty.textContent = state.searchQuery ? '未找到匹配的提词稿' : '暂无稿件，点击上方新建';
      dom.scriptList.appendChild(empty);
      return;
    }

    sorted.forEach((item) => {
      const card = document.createElement('div');
      card.className = 'script-card' + (item.id === state.activeId ? ' active' : '');
      card.setAttribute('role', 'listitem');
      card.tabIndex = 0;
      card.setAttribute('aria-current', item.id === state.activeId ? 'true' : 'false');
      card.dataset.scriptId = item.id;

      const stats = statsFor(item);
      const excerpt = buildCardExcerpt(item.content);

      const pinSvg = item.pinned
        ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>'
        : '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
      const dupSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
      const delSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';

      card.innerHTML =
        '<div class="script-card-top">' +
          '<div class="script-card-title">' + NS.Parser.escapeHtml(item.title || '未命名提词稿') + '</div>' +
          '<div class="script-card-actions">' +
            '<button class="card-mini-btn ' + (item.pinned ? 'pinned' : '') + '" data-card-action="pin" title="' + (item.pinned ? '取消置顶' : '置顶稿件') + '" aria-label="' + (item.pinned ? '取消置顶' : '置顶稿件') + '">' + pinSvg + '</button>' +
            '<button class="card-mini-btn" data-card-action="dup" title="复制副本" aria-label="复制副本">' + dupSvg + '</button>' +
            '<button class="card-mini-btn delete" data-card-action="del" title="删除稿件" aria-label="删除稿件">' + delSvg + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="script-card-excerpt">' + NS.Parser.escapeHtml(excerpt || '暂无正文内容') + '</div>' +
        '<div class="script-card-meta">' +
          '<span class="script-meta-counts">' + stats.totalChars + ' 字 · ' + NS.Parser.formatDurationShort(stats.estimatedSeconds) + '</span>' +
          '<span class="script-meta-time">' + formatRelativeDate(item.updatedAt) + '</span>' +
        '</div>';

      card.addEventListener('click', (e) => {
        const actionBtn = e.target.closest('button[data-card-action]');
        if (actionBtn) {
          e.stopPropagation();
          handleCardAction(item.id, actionBtn.dataset.cardAction);
          return;
        }
        selectScript(item.id);
      });

      card.addEventListener('keydown', (e) => {
        if (e.target !== card) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectScript(item.id);
        }
      });

      dom.scriptList.appendChild(card);
    });
  }

  async function selectScript(id) {
    if (id === state.activeId) {
      if (isNarrowScreen()) setSidebarCollapsed(true);
      return;
    }
    if (state.busyAction) {
      showToast('正在保存处理中，请稍候…');
      return;
    }
    state.busyAction = true;
    try {
      const flushRes = await flushPendingSave(state.activeId);
      if (flushRes.conflict || flushRes.deletedRemotely || state.conflictPromptOpen) return;

      state.activeId = id;
      NS.Storage.setActiveId(id);
      renderScriptList();
      loadActiveScriptIntoEditor();
      if (isNarrowScreen()) setSidebarCollapsed(true);
    } finally {
      state.busyAction = false;
    }
  }

  async function ensureNonEmptyLibraryAfterRemoval(removedId) {
    let fallbackSaveOk = true;
    if (state.scripts.length === 0) {
      const fresh = NS.Storage.createScript({ title: '未命名提词稿', content: '' });
      const fs = state.indexLocked
        ? { ok: false }
        : await NS.Storage.saveScriptItemLocked(fresh, { force: true, keepRev: true });
      fallbackSaveOk = fs.ok;
      if (!fs.ok) {
        state.dirtyIds.add(fresh.id);
        state.unpersistedIds.add(fresh.id);
      }
      state.scripts.push(fs.ok ? fs.script : fresh);
    }
    if (state.activeId === removedId) {
      state.activeId = state.scripts[0].id;
      NS.Storage.setActiveId(state.activeId);
      loadActiveScriptIntoEditor();
    }
    renderScriptList();
    return fallbackSaveOk;
  }

  async function handleCardAction(id, action) {
    const idx = state.scripts.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const target = state.scripts[idx];

    if (action === 'pin') {
      if (state.indexLocked) {
        showToast(formatWriteError('corrupted_index_locked'));
        return;
      }
      if (state.detachedDraftIds.has(id)) {
        promptRemoteDeletionRecovery(target);
        return;
      }
      if (state.unpersistedIds.has(id) || state.dirtyIds.has(id)) {
        const f = await flushPendingSave(id);
        if (!f.ok) return;
      }
      const pinSeq = getEditSeq(id);
      const res = await NS.Storage.togglePinByIdLocked(id, { rev: target.rev, writeToken: target.writeToken });
      const current = state.scripts.find(s => s.id === id);
      if (!current || state.detachedDraftIds.has(id)) return;
      if (res.conflict) return showToast('稿件已更新，请同步后重新置顶');
      if (res.ok) {
        if (current.rev > res.script.rev) return;
        current.pinned = res.script.pinned;
        current.rev = res.script.rev;
        current.writeToken = res.script.writeToken;
        if (id === state.editorScriptId) {
          state.editorBaseRev = current.rev;
          state.editorWriteToken = current.writeToken;
        }
        renderScriptList();
        showToast(current.pinned ? '已置顶稿件' : '已取消置顶');
      } else if (res.deletedRemotely) {
        if (getEditSeq(id) !== pinSeq || state.dirtyIds.has(id)) {
          state.detachedDraftIds.add(id);
          state.unsavedDraftIds.add(id);
          persistDetachedDraftNow(current);
          syncDetachedDraftBanner();
          return;
        }
        const curIdx = state.scripts.findIndex((s) => s.id === id);
        if (curIdx >= 0) state.scripts.splice(curIdx, 1);
        state.dirtyIds.delete(id);
        state.unpersistedIds.delete(id);
        state.detachedDraftIds.delete(id);
        const fbOk = await ensureNonEmptyLibraryAfterRemoval(id);
        showToast(fbOk ? '该稿件已在另一标签页被删除，已刷新列表' : '该稿件已删除，但补建空白稿写入失败');
      } else {
        showToast(formatWriteError(res.error));
      }
    } else if (action === 'dup') {
      const created = await createAndSelectScript({
        title: (target.title || '未命名') + '（副本）',
        content: target.content
      });
      if (!created.conflict && created.saved) showToast('已复制稿件副本');
    } else if (action === 'del') {
      const targetId = target.id;
      // 打开确认框前先暂停挂起的防抖保存并等待在途写盘完成，防止单页内触发虚假版本冲突
      cancelScriptSaveTimer(targetId);
      const pendingDelFlight = state.inFlightSaves.get(targetId);
      if (pendingDelFlight) {
        await pendingDelFlight.catch(() => {});
      }
      const liveIdx = state.scripts.findIndex((s) => s.id === targetId);
      if (liveIdx < 0) return;
      const liveTarget = state.scripts[liveIdx];
      const expected = { rev: liveTarget.rev, writeToken: liveTarget.writeToken };
      const deleteSeq = getEditSeq(targetId);
      const targetTitle = liveTarget.title || '未命名提词稿';
      openConfirm(
        '删除提词稿',
        '确定要删除「' + targetTitle + '」吗？此操作无法撤销。',
        async () => {
          const curIdx = state.scripts.findIndex((s) => s.id === targetId);
          if (curIdx < 0) return;

          function restorePendingSaveAfterDeleteAbort() {
            const liveSc = state.scripts.find((s) => s.id === targetId);
            if (liveSc && state.dirtyIds.has(targetId)) {
              checkpointScript(liveSc);
              if (state.detachedDraftIds.has(targetId)) scheduleDetachedDraftSave(liveSc);
              else scheduleScriptSave(liveSc);
            }
            refreshActiveSaveStatus();
          }

          if (getEditSeq(targetId) !== deleteSeq || state.scripts[curIdx].writeToken !== expected.writeToken) {
            restorePendingSaveAfterDeleteAbort();
            return showToast('稿件已更新，请重新确认删除');
          }
          const wasDetached = state.detachedDraftIds.has(targetId);
          const skipDiskDelete = state.unpersistedIds.has(targetId) || wasDetached;
          if (!skipDiskDelete) {
            if (state.indexLocked) {
              restorePendingSaveAfterDeleteAbort();
              showToast(formatWriteError('corrupted_index_locked'));
              return;
            }
            const delRes = await NS.Storage.withStoreLock(() => {
              if (getEditSeq(targetId) !== deleteSeq) return { conflict: true };
              return NS.Storage.deleteScriptById(targetId, expected);
            });
            if (delRes.conflict) {
              restorePendingSaveAfterDeleteAbort();
              return showToast('稿件已更新，请重新确认删除');
            }
            if (!delRes.ok) {
              restorePendingSaveAfterDeleteAbort();
              showToast(formatWriteError(delRes.error));
              return;
            }
          }
          // 无论通过侧边栏「✕」还是顶部横幅删除，都强校验独立草稿区删除结果，失败则保留条目并恢复待保存状态
          const rmDraftRes = removeDraftCopies(targetId);
          if (!rmDraftRes.ok) {
            restorePendingSaveAfterDeleteAbort();
            showToast('删除独立草稿失败，请重试：' + formatWriteError(rmDraftRes.error));
            return;
          }

          state.dirtyIds.delete(targetId);
          state.unpersistedIds.delete(targetId);
          state.detachedDraftIds.delete(targetId);
          state.unsavedDraftIds.delete(targetId);
          state.recoveryFailures.delete(targetId);
          state.editSeqs.delete(targetId);
          state.lastPersistedSeqs.delete(targetId);
          cancelScriptSaveTimer(targetId);
          state.scripts = state.scripts.filter(script => script.id !== targetId);

          const fbOk = await ensureNonEmptyLibraryAfterRemoval(targetId);
          syncDetachedDraftBanner();
          if (fbOk) showToast(wasDetached ? (rmDraftRes.remoteModified ? '另一页面已接管该草稿，已保留对方更新并从当前列表移除' : '已彻底删除该独立草稿') : '已删除稿件');
          else showToast('已删除原稿，但补建空白稿未能持久化到存储');
        },
        () => {
          const sc = state.scripts.find((s) => s.id === targetId);
          if (sc && state.dirtyIds.has(targetId)) {
            if (state.detachedDraftIds.has(targetId)) scheduleDetachedDraftSave(sc);
            else scheduleScriptSave(sc);
          }
        }
      );
    }
  }

  /* ==================== 口播标记与编辑快捷工具 ==================== */
  async function handleToolbarAction(action) {
    const ta = dom.contentInput;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    const val = ta.value;
    const selected = val.slice(start, end);

    if (selected.includes('\n') && (action === 'highlight' || action === 'cue')) {
      const marked = selected.replace(/[^\n]+/g, line => action === 'highlight' ? '==' + line + '==' : '((' + line + '))');
      replaceSelection(ta, marked, start, start + marked.length);
    } else if (action === 'highlight') {
      const inner = selected || '重点词汇';
      replaceSelection(ta, '==' + inner + '==', start + 2, start + 2 + inner.length);
    } else if (action === 'chapter') {
      const prefix = start > 0 && val[start - 1] !== '\n' ? '\n# ' : '# ';
      const inner = selected || '章节标题';
      replaceSelection(ta, prefix + inner + '\n', start + prefix.length, start + prefix.length + inner.length);
    } else if (action === 'pause') {
      replaceSelection(ta, '[停顿]', start + 4, start + 4);
    } else if (action === 'cue') {
      const inner = selected || '微笑，放慢语速';
      replaceSelection(ta, '((' + inner + '))', start + 2, start + 2 + inner.length);
    } else if (action === 'format') {
      const cleaned = NS.Parser.tidyText(ta.value);
      ta.value = cleaned;
      onEditorChanged();
      showToast('已完成排版整理');
    } else if (action === 'copy') {
      copyTextToClipboard(ta.value);
    } else if (action === 'clear') {
      if (!ta.value.trim()) return;
      const targetScript = getActiveScript();
      if (!targetScript) return;
      const capturedId = targetScript.id;

      // 先暂停挂起的 280ms 防抖并等在途写盘结束再快照版本，杜绝单页/APK 确认弹窗期间触发假冲突
      cancelScriptSaveTimer(capturedId);
      const pendingFlight = state.inFlightSaves.get(capturedId);
      if (pendingFlight) {
        await pendingFlight.catch(() => {});
      }
      const liveScript = state.scripts.find((s) => s.id === capturedId);
      if (!liveScript) return;

      const capturedRev = state.editorScriptId === capturedId ? state.editorBaseRev : liveScript.rev;
      const capturedToken = state.editorScriptId === capturedId ? state.editorWriteToken : liveScript.writeToken;

      openConfirm(
        '清空当前正文',
        '确定清空「' + (liveScript.title || '未命名提词稿') + '」的全部正文内容吗？',
        async () => {
          const sc = state.scripts.find((s) => s.id === capturedId);
          if (!sc) return;

          const wasDirty = state.dirtyIds.has(capturedId);
          const prevContent = sc.content;
          const prevUpdatedAt = sc.updatedAt;
          cancelScriptSaveTimer(capturedId);

          sc.content = '';
          sc.updatedAt = Date.now();
          const clearSeq = bumpEditSeq(capturedId);
          state.dirtyIds.add(capturedId);

          if (state.detachedDraftIds.has(capturedId)) {
            state.unsavedDraftIds.add(capturedId);
            const draftRes = persistDetachedDraftNow(sc);
            const finalId = sc.id;
            if (!draftRes.ok) {
              if (getEditSeq(finalId) !== clearSeq) {
                if (state.detachedDraftIds.has(finalId)) scheduleDetachedDraftSave(sc);
                return;
              }
              sc.content = prevContent;
              sc.updatedAt = prevUpdatedAt;
              if (wasDirty) state.dirtyIds.add(finalId);
              else state.dirtyIds.delete(finalId);
              if (state.activeId === finalId) {
                if (dom.titleInput) dom.titleInput.value = sc.title || '';
                dom.contentInput.value = prevContent;
                updateEditorStats(prevContent);
              }
              updateActiveCardDom(sc, { reorder: false });
              refreshActiveSaveStatus();
              showToast(formatWriteError(draftRes.error, draftRes));
              return;
            }
            if (getEditSeq(finalId) === clearSeq) {
              state.unsavedDraftIds.delete(finalId);
              cleanupSavedCheckpoint(finalId, clearSeq);
            }
            if (state.activeId === finalId && getEditSeq(finalId) === clearSeq) {
              if (dom.titleInput) dom.titleInput.value = sc.title || '';
              dom.contentInput.value = '';
              updateEditorStats('');
              syncDetachedDraftBanner();
              dom.contentInput.focus();
            }
            updateActiveCardDom(sc, { reorder: false });
            if (draftRes.conflictMigrated) {
              setSaveStatus('error', '已转存为空白冲突副本');
              showToast('独立草稿已在另一页面更新，已将清空结果保存为冲突副本');
            } else {
              refreshActiveSaveStatus();
              showToast('已清空草稿正文');
            }
            return;
          }

          const res = await persistScript(sc, {
            expectedRev: capturedRev,
            expectedWriteToken: capturedToken,
            force: false,
            skipFailureCheckpoint: true
          });

          if (res.ok) {
            if (state.activeId === capturedId && getEditSeq(capturedId) === clearSeq) {
              dom.contentInput.value = '';
              updateEditorStats('');
              dom.contentInput.focus();
            }
            showToast('已清空正文');
          } else if (res.conflict || res.deletedRemotely) {
            if (state.activeId === capturedId && getEditSeq(capturedId) === clearSeq) {
              dom.contentInput.value = '';
              updateEditorStats('');
            }
          } else {
            if (getEditSeq(capturedId) !== clearSeq) {
              if (state.dirtyIds.has(capturedId)) {
                checkpointScript(sc);
                scheduleScriptSave(sc);
              }
              return;
            }
            // 先完整回滚原正文、原时间戳及原有待保存标记，绝不把空白写入既有非空恢复副本或为干净稿件生成空副本
            sc.content = prevContent;
            sc.updatedAt = prevUpdatedAt;
            if (wasDirty) {
              state.dirtyIds.add(capturedId);
              if (!state.detachedDraftIds.has(capturedId)) {
                checkpointScript(sc);
                scheduleScriptSave(sc);
              }
            } else {
              state.dirtyIds.delete(capturedId);
              state.recoveryFailures.delete(capturedId);
            }
            if (state.activeId === capturedId && getEditSeq(capturedId) === clearSeq) {
              dom.contentInput.value = prevContent;
              updateEditorStats(prevContent);
            }
            updateActiveCardDom(sc, { reorder: false });
            refreshActiveSaveStatus();
          }
        },
        () => {
          // 用户取消清空时，若仍有未保存修改则恢复防抖落盘
          const sc = state.scripts.find((s) => s.id === capturedId);
          if (sc && state.dirtyIds.has(capturedId)) {
            if (state.detachedDraftIds.has(capturedId)) scheduleDetachedDraftSave(sc);
            else scheduleScriptSave(sc);
          }
        }
      );
    }
  }

  function replaceSelection(ta, replacement, selectStart, selectEnd) {
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    ta.value = ta.value.slice(0, start) + replacement + ta.value.slice(end);
    ta.focus();
    ta.setSelectionRange(selectStart, selectEnd);
    onEditorChanged();
  }

  /* ==================== 剪贴板粘贴与复制 ==================== */
  let nextPaste = null;
  let pasteRevision = 0;

  function cancelPendingPaste() {
    pasteRevision++;
  }

  // 系统剪贴板请求可能在用户切换稿件、编辑或打开其他弹窗后才返回。
  async function readForPaste() {
    const revision = ++pasteRevision;
    const scriptId = state.activeId;
    const result = await readClipboardTextSafe();
    if (revision !== pasteRevision || scriptId !== state.activeId || prompter.isOpen) return null;
    return result;
  }

  function allowNextPaste(field) {
    nextPaste = { field, expires: performance.now() + 30000 };
    field.addEventListener('blur', () => {
      if (nextPaste && nextPaste.field === field) nextPaste = null;
    }, { once: true });
  }

  function handleManualPaste(event) {
    const field = event.target;
    if (!(field instanceof Element) || !field.matches('textarea, input[type="text"], input[type="search"]') || field.readOnly || field.disabled) return;
    const grant = nextPaste;
    nextPaste = null;
    if (event.isTrusted && grant && grant.field === field && performance.now() < grant.expires) return;
    if (hasAccess('clipboard')) return;
    event.preventDefault();
    const scriptId = state.activeId;
    const value = field.value;
    const start = field.selectionStart;
    const end = field.selectionEnd;
    requestAccess('clipboard', async () => {
      field.focus();
      field.setSelectionRange(start, end);
      const result = await readForPaste();
      if (!result) return;
      const active = document.activeElement;
      if (!field.isConnected || field.closest('[hidden], [inert]') ||
          (active !== field && active !== document.body) || scriptId !== state.activeId ||
          field.value !== value || field.selectionStart !== start || field.selectionEnd !== end) {
        showToast('编辑位置已变化，已取消本次粘贴');
        return;
      }
      field.focus();
      if (!result.ok) {
        allowNextPaste(field);
        showToast('请在 30 秒内再次按 Ctrl+V 或长按粘贴');
        return;
      }
      if (!result.text) {
        showToast('剪贴板当前为空');
        return;
      }
      field.setSelectionRange(start, end);
      if (!document.execCommand('insertText', false, result.text)) {
        const limit = field.maxLength < 0 ? result.text.length : Math.max(0, field.maxLength - value.length + end - start);
        field.setRangeText(result.text.slice(0, limit), start, end, 'end');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
  }

  async function readClipboardTextSafe() {
    const nb = getNativeBridge();
    if (nb && typeof nb.readClipboard === 'function') {
      try {
        const text = nb.readClipboard();
        return { ok: true, text: typeof text === 'string' ? text : '' };
      } catch (_) {
        return { ok: false, reason: '读取系统剪贴板失败，请在下方输入框长按粘贴' };
      }
    }
    if (!window.isSecureContext) {
      return { ok: false, reason: '普通 HTTP 下浏览器禁止一键读取剪贴板，请在下方输入框长按粘贴' };
    }
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      return { ok: false, reason: '当前浏览器不支持一键读取剪贴板，请在输入框内手动粘贴' };
    }
    try {
      const text = await navigator.clipboard.readText();
      return { ok: true, text: text };
    } catch (_) {
      return { ok: false, reason: '未获剪贴板权限，请在下方输入框长按粘贴或按 Ctrl+V' };
    }
  }

  async function copyTextToClipboard(text) {
    if (!text) {
      showToast('当前正文为空');
      return;
    }
    const nb = getNativeBridge();
    if (nb && typeof nb.writeClipboard === 'function') {
      try {
        if (nb.writeClipboard(text)) {
          showToast('已复制全文到剪贴板');
          return;
        }
      } catch (_) {}
    }
    try {
      if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showToast('已复制全文到剪贴板');
        return;
      }
    } catch (_) {}

    const tmp = document.createElement('textarea');
    tmp.value = text;
    tmp.style.position = 'fixed';
    tmp.style.opacity = '0';
    document.body.appendChild(tmp);
    tmp.select();
    let copied = false;
    try {
      copied = Boolean(document.execCommand('copy'));
    } catch (_) {
      copied = false;
    }
    document.body.removeChild(tmp);

    if (copied) showToast('已复制全文到剪贴板');
    else showToast('自动复制受限，请在编辑框内全选手动复制');
  }

  function pasteTarget() {
    const current = getActiveScript();
    return current && JSON.stringify([current.id, current.rev, current.writeToken, getEditSeq(current.id),
      state.detachedDraftIds.has(current.id)]);
  }

  async function openPasteModal(res) {
    const activeBeforeModal = getActiveScript();
    if (activeBeforeModal) {
      cancelScriptSaveTimer(activeBeforeModal.id);
      const inflight = state.inFlightSaves.get(activeBeforeModal.id);
      if (inflight) {
        await inflight.catch(() => {});
      }
    }
    state.pasteTarget = pasteTarget();
    dom.pasteTextarea.value = '';
    if (res.ok && res.text && res.text.trim()) {
      dom.pasteTextarea.value = res.text;
      dom.pasteModalHint.textContent = '已自动读取系统剪贴板内容，请选择导入方式（也可在此微调后再应用）：';
    } else if (!res.ok) {
      dom.pasteModalHint.textContent = res.reason;
    } else {
      dom.pasteModalHint.textContent = '请点击「读取剪贴板」，或直接在下方输入框内长按粘贴 / Ctrl+V：';
    }
    openModal(dom.pasteModal);
    if (!res.ok) allowNextPaste(dom.pasteTextarea);
  }

  async function handleDirectPasteNewScript() {
    const res = await readForPaste();
    if (!res) return;
    if (res.ok && res.text && res.text.trim()) {
      const created = await createAndSelectScript({
        title: NS.Parser.deriveTitleFromText(res.text),
        content: NS.Parser.tidyText(res.text)
      });
      if (created.conflict) return;
      if (isNarrowScreen()) setSidebarCollapsed(true);
      if (created.saved) showToast('已从剪贴板新建提词稿');
    } else {
      await openPasteModal(res);
    }
  }

  async function applyPastedContent(mode) {
    const raw = dom.pasteTextarea.value;
    if (!raw || !raw.trim()) {
      showToast('请先在输入框内粘贴文字内容');
      dom.pasteTextarea.focus();
      return;
    }

    const cleaned = raw.replace(/\r\n?/g, '\n').trim();
    if (cleaned.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN) {
      showToast('粘贴内容超过 50 万字符上限，请拆分为多篇提词稿后再导入');
      return;
    }
    if (mode === 'new') {
      const created = await createAndSelectScript({
        title: NS.Parser.deriveTitleFromText(cleaned),
        content: cleaned
      });
      if (created.conflict) return;
      if (created.saved) showToast('已粘贴为新稿件');
      closeModal(dom.pasteModal, { asCancel: false });
      return;
    }

    const sc = getActiveScript();
    if (!sc) return;

    const latest = NS.Storage.readScriptById(sc.id);
    const persisted = !state.detachedDraftIds.has(sc.id) && !state.unpersistedIds.has(sc.id);
    if (state.pasteTarget !== pasteTarget() ||
        (persisted && (!latest || latest.rev !== sc.rev || latest.writeToken !== sc.writeToken))) {
      dom.pasteModalHint.textContent = '目标稿件已变更，粘贴文字已保留。请另存为新稿或重新选择目标。';
      return;
    }
    if (mode === 'replace') {
      dom.contentInput.value = cleaned;
      if (!dom.titleInput.value.trim() || dom.titleInput.value === '未命名提词稿') {
        dom.titleInput.value = NS.Parser.deriveTitleFromText(cleaned);
      }
      onEditorChanged();
      const flushRes = await flushPendingSave(sc.id);
      if (flushRes.conflict || flushRes.deletedRemotely || state.conflictPromptOpen) return;
      if (flushRes.detached && !flushRes.ok) {
        const errText = formatWriteError(flushRes.error, flushRes);
        dom.pasteModalHint.textContent = '正文已更新但草稿仅存在内存（' + errText + '），请清理空间后重试或先导出保存。';
        showToast('暂存草稿失败，内容仅保存在内存：' + errText);
        return;
      }
      if (flushRes.detached) showToast('已更新当前独立草稿，请点击顶部「另存为新稿件」保存至正式列表');
      else if (flushRes.ok) showToast('已替换当前稿件正文');
    } else if (mode === 'append') {
      const prev = dom.contentInput.value.trim();
      const merged = prev ? prev + '\n\n' + cleaned : cleaned;
      if (merged.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN) {
        showToast('追加后正文将超过 50 万字符上限，已取消追加，建议粘贴为新稿件');
        return;
      }
      dom.contentInput.value = merged;
      onEditorChanged();
      const flushRes = await flushPendingSave(sc.id);
      if (flushRes.conflict || flushRes.deletedRemotely || state.conflictPromptOpen) return;
      if (flushRes.detached && !flushRes.ok) {
        const errText = formatWriteError(flushRes.error, flushRes);
        dom.pasteModalHint.textContent = '正文已追加但草稿仅存在内存（' + errText + '），请清理空间后重试或先导出保存。';
        showToast('暂存草稿失败，内容仅保存在内存：' + errText);
        return;
      }
      if (flushRes.detached) showToast('已追加至当前独立草稿，请点击顶部「另存为新稿件」保存至正式列表');
      else if (flushRes.ok) showToast('已追加到当前稿件末尾');
    }

    closeModal(dom.pasteModal, { asCancel: false });
  }

  /* ==================== 文件导入（自动识别 UTF-8/UTF-16 BOM）/ 导出 / 备份恢复 ==================== */
  function decodeTextBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    let encoding = 'utf-8';
    let offset = 0;

    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      encoding = 'utf-16le';
      offset = 2;
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      encoding = 'utf-16be';
      offset = 2;
    } else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      encoding = 'utf-8';
      offset = 3;
    }

    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder(encoding).decode(bytes.subarray(offset));
    }
    let fallback = '';
    for (let i = offset; i < bytes.length; i++) fallback += String.fromCharCode(bytes[i]);
    return fallback;
  }

  function importLocalTextFile(file) {
    const name = String(file.name || '');
    const isDocx = /\.docx$/i.test(name);
    const isLegacyDoc = /\.doc$/i.test(name);
    const isPlainText = /\.(txt|md|markdown)$/i.test(name);

    if (isLegacyDoc) {
      showToast('暂不支持旧版 .doc（Word 97-2003）格式，请在 Word 或 WPS 中另存为 .docx 后再导入');
      return;
    }
    if (!isDocx && !isPlainText) {
      showToast('仅支持导入 Word (.docx)、.txt 或 .md 文件');
      return;
    }

    const sizeLimit = isDocx ? MAX_DOCX_IMPORT_BYTES : MAX_IMPORT_BYTES;
    if (file.size > sizeLimit) {
      showToast(
        isDocx
          ? 'Word 文件超过 10 MB 上限，请删去大体积图片后再导入'
          : '文本文件超过 2 MB 上限，无法作为单篇提词稿导入'
      );
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      let text = '';
      try {
        if (isDocx) {
          if (!NS.Docx || typeof NS.Docx.extractTextFromArrayBuffer !== 'function') {
            showToast('Word 解析模块未加载，请刷新页面后重试');
            return;
          }
          text = await NS.Docx.extractTextFromArrayBuffer(reader.result);
        } else {
          text = decodeTextBuffer(reader.result).replace(/\r\n?/g, '\n').trim();
        }
      } catch (err) {
        showToast('Word 导入失败：' + ((err && err.message) || '文件损坏或格式不兼容'));
        return;
      }

      if (isDocx && !text) {
        showToast('该 Word 文档未提取到可朗读的文字内容（若为纯图片文档请先转为文字）');
        return;
      }
      if (text.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN) {
        showToast('文稿超过 50 万字符上限，请拆分后再导入以免内容被截断');
        return;
      }

      const baseName = name.replace(/\.(docx|txt|md|markdown)$/i, '') || NS.Parser.deriveTitleFromText(text);
      const created = await createAndSelectScript({ title: baseName, content: text });
      if (created.conflict) return;
      if (state.activeModal === dom.ioModal) closeModal(dom.ioModal, { asCancel: false });
      if (isNarrowScreen()) setSidebarCollapsed(true);
      if (created.saved) showToast((isDocx ? '已导入 Word 文稿：' : '已导入文稿：') + baseName);
    };
    reader.onerror = () => showToast('文件读取失败，请检查文件权限或编码');
    reader.readAsArrayBuffer(file);
  }

  function buildSafeExportFilename(rawTitle, ext) {
    const cleaned = String(rawTitle || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    return (cleaned || '未命名提词稿') + '.' + ext;
  }

  async function exportCurrentScript(ext, options) {
    const script = getActiveScript();
    if (!script) return;
    if (!options || !options.skipSave) await flushPendingSave(script.id);
    const filename = buildSafeExportFilename(script.title, ext);
    const body = ext === 'md' ? '# ' + (script.title || '提词稿') + '\n\n' + script.content : script.content;
    const dl = triggerDownload(body, filename, 'text/plain;charset=utf-8');
    if (!dl.ok) {
      showToast('导出失败，请检查' + getNativeDeviceLabel() + '存储空间或权限');
    } else if (dl.savedPath) {
      showToast('已保存至' + getNativeDeviceLabel() + '：' + dl.savedPath);
    } else {
      showToast('已导出 ' + filename);
    }
  }

  async function exportFullBackup() {
    await flushAllDirtyScriptsLocked();
    const payload = NS.Storage.buildBackupPayload(state.scripts, state.settings);
    const payloadBytes = new Blob([payload]).size;
    const oversizeScripts = state.scripts.filter(
      (s) => typeof s.content === 'string' && s.content.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN
    );
    const exceedsLimits =
      state.scripts.length > NS.Storage.MAX_BACKUP_SCRIPTS ||
      payloadBytes > NS.Storage.MAX_BACKUP_BYTES ||
      oversizeScripts.length > 0;
    const stamp = new Date().toISOString().slice(0, 10);
    const dl = triggerDownload(payload, '轻词提词器备份_' + stamp + '.json', 'application/json;charset=utf-8');
    if (!dl.ok) {
      showToast('导出备份失败，请检查' + getNativeDeviceLabel() + '存储空间或权限');
    } else if (exceedsLimits) {
      const reasons = [];
      if (oversizeScripts.length > 0) {
        const names = oversizeScripts
          .slice(0, 2)
          .map((s) => '「' + (s.title || '未命名') + '」')
          .join('、');
        reasons.push(oversizeScripts.length + ' 篇超 50 万字符文稿（' + names + '）全文已保底导出但直接恢复会被跳过，建议另行单篇导出 .txt/.md');
      }
      if (state.scripts.length > NS.Storage.MAX_BACKUP_SCRIPTS || payloadBytes > NS.Storage.MAX_BACKUP_BYTES) {
        reasons.push('篇数或总大小超出单文件恢复上限');
      }
      showToast((dl.savedPath ? '备份已保存：' + dl.savedPath : '已导出备份') + '（注意：' + reasons.join('；') + '）');
    } else if (dl.savedPath) {
      showToast('全量备份已保存：' + dl.savedPath);
    } else {
      showToast('已导出全量本地备份');
    }
  }

  function restoreBackupFile(file) {
    if (file.size > 10 * 1024 * 1024) {
      showToast('备份文件过大（超过 10 MB），无法恢复');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = NS.Storage.parseBackupPayload(String(reader.result || ''));
        if (!parsed.scripts.length) {
          if (parsed.oversizeCount > 0) {
            showToast('备份中的 ' + parsed.oversizeCount + ' 篇稿件均超过 50 万字符上限被过滤，请拆分为多篇后再导入');
          } else {
            showToast('备份文件中没有可用的有效稿件');
          }
          return;
        }
        const warnParts = [];
        if (parsed.invalidCount > 0) warnParts.push(parsed.invalidCount + ' 条无效项');
        if (parsed.duplicateInFile > 0) warnParts.push(parsed.duplicateInFile + ' 条重复 ID');
        if (parsed.oversizeCount > 0) warnParts.push(parsed.oversizeCount + ' 篇超 50 万字符文稿');
        const warnExtra = warnParts.length ? '（已自动过滤 ' + warnParts.join('、') + '）' : '';
        const unlockNotice = state.indexLocked ? '；同时将先备份原损坏索引并解除锁定' : '';

        if (state.activeModal === dom.ioModal) {
          closeModal(dom.ioModal, { asCancel: false });
        }

        openConfirm(
          '恢复本地备份',
          '即将导入备份中的 ' + parsed.scripts.length + ' 篇有效稿件' + warnExtra + unlockNotice + '（健康同 ID 稿件自动跳过，已损坏的同 ID 条目将自动修复），是否继续？',
          async () => {
            if (state.indexLocked) {
              const repairable = state.scripts.filter((s) => !state.detachedDraftIds.has(s.id));
              const rep = await NS.Storage.repairCorruptedIndexLocked(repairable);
              if (!rep.ok && !rep.alreadyRepaired) {
                showToast(formatWriteError(rep.error, rep));
                return;
              }
              finalizeIndexUnlock(rep.ok ? rep.indexedIds : repairable.map((s) => s.id));
            }

            const bulkRes = await NS.Storage.withStoreLock(() => {
              const protectedIds = new Set(NS.Storage.loadDetachedDrafts().map(d => d.id));
              for (const id of state.dirtyIds) protectedIds.add(id);
              for (const id of state.unpersistedIds) protectedIds.add(id);
              for (const sc of parsed.scripts) {
                if (protectedIds.has(sc.id) && !NS.Storage.readScriptById(sc.id)) {
                  sc.id = NS.Storage.uid();
                  sc.title += '（备份）';
                }
              }
              return NS.Storage.saveScriptsBulk(parsed.scripts, { skipExistingIds: true });
            });
            if (bulkRes && (bulkRes.migratedFromId || bulkRes.idRemap || (bulkRes.newlyMigratedScripts && bulkRes.newlyMigratedScripts.length))) {
              applyDeferredMigrationResult(bulkRes);
            }
            const indexedIds = new Set(bulkRes.indexedIds || []);
            const repairedIds = new Set(bulkRes.repairedIds || []);
            const orphanRecoveredSet = new Set(bulkRes.recoveredOrphanIds || []);
            const preservedRescueScripts = Array.isArray(bulkRes.preservedRescueScripts) ? bulkRes.preservedRescueScripts : [];
            const rollbackFailedItems = Array.isArray(bulkRes.rollbackFailedItems) ? bulkRes.rollbackFailedItems : [];
            const localMap = new Map(state.scripts.map((s) => [s.id, s]));
            let importedCount = 0;
            let repairedCount = 0;
            let orphanRecoveredCount = 0;

            const rescScripts = Array.isArray(bulkRes.rescuedScripts) ? bulkRes.rescuedScripts : [];
            rescScripts.concat(preservedRescueScripts).forEach((resc) => {
              if (!resc || !resc.id) return;
              if (!localMap.has(resc.id)) {
                state.scripts.push(resc);
                localMap.set(resc.id, resc);
              }
            });

            parsed.scripts.forEach((sc) => {
              if (indexedIds.has(sc.id)) {
                const fresh = NS.Storage.readScriptById(sc.id) || sc;
                if (!localMap.has(sc.id)) {
                  state.scripts.push(fresh);
                  localMap.set(sc.id, fresh);
                }
                if (orphanRecoveredSet.has(sc.id)) {
                  orphanRecoveredCount += 1;
                } else {
                  importedCount += 1;
                }
              } else if (repairedIds.has(sc.id)) {
                const fresh = NS.Storage.readScriptById(sc.id) || sc;
                if (!localMap.has(sc.id)) {
                  state.scripts.push(fresh);
                  localMap.set(sc.id, fresh);
                } else {
                  Object.assign(localMap.get(sc.id), fresh);
                }
                repairedCount += 1;
              }
            });

            let settingsOk = true;
            if (parsed.settings && bulkRes.ok) {
              state.settings = parsed.settings;
              const setRes = NS.Storage.saveSettings(state.settings);
              settingsOk = setRes.ok;
              applyUiTheme(state.settings.uiTheme);
              syncQuickBar();
            }

            refreshHealthFlagsFromDisk();
            syncStorageMaintenanceUi();
            renderScriptList();
            refreshActiveSaveStatus();

            const activeAfterRestore = getActiveScript();
            const activeHasPendingOrError = Boolean(
              state.indexLocked ||
              (activeAfterRestore &&
                (activeAfterRestore.content.length > NS.Storage.MAX_SCRIPT_CONTENT_LEN ||
                  state.recoveryFailures.has(activeAfterRestore.id) ||
                  state.dirtyIds.has(activeAfterRestore.id) ||
                  state.unpersistedIds.has(activeAfterRestore.id) ||
                  state.detachedDraftIds.has(activeAfterRestore.id)))
            );

            if (!bulkRes.ok) {
              setSaveStatus('error', '恢复未完全写入');
              if (bulkRes.rollbackIncomplete || preservedRescueScripts.length > 0) {
                const failedLabel = rollbackFailedItems.slice(0, 3).map((it) => '「' + (it.title || it.id) + '」').join('、');
                const rescueHint = preservedRescueScripts.length > 0
                  ? '；已保留 ' + preservedRescueScripts.length + ' 份抢救原稿并加入列表，可在存储恢复后找回或立即导出'
                  : '';
                showToast(
                  '恢复中断且回滚不完整' +
                  (failedLabel ? '（受影响：' + failedLabel + '）' : '') +
                  rescueHint
                );
              } else if (bulkRes.error === 'lock_timeout' || bulkRes.error === 'lock_unavailable') {
                showToast(formatWriteError(bulkRes.error, bulkRes));
              } else {
                showToast('存储受限或已满：实际仅新增 ' + importedCount + ' 篇、修复 ' + repairedCount + ' 篇');
              }
            } else if (!settingsOk) {
              showToast('已新增 ' + importedCount + ' 篇、修复 ' + repairedCount + ' 篇，但偏好设置写入失败');
            } else {
              const parts = ['新增 ' + importedCount + ' 篇'];
              if (repairedCount > 0) parts.push('修复损坏 ' + repairedCount + ' 篇');
              if (orphanRecoveredCount > 0) parts.push('并入本地未索引稿 ' + orphanRecoveredCount + ' 篇');
              if (rescScripts.length > 0) parts.push('抢救原错配稿 ' + rescScripts.length + ' 篇');
              if (bulkRes.skippedCount > 0) parts.push('跳过同 ID ' + bulkRes.skippedCount + ' 篇');
              if (activeHasPendingOrError) parts.push('当前文稿仍有未保存或受限修改');
              showToast('恢复完成：' + parts.join('，'));
            }
          }
        );
      } catch (err) {
        showToast('备份解析失败：' + (err.message || '文件格式错误'));
      }
    };
    reader.onerror = () => showToast('备份文件读取失败');
    reader.readAsText(file, 'utf-8');
  }

  function triggerDownload(content, filename, mime) {
    const nb = getNativeBridge();
    if (nb && typeof nb.saveTextFile === 'function') {
      try {
        const savedPath = nb.saveTextFile(filename, content, mime);
        return savedPath ? { ok: true, savedPath: savedPath } : { ok: false, savedPath: '' };
      } catch (_) {
        return { ok: false, savedPath: '' };
      }
    }
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { ok: true, savedPath: '' };
  }

  /* ==================== 启动提词 ==================== */
  async function startPrompter() {
    cancelPendingPaste();
    if (prompter && prompter.isOpen) return;
    if (state.busyAction) {
      showToast('正在保存处理中，请稍候…');
      return;
    }
    const script = getActiveScript();
    if (!script) return;
    state.busyAction = true;
    try {
      script.title = dom.titleInput.value;
      script.content = dom.contentInput.value;
      const flushRes = await flushPendingSave(script.id);
      if (flushRes.conflict || flushRes.deletedRemotely || state.conflictPromptOpen || state.activeModal) return;
      prompter.open(script);
    } finally {
      state.busyAction = false;
    }
  }

  /* ==================== 弹窗焦点隔离与可访问性 ==================== */
  function getFocusableElements(container) {
    const nodes = container.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    return Array.from(nodes).filter((el) => !el.hidden && el.offsetParent !== null);
  }

  function trapModalTab(e, modal) {
    const focusables = getFocusableElements(modal);
    if (!focusables.length) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !modal.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !modal.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  function syncBackgroundInert(modalOpen) {
    document.body.dataset.modalOpen = modalOpen ? 'true' : 'false';
    const prompterIsOpen = Boolean(prompter && prompter.isOpen);
    if (dom.studioView) {
      dom.studioView.inert = modalOpen || prompterIsOpen;
    }
    if (dom.prompterOverlay) {
      const inside = modalOpen && dom.prompterOverlay.contains(state.activeModal);
      dom.prompterOverlay.inert = modalOpen && !inside;
      if (inside) {
        prompter.showHud(false);
        for (const child of dom.prompterOverlay.children) {
          if (child === state.activeModal || child === dom.toastContainer || child.inert) continue;
          child.inert = true;
          child.dataset.accessBlocked = 'true';
        }
      } else {
        dom.prompterOverlay.querySelectorAll('[data-access-blocked]').forEach(child => {
          child.inert = false;
          delete child.dataset.accessBlocked;
        });
      }
    }
  }

  function openModal(el) {
    cancelPendingPaste();
    if (state.activeModal === dom.accessModal && el !== dom.accessModal) pendingAccess = null;
    if (state.activeModal && state.activeModal !== el) {
      const prevModal = state.activeModal;
      prevModal.hidden = true;
      if (prevModal === dom.confirmModal) {
        state.confirmCallback = null;
        state.confirmCancelCallback = null;
        state.conflictPromptOpen = false;
      }
    } else if (!state.activeModal) {
      state.lastFocusedEl = document.activeElement;
    }

    state.activeModal = el;
    el.hidden = false;
    syncBackgroundInert(true);

    setTimeout(() => {
      if (state.activeModal !== el) return;
      const preferred =
        el.querySelector('#accessDeny') ||
        el.querySelector('textarea:not([disabled])') ||
        el.querySelector('.btn-primary:not([disabled])') ||
        getFocusableElements(el)[0];
      if (preferred && typeof preferred.focus === 'function') {
        preferred.focus();
      }
    }, 30);
  }

  function closeModal(el, opts) {
    cancelPendingPaste();
    if (!el) return;
    if (el === dom.accessModal && pendingAccess) {
      pendingAccess.denied = null;
      finishAccess('deny');
      return;
    }
    const asCancel = Boolean(opts && opts.asCancel);
    el.hidden = true;

    let cancelCb = null;
    if (el === dom.pasteModal) {
      nextPaste = null;
      if (asCancel) {
        const activePasteSc = getActiveScript();
        if (activePasteSc && state.dirtyIds.has(activePasteSc.id) && !state.saveTimers.has(activePasteSc.id)) {
          if (state.detachedDraftIds.has(activePasteSc.id)) scheduleDetachedDraftSave(activePasteSc);
          else scheduleScriptSave(activePasteSc);
        }
      }
    }
    if (el === dom.confirmModal) {
      cancelCb = asCancel ? state.confirmCancelCallback : null;
      state.confirmCallback = null;
      state.confirmCancelCallback = null;
      state.conflictPromptOpen = false;
    }

    if (state.activeModal === el) {
      state.activeModal = null;
      syncBackgroundInert(false);
      const prev = state.lastFocusedEl;
      state.lastFocusedEl = null;
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
        try {
          prev.focus({ preventScroll: true });
        } catch (_) {}
      }
    }

    if (typeof cancelCb === 'function') {
      cancelCb();
    }
  }

  const accessTypes = {
    file: ['文件', '允许读取本地文件吗？', '轻词只读取你选择或拖入的文稿和备份，用于本机导入或恢复。文件不会上传。'],
    clipboard: ['剪贴板', '允许读取剪贴板吗？', '轻词将读取剪贴板中的文字，用于粘贴或新建本地稿件。'],
    microphone: ['麦克风', '允许使用麦克风吗？', '仅在本机检测人声。说话时按设定速度滚动，停顿时停止。音频不会保存或上传。暂停或退出提词即关闭麦克风。']
  };
  let pendingAccess = null;

  function hasAccess(kind) {
    try {
      return localStorage.getItem('liteprompter.access.' + kind) === 'always';
    } catch (_) {
      return false;
    }
  }

  function updateAccessSettings() {
    dom.accessSettings.querySelectorAll('[data-access]').forEach(button => {
      const kind = button.dataset.access;
      const allowed = hasAccess(kind);
      button.disabled = !allowed;
      button.textContent = accessTypes[kind][0] + (allowed ? ' · 撤销允许' : ' · 每次询问');
    });
  }

  function requestAccess(kind, action, denied) {
    if (pendingAccess) return;
    if (hasAccess(kind)) {
      action();
      return;
    }
    const [, title, purpose] = accessTypes[kind];
    $('accessTitle').textContent = title;
    $('accessPurpose').textContent = purpose;
    pendingAccess = { kind, action, denied, previous: state.activeModal };
    // 全屏元素外的普通弹窗不会显示。
    const host = kind === 'microphone' ? dom.prompterOverlay : document.body;
    host.appendChild(dom.accessModal);
    openModal(dom.accessModal);
  }

  function finishAccess(choice) {
    if (!pendingAccess) return;
    const { kind, action, denied, previous } = pendingAccess;
    pendingAccess = null;
    closeModal(dom.accessModal);
    if (previous) openModal(previous);
    if (choice === 'deny') {
      if (denied) denied();
      if (kind === 'microphone' && prompter.isPlaying) prompter.scheduleHudHide();
      return;
    }
    if (choice === 'always') {
      try {
        localStorage.setItem('liteprompter.access.' + kind, 'always');
      } catch (_) {
        showToast('无法保存权限，仅允许本次使用');
      }
      updateAccessSettings();
    }
    // 保持在授权按钮的用户手势内，供文件选择器、剪贴板和 Web Audio 使用。
    action();
  }

  function bindFilePicker(button, input, read) {
    button.addEventListener('click', () => requestAccess('file', () => {
      input.value = '';
      input.oncancel = () => { input.onchange = null; };
      input.onchange = () => {
        input.onchange = null;
        const file = input.files[0];
        input.value = '';
        if (file) read(file);
      };
      input.click();
    }));
  }

  function openConfirm(title, message, onOk, onCancel) {
    dom.confirmTitle.textContent = title;
    dom.confirmMessage.textContent = message;
    state.confirmCallback = typeof onOk === 'function' ? onOk : null;
    state.confirmCancelCallback = typeof onCancel === 'function' ? onCancel : null;
    openModal(dom.confirmModal);
  }

  function showToast(message) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
    (fullscreen === dom.prompterOverlay ? fullscreen : document.body).appendChild(dom.toastContainer);
    dom.toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 2400);
  }

  function formatRelativeDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    return d.getMonth() + 1 + '/' + d.getDate();
  }

  /* ==================== 环境安全上下文与控制器变更复验 ==================== */
  function setEnvBadge(text, isWarn, title) {
    if (!dom.envStatusBadge) return;
    dom.envStatusBadge.textContent = text;
    dom.envStatusBadge.classList.toggle('is-warn', Boolean(isWarn));
    if (title) dom.envStatusBadge.title = title;
  }

  function updateEnvironmentBadge() {
    if (getNativeBridge()) {
      setEnvBadge('离线应用', false, '独立本地安装包，零联网权限，完全离线运行');
      return;
    }
    const noLocksHint = !NS.Storage.hasWebLocks()
      ? '（当前浏览器不支持 Web Locks，已自动启用本地租约锁兜底跨标签页写入）'
      : '';
    if (location.protocol === 'file:') {
      setEnvBadge('纯本地文件', false, '以本地文件直接打开运行；部分浏览器下 file:// 同源隔离较弱且无法离线缓存' + noLocksHint);
      return;
    }
    if (!window.isSecureContext) {
      setEnvBadge(
        'HTTP 安全受限',
        true,
        '当前为普通局域网 HTTP，浏览器禁用了离线缓存（PWA）、屏幕常亮与自动读取剪贴板。请改用 HTTPS 或 localhost。' + noLocksHint
      );
      return;
    }
    if (!('serviceWorker' in navigator)) {
      setEnvBadge('不支持离线', true, '当前浏览器不支持 Service Worker 离线缓存' + noLocksHint);
      return;
    }
    setEnvBadge('校验缓存中…', false, '正在核实离线资源类型与完整性' + noLocksHint);
  }

  function verifyWorkerCache(worker) {
    return new Promise((resolve) => {
      if (!worker || typeof MessageChannel === 'undefined') {
        resolve({ ready: false });
        return;
      }
      const ch = new MessageChannel();
      const timer = setTimeout(() => resolve({ ready: false }), 3000);
      ch.port1.onmessage = (ev) => {
        clearTimeout(timer);
        resolve(ev.data || { ready: false });
      };
      try {
        worker.postMessage({ type: 'CHECK_OFFLINE_READY' }, [ch.port2]);
      } catch (_) {
        clearTimeout(timer);
        resolve({ ready: false });
      }
    });
  }

  async function reverifyActiveController(reg) {
    const worker = navigator.serviceWorker.controller || (reg && reg.active);
    if (!worker) {
      setEnvBadge('离线未激活', true, '请刷新页面让离线服务接管');
      return;
    }
    const check = await verifyWorkerCache(worker);
    if (check && check.ready) {
      const versionMatch = !check.version || check.version === EXPECTED_SW_VERSION;
      if (versionMatch) {
        setEnvBadge('离线已就绪', false, '当前作用域核心资源与类型已完整校验入库 (' + (check.version || '') + ')');
      } else {
        setEnvBadge('离线待更新', true, '当前由旧版离线缓存控制 (' + check.version + ')，刷新页面即可切换到最新版');
      }
    } else {
      setEnvBadge('离线未完整', true, '部分核心缓存资源缺失或类型异常，建议联网刷新一次页面');
    }
  }

  function registerServiceWorker() {
    if (getNativeBridge()) return;
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    if (!window.isSecureContext) return;

    let currentReg = null;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      reverifyActiveController(currentReg);
    });

    const run = () => {
      let settled = false;
      const timeoutId = setTimeout(() => {
        if (!settled) setEnvBadge('缓存等待超时', true, '离线缓存未及时完成，请刷新页面重试');
      }, 8000);

      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => {
          currentReg = reg;
          const installing = reg.installing || reg.waiting;
          if (installing) {
            installing.addEventListener('statechange', () => {
              if (installing.state === 'redundant' && !navigator.serviceWorker.controller) {
                settled = true;
                clearTimeout(timeoutId);
                setEnvBadge('缓存安装失败', true, '离线资源预缓存未完成，请检查网络或响应内容类型');
              }
            });
          }
          return navigator.serviceWorker.ready;
        })
        .then(async (reg) => {
          currentReg = reg;
          await reverifyActiveController(reg);
          settled = true;
          clearTimeout(timeoutId);
        })
        .catch(() => {
          settled = true;
          clearTimeout(timeoutId);
          setEnvBadge('离线缓存失败', true, 'Service Worker 注册失败，请确认使用有效 HTTPS 证书或 localhost 访问');
        });
    };

    if (document.readyState === 'complete') {
      run();
    } else {
      window.addEventListener('load', run, { once: true });
    }
  }

  NS.flushForNativeLifecycle = function (closing, background) {
    if (prompter && prompter.voice && (closing || background)) prompter.pause();
    const failures = flushAllDirtyScriptsSync();
    if (closing && failures.length) {
      const failed = state.scripts.find(script => script.id === failures[0].id);
      showToast('「' + (failed && failed.title || '未命名提词稿') + '」未保存，已取消退出。请重试或导出正文');
    }
    return failures.length === 0;
  };

  NS.handleNativeBack = function () {
    if (state.activeModal) {
      closeModal(state.activeModal, { asCancel: true });
      return true;
    }
    if (prompter && prompter.isOpen) {
      if (typeof prompter._hasOpenDrawer === 'function' && prompter._hasOpenDrawer()) {
        prompter.closeDrawers();
      } else if (prompter.countdownActive) {
        prompter.pause();
      } else {
        prompter.close();
      }
      return true;
    }
    if (isNarrowScreen() && dom.studioView && !dom.studioView.classList.contains('sidebar-collapsed')) {
      setSidebarCollapsed(true);
      return true;
    }
    // 即将退出原生 App 前立即同步落盘，杜绝最后 280ms 防抖编辑丢失
    return !NS.flushForNativeLifecycle(true);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
