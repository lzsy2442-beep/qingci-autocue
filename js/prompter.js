/* =========================================================
   轻词提词器 - 高精度提词播放引擎
   rAF 亚像素 GPU 滚动、镜像/基准线对称、手势防误触、无障碍焦点与 Wake Lock 竞态保护
   ========================================================= */
(function (global) {
  'use strict';

  const NS = (global.LitePrompter = global.LitePrompter || {});

  // 与 Android VoiceFeatures 共用 32 ms 分析窗和相同的音量、周期性尺度。
  class BrowserVoice {
    constructor(context, stream) {
      this.analyser = context.createAnalyser();
      this.analyser.fftSize = 2 ** Math.ceil(Math.log2(context.sampleRate * 0.032));
      this.source = context.createMediaStreamSource(stream);
      this.source.connect(this.analyser);
      this.samples = new Float32Array(this.analyser.fftSize);
      this.frame = new Float32Array(256);
      this.step = context.sampleRate / 8000;
    }

    measure(gate, now) {
      this.analyser.getFloatTimeDomainData(this.samples);
      let cursor = this.samples.length - Math.floor(this.step * this.frame.length);
      let baseline = this.samples[cursor];
      let energy = 0;
      for (let i = 0; i < this.frame.length; i++) {
        const end = this.samples.length - Math.floor((255 - i) * this.step);
        const length = end - cursor;
        let sum = 0;
        while (cursor < end) sum += this.samples[cursor++];
        const value = sum / length;
        baseline += 0.08 * (value - baseline);
        this.frame[i] = value - baseline;
        energy += this.frame[i] ** 2;
      }
      const clarity = this.clarity(energy);
      gate.observe(now, 10 * Math.log10(energy / this.frame.length + 1e-10), clarity);
    }

    clarity(energy) {
      // 摩擦声常有较强的高频分量，或在短于人声基频周期的延迟处就高度相关。
      let difference = 0;
      for (let i = 1; i < this.frame.length; i++) {
        difference += (this.frame[i] - this.frame[i - 1]) ** 2;
      }
      if (difference > energy * 1.15) return 0;

      let clarity = 0;
      let shortPeak = 0;
      for (let lag = 4; lag <= 105; lag++) {
        let cross = 0;
        let power = 1e-10;
        for (let i = lag; i < this.frame.length; i++) {
          const a = this.frame[i], b = this.frame[i - lag];
          cross += a * b;
          power += a * a + b * b;
        }
        const correlation = 2 * cross / power;
        if (lag < 18) shortPeak = Math.max(shortPeak, correlation);
        if (lag >= 20) clarity = Math.max(clarity, correlation);
      }
      return shortPeak > 0.65 && shortPeak > clarity + 0.05 ? 0 : clarity;
    }
  }

  class VoiceGate {
    constructor(browser) {
      this.browser = browser;
      this.floor = -70;
      this.lastSound = -Infinity;
      this.lastFrame = -Infinity;
      this.lastChange = -Infinity;
      this.anchor = null;
      this.voicedFrames = 0;
    }

    observe(now, level, clarity) {
      if (now - this.lastFrame > 90) this.voicedFrames = 0;
      this.lastFrame = now;
      // 持续风噪或风扇声可能高于固定门限。只有低周期性或平稳弱声参与底噪学习。
      if (this.anchor === null) this.anchor = level;
      if (Math.abs(level - this.anchor) >= 4) {
        this.lastChange = now;
        this.anchor = level;
      }
      const changing = now - this.lastChange < 470;
      const active = now - this.lastSound < 300;
      const pitched = clarity >= (active ? 0.49 : 0.62);
      if ((!pitched || !changing) && level < -36 && now - this.lastSound > 280) {
        const noise = Math.max(-72, Math.min(-42, level));
        this.floor += (noise - this.floor) * (noise < this.floor ? 0.35 : 0.09);
      }
      // 起音需有电平变化。已确认的人声可连续保持，避免轻声长音被当作底噪。
      const sustaining = now - this.lastSound < 100 && clarity >= 0.6;
      const voice = pitched && level > Math.max(-64, this.floor + 5) && (changing || sustaining);
      this.voicedFrames = voice ? this.voicedFrames + 1 : 0;
      // 启动时连续确认，朗读中允许短促的浊音延续当前会话。
      if (this.voicedFrames >= (active ? 2 : 3)) this.lastSound = now;
    }

    isSpeaking(now) {
      if (this.browser && now - this.lastFrame >= 24) this.browser.measure(this, now);
      // 跨过字间短暂的无声段，超过 300 ms 没有新的人声帧即停。
      return now - this.lastSound < 300;
    }
  }

  class PrompterEngine {
    constructor(options) {
      this.getSettings = options.getSettings;
      this.updateSettings = options.updateSettings;
      this.resetSettings = options.resetSettings;
      this.showToast = options.showToast;
      this.requestAccess = options.requestAccess;
      this.onClose = options.onClose || function () {};

      this.isOpen = false;
      this.isPlaying = false;
      this.scrollY = 0;
      this.maxScroll = 0;
      this.rafId = null;
      this.lastFrameTime = 0;
      this.hudTimer = null;
      this.hudPinned = false;
      this.chapters = [];
      this.wakeLock = null;
      this._wakeLockSeq = 0;
      this._warnedInsecureWakeLock = false;
      this.countdownTimer = null;
      this.countdownActive = false;

      // rAF HUD 脏检查缓存
      this._lastSliderVal = '';
      this._lastPctText = '';
      this._lastTimeText = '';

      // 触摸/鼠标拖拽状态
      this.dragState = {
        active: false,
        pointerId: null,
        startY: 0,
        startScrollY: 0,
        moved: false,
      };

      this._cacheDom();
      this._bindEvents();
    }

    _cacheDom() {
      const $ = (id) => document.getElementById(id);
      this.studioView = $('studioView');
      this.overlay = $('prompterOverlay');
      this.stage = $('prompterStage');
      this.voice = null;
      this.voiceSequence = 0;
      this.btnVoice = $('btnVoice');
      this.voiceLabel = this.btnVoice.querySelector('span');
      this.mirrorLayer = $('prompterMirrorLayer');
      this.content = $('prompterContent');
      this.topHud = $('prompterTopHud');
      this.bottomHud = $('prompterBottomHud');
      this.titleEl = $('prompterScriptTitle');
      this.timeInfoEl = $('prompterTimeInfo');
      this.wakeLockBadge = $('wakeLockBadge');

      this.progressSlider = $('prompterProgress');
      this.percentEl = $('prompterPercent');
      this.hudSpeedVal = $('hudSpeedVal');
      this.hudFontVal = $('hudFontVal');

      this.btnExit = $('btnExitPrompter');
      this.btnPlayPause = $('btnPlayPause');
      this.iconPlay = $('iconPlay');
      this.iconPause = $('iconPause');
      this.btnReset = $('btnResetScroll');
      this.btnSpeedDown = $('btnSpeedDown');
      this.btnSpeedUp = $('btnSpeedUp');
      this.btnFontDown = $('btnFontDown');
      this.btnFontUp = $('btnFontUp');
      this.btnKeepHud = $('btnKeepHud');
      this.btnHudMirror = $('btnHudMirror');
      this.btnFullscreen = $('btnFullscreen');
      this.btnSettings = $('btnPrompterSettings');
      this.btnChapters = $('btnChaptersDrawer');

      this.settingsDrawer = $('settingsDrawer');
      this.btnCloseSettings = $('btnCloseSettings');
      this.chaptersDrawer = $('chaptersDrawer');
      this.btnCloseChapters = $('btnCloseChapters');
      this.chaptersList = $('chaptersList');

      this.countdownOverlay = $('countdownOverlay');
      this.countdownNumber = $('countdownNumber');

      // 参数抽屉控件
      this.setSpeed = $('setSpeed');
      this.setSpeedVal = $('setSpeedVal');
      this.setFontSize = $('setFontSize');
      this.setFontSizeVal = $('setFontSizeVal');
      this.setLineHeight = $('setLineHeight');
      this.setLineHeightVal = $('setLineHeightVal');
      this.setMargin = $('setMargin');
      this.setMarginVal = $('setMarginVal');
      this.setGuidePos = $('setGuidePos');
      this.setGuidePosVal = $('setGuidePosVal');
      this.drawerStepButtons = Array.from(this.settingsDrawer.querySelectorAll('button[data-step-key]'));
      this._stepHoldDelayTimer = null;
      this._stepHoldInterval = null;
      this._stepActiveBtn = null;
      this._stepActivePointerId = null;
      this._stepSuppressedBtn = null;
      this._stepSuppressTimer = null;
      this.segMirror = $('segMirror');
      this.segAlign = $('segAlign');
      this.segCountdown = $('segCountdown');
      this.segArrowMode = $('segArrowMode');
      this.swatchGroup = $('swatchGroup');
      this.chkShowGuide = $('chkShowGuide');
      this.chkFocusMask = $('chkFocusMask');
      this.btnResetSettings = $('btnResetSettings');
    }

    _bindEvents() {
      const blurOnPointerClick = (e, btn, fn) => {
        // 指针点击后主动移除焦点，避免后续按空格/回车误重复激活按钮而非控制播放
        if (e && e.detail > 0 && btn && typeof btn.blur === 'function') {
          btn.blur();
          if (this.stage && typeof this.stage.focus === 'function') {
            try {
              this.stage.focus({ preventScroll: true });
            } catch (_) {}
          }
        }
        fn();
      };

      this.btnVoice.addEventListener('click', (e) => blurOnPointerClick(e, this.btnVoice, () => this.toggleVoice()));
      window.addEventListener('pagehide', () => {
        if (this.voice) this.pause();
      });
      this.btnExit.addEventListener('click', (e) => blurOnPointerClick(e, this.btnExit, () => this.close()));
      this.btnPlayPause.addEventListener('click', (e) => blurOnPointerClick(e, this.btnPlayPause, () => this.togglePlay(true)));
      this.btnReset.addEventListener('click', (e) => blurOnPointerClick(e, this.btnReset, () => this.resetScroll()));

      this.btnSpeedDown.addEventListener('click', (e) => blurOnPointerClick(e, this.btnSpeedDown, () => this.adjustSpeed(-0.5)));
      this.btnSpeedUp.addEventListener('click', (e) => blurOnPointerClick(e, this.btnSpeedUp, () => this.adjustSpeed(0.5)));
      this.btnFontDown.addEventListener('click', (e) => blurOnPointerClick(e, this.btnFontDown, () => this.adjustFontSize(-4)));
      this.btnFontUp.addEventListener('click', (e) => blurOnPointerClick(e, this.btnFontUp, () => this.adjustFontSize(4)));

      this.btnKeepHud.addEventListener('click', (e) =>
        blurOnPointerClick(e, this.btnKeepHud, () => {
          this.hudPinned = !this.hudPinned;
          this.btnKeepHud.classList.toggle('active', this.hudPinned);
          this.btnKeepHud.setAttribute('aria-pressed', String(this.hudPinned));
          if (this.hudPinned) {
            this.showHud(false);
            this.showToast('控制栏已锁定常显');
          } else {
            this.scheduleHudHide();
            this.showToast('控制栏播放时自动隐藏');
          }
        })
      );

      this.btnHudMirror.addEventListener('click', (e) => blurOnPointerClick(e, this.btnHudMirror, () => this.toggleHorizontalMirror()));
      this.btnFullscreen.addEventListener('click', (e) => blurOnPointerClick(e, this.btnFullscreen, () => this.toggleFullscreen()));

      this.btnSettings.addEventListener('click', (e) => blurOnPointerClick(e, this.btnSettings, () => this.toggleDrawer('settings')));
      this.btnCloseSettings.addEventListener('click', () => this.closeDrawers());
      this.btnChapters.addEventListener('click', (e) => blurOnPointerClick(e, this.btnChapters, () => this.toggleDrawer('chapters')));
      this.btnCloseChapters.addEventListener('click', () => this.closeDrawers());

      // 进度条拖动定位（释放后 blur，防止阻断蓝牙翻页笔或键盘方向键）
      this.progressSlider.addEventListener('input', () => {
        const ratio = Number(this.progressSlider.value) / 1000;
        this.setScrollY(ratio * this.maxScroll);
        this.showHud(false);
      });
      this.progressSlider.addEventListener('change', () => {
        if (this.isPlaying) this.scheduleHudHide();
      });

      // 倒计时点击立即开播
      this.countdownOverlay.addEventListener('click', () => {
        this.cancelCountdown();
        this.startPlayingImmediately();
      });

      // 舞台触控手势与点击播放/暂停（pointercancel 与 pointerup 严格分离）
      this.stage.addEventListener('pointerdown', (e) => this._onPointerDown(e));
      this.stage.addEventListener('pointermove', (e) => this._onPointerMove(e));
      this.stage.addEventListener('pointerup', (e) => this._onPointerUp(e));
      this.stage.addEventListener('pointercancel', (e) => this._onPointerCancel(e));

      // 鼠标滚轮微调
      this.stage.addEventListener(
        'wheel',
        (e) => {
          if (!this.isOpen) return;
          e.preventDefault();
          const dir = this._isVerticallyFlipped() ? -1 : 1;
          this.setScrollY(this.scrollY + e.deltaY * 0.65 * dir);
          this.showHud(true);
        },
        { passive: false }
      );

      // 抽屉内滑块双向绑定（拖动结束后 blur）
      const bindRange = (inputEl, key, recalc) => {
        inputEl.addEventListener('input', () => {
          const patch = {};
          patch[key] = Number(inputEl.value);
          this.updateSettings(patch);
          this.applySettings(recalc);
        });
      };

      bindRange(this.setSpeed, 'speed', false);
      bindRange(this.setFontSize, 'fontSize', true);
      bindRange(this.setLineHeight, 'lineHeight', true);
      bindRange(this.setMargin, 'marginX', true);
      bindRange(this.setGuidePos, 'guidePos', true);

      // 抽屉内所有参数「− / +」精细步进按钮（按指针与按钮隔离抑制态，触控取消绝不吞掉键盘点击）
      const clearStepSuppress = () => {
        this._stepSuppressedBtn = null;
        if (this._stepSuppressTimer) {
          clearTimeout(this._stepSuppressTimer);
          this._stepSuppressTimer = null;
        }
      };
      const stopStepHold = () => {
        if (this._stepHoldDelayTimer) {
          clearTimeout(this._stepHoldDelayTimer);
          this._stepHoldDelayTimer = null;
        }
        if (this._stepHoldInterval) {
          clearInterval(this._stepHoldInterval);
          this._stepHoldInterval = null;
        }
        this._stepActiveBtn = null;
        this._stepActivePointerId = null;
      };
      this._stopStepHold = () => {
        stopStepHold();
        clearStepSuppress();
      };

      const applyDrawerStep = (btn) => {
        if (!btn || btn.disabled) {
          stopStepHold();
          return;
        }
        const key = btn.dataset.stepKey;
        const delta = Number(btn.dataset.stepDelta);
        const recalc = btn.dataset.stepRecalc === '1';
        if (!key || !Number.isFinite(delta)) return;
        const cur = Number(this.getSettings()[key]);
        if (!Number.isFinite(cur)) return;
        const rawNext = Math.round((cur + delta) * 1000) / 1000;
        const patch = {};
        patch[key] = rawNext;
        this.updateSettings(patch);
        this.applySettings(recalc);
      };

      this.drawerStepButtons.forEach((btn) => {
        btn.addEventListener('pointerdown', (e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          if (btn.disabled) return;
          e.preventDefault();
          stopStepHold();
          clearStepSuppress();
          this._stepActiveBtn = btn;
          this._stepActivePointerId = e.pointerId;
          this._stepSuppressedBtn = btn;
          applyDrawerStep(btn);
          this._stepHoldDelayTimer = setTimeout(() => {
            this._stepHoldInterval = setInterval(() => {
              if (!this.isOpen || this.settingsDrawer.hidden || btn.disabled) {
                stopStepHold();
                return;
              }
              applyDrawerStep(btn);
            }, 75);
          }, 380);
        });
        btn.addEventListener('pointerup', (e) => {
          if (this._stepActiveBtn === btn && (this._stepActivePointerId === null || e.pointerId === this._stepActivePointerId)) {
            stopStepHold();
            if (this._stepSuppressedBtn === btn) {
              if (this._stepSuppressTimer) clearTimeout(this._stepSuppressTimer);
              this._stepSuppressTimer = setTimeout(clearStepSuppress, 350);
            }
            if (typeof btn.blur === 'function') btn.blur();
          }
        });
        const cancelStepPointer = (e) => {
          if (this._stepActiveBtn === btn && (this._stepActivePointerId === null || e.pointerId === this._stepActivePointerId)) {
            stopStepHold();
            clearStepSuppress();
          }
        };
        btn.addEventListener('pointercancel', cancelStepPointer);
        btn.addEventListener('pointerleave', cancelStepPointer);
        btn.addEventListener('click', (e) => {
          if (e.detail > 0 && this._stepSuppressedBtn === btn) {
            clearStepSuppress();
            return;
          }
          this._releasePointerFocus(e, btn);
          applyDrawerStep(btn);
        });
      });

      this._bindSegmented(this.segMirror, (val) => {
        this.updateSettings({ mirror: val });
        this.applySettings(true);
      });
      this._bindSegmented(this.segAlign, (val) => {
        this.updateSettings({ align: val });
        this.applySettings(false);
      });
      this._bindSegmented(this.segCountdown, (val) => {
        this.updateSettings({ countdown: Number(val) });
        this.applySettings(false);
      });
      this._bindSegmented(this.segArrowMode, (val) => {
        this.updateSettings({ arrowMode: val });
        this.applySettings(false);
      });

      this.swatchGroup.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-val]');
        if (!btn) return;
        this._releasePointerFocus(e, btn);
        this.updateSettings({ prompterTheme: btn.dataset.val });
        this.applySettings(false);
      });

      this.chkShowGuide.addEventListener('change', () => {
        this.updateSettings({ showGuide: this.chkShowGuide.checked });
        this.applySettings(false);
      });
      this.chkFocusMask.addEventListener('change', () => {
        this.updateSettings({ focusMask: this.chkFocusMask.checked });
        this.applySettings(false);
      });

      this.btnResetSettings.addEventListener('click', (e) => {
        this._releasePointerFocus(e, this.btnResetSettings);
        this.resetSettings();
        this.applySettings(true);
        this.showToast('已恢复默认提词参数');
      });

      // 键盘与蓝牙翻页笔快捷键
      document.addEventListener('keydown', (e) => this._onKeyDown(e));

      // 平板横竖屏旋转及进出全屏时保持阅读进度百分比并重算上下留白
      const handleViewportChange = () => {
        if (!this.isOpen) return;
        const ratio = this.maxScroll > 0 ? this.scrollY / this.maxScroll : 0;
        this._recalcBounds();
        this.setScrollY(ratio * this.maxScroll);
      };
      window.addEventListener('resize', handleViewportChange);
      document.addEventListener('fullscreenchange', handleViewportChange);
      document.addEventListener('webkitfullscreenchange', handleViewportChange);

      // 页面失焦或隐藏时立即停止参数步进连调；重新可见时恢复防息屏 Wake Lock
      window.addEventListener('blur', () => {
        if (typeof this._stopStepHold === 'function') this._stopStepHold();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          if (this.voice && (!this.voice.native || this.voice.gate)) this.pause();
          if (typeof this._stopStepHold === 'function') this._stopStepHold();
        } else if (this.isOpen && document.visibilityState === 'visible') {
          this._requestWakeLock();
        }
      });
    }

    _releasePointerFocus(e, el) {
      if (e && e.detail > 0 && el && typeof el.blur === 'function') {
        el.blur();
        if (this.stage && typeof this.stage.focus === 'function') {
          try {
            this.stage.focus({ preventScroll: true });
          } catch (_) {}
        }
      }
    }

    _bindSegmented(container, onChange) {
      container.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-val]');
        if (!btn) return;
        this._releasePointerFocus(e, btn);
        onChange(btn.dataset.val);
      });
    }

    _isVerticallyFlipped() {
      const m = this.getSettings().mirror;
      return m === 'vertical' || m === 'both';
    }

    _pxPerSecond() {
      const speed = Number(this.getSettings().speed) || 3.5;
      return speed * 26;
    }

    open(script) {
      const parsed = NS.Parser.parseScriptToHtml(script.content);
      this.emptyScript = parsed.empty;
      this.chapters = parsed.chapters;
      this.titleEl.textContent = script.title || '未命名稿件';
      this.content.innerHTML = parsed.html;
      this._renderChaptersDrawer();

      this.isOpen = true;
      this.isPlaying = false;
      this.scrollY = 0;
      this._lastSliderVal = '';
      this._lastPctText = '';
      this._lastTimeText = '';

      this._openerEl = document.activeElement;
      this.closeDrawers();
      this.overlay.hidden = false;
      if (this.studioView) {
        this.studioView.inert = true;
        this.studioView.setAttribute('aria-hidden', 'true');
      }
      document.body.style.overflow = 'hidden';

      this.applySettings(true);
      this.setScrollY(0);
      this._updatePlayIcon();
      this.showHud(false);
      this._requestWakeLock();

      if (typeof this.stage.focus === 'function') {
        try {
          this.stage.focus({ preventScroll: true });
        } catch (_) {}
      }
    }

    close() {
      if (!this.isOpen) return;
      this.pause();
      this.closeDrawers();
      this._releaseWakeLock();
      this._exitFullscreenIfNeeded();
      this.isOpen = false;
      this.overlay.hidden = true;
      document.body.style.overflow = '';
      if (this.studioView && document.body.dataset.modalOpen !== 'true') {
        this.studioView.inert = false;
        this.studioView.setAttribute('aria-hidden', 'false');
      }
      const opener = this._openerEl;
      this._openerEl = null;
      if (opener && typeof opener.focus === 'function' && document.contains(opener) && document.body.dataset.modalOpen !== 'true') {
        try {
          opener.focus({ preventScroll: true });
        } catch (_) {}
      }
      this.onClose();
    }

    applySettings(recalcScroll) {
      const s = this.getSettings();
      const prevRatio = recalcScroll && this.maxScroll > 0 ? this.scrollY / this.maxScroll : null;
      const vFlipped = this._isVerticallyFlipped();

      this.overlay.setAttribute('data-prompter-theme', s.prompterTheme);
      this.overlay.style.setProperty('--p-guide-pos', s.guidePos + '%');
      this.overlay.classList.toggle('no-guide', !s.showGuide);
      this.overlay.classList.toggle('no-focus-mask', !s.focusMask);
      this.overlay.classList.toggle('is-v-flipped', vFlipped);

      if (this.isOpen) {
        const nb = this._getNativeBridge();
        if (nb && typeof nb.setStatusBarTheme === 'function') {
          try {
            nb.setStatusBarTheme(s.prompterTheme === 'paper-light');
          } catch (_) {}
        }
      }

      // 镜像仅作用在文字舞台层，控制按钮永不倒置
      this.mirrorLayer.classList.remove('mirror-horizontal', 'mirror-vertical', 'mirror-both');
      if (s.mirror === 'horizontal') this.mirrorLayer.classList.add('mirror-horizontal');
      else if (s.mirror === 'vertical') this.mirrorLayer.classList.add('mirror-vertical');
      else if (s.mirror === 'both') this.mirrorLayer.classList.add('mirror-both');

      // 基于舞台真实像素高度对称设置上下留白，保证基准线在 15%~55% 任意位置首末行都能滚到位
      const stageH = this.stage.clientHeight || window.innerHeight;
      const guidePx = (s.guidePos / 100) * stageH;
      const padTop = Math.max(16, Math.round(guidePx - s.fontSize * 0.35));
      const padBottom = Math.max(24, Math.round(stageH - guidePx + s.fontSize * 0.65));

      this.content.style.fontSize = s.fontSize + 'px';
      this.content.style.lineHeight = String(s.lineHeight);
      this.content.style.paddingLeft = s.marginX + '%';
      this.content.style.paddingRight = s.marginX + '%';
      this.content.style.paddingTop = padTop + 'px';
      this.content.style.paddingBottom = padBottom + 'px';
      this.content.classList.toggle('align-center', s.align === 'center');

      // 同步 HUD 读数
      this.hudSpeedVal.textContent = Number(s.speed).toFixed(1);
      this.hudFontVal.textContent = String(s.fontSize);
      const isHMirror = s.mirror === 'horizontal' || s.mirror === 'both';
      this.btnHudMirror.classList.toggle('active', isHMirror);
      this.btnHudMirror.setAttribute('aria-pressed', String(isHMirror));

      // 同步抽屉控件
      const syncFill = (el) => {
        if (!el) return;
        const min = Number(el.min) || 0;
        const max = Number(el.max) || 100;
        const val = Number(el.value);
        const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
        el.style.setProperty('--range-pct', pct.toFixed(2) + '%');
      };
      this.setSpeed.value = String(s.speed);
      this.setSpeedVal.textContent = Number(s.speed).toFixed(1);
      syncFill(this.setSpeed);
      this.setFontSize.value = String(s.fontSize);
      this.setFontSizeVal.textContent = s.fontSize + 'px';
      syncFill(this.setFontSize);
      this.setLineHeight.value = String(s.lineHeight);
      this.setLineHeightVal.textContent = Number(s.lineHeight).toFixed(2);
      syncFill(this.setLineHeight);
      this.setMargin.value = String(s.marginX);
      this.setMarginVal.textContent = s.marginX + '%';
      syncFill(this.setMargin);
      this.setGuidePos.value = String(s.guidePos);
      this.setGuidePosVal.textContent = s.guidePos + '%';
      syncFill(this.setGuidePos);

      // 同步各参数「− / +」按钮到达上下限时的禁用态
      const bounds = {
        speed: [0.5, 15],
        fontSize: [28, 110],
        lineHeight: [1.2, 2.4],
        marginX: [0, 35],
        guidePos: [15, 55]
      };
      this.drawerStepButtons.forEach((btn) => {
        const key = btn.dataset.stepKey;
        const delta = Number(btn.dataset.stepDelta);
        const range = bounds[key];
        if (!range) return;
        const val = Number(s[key]);
        btn.disabled = delta < 0 ? val <= range[0] + 1e-6 : val >= range[1] - 1e-6;
      });

      this._syncSegmented(this.segMirror, s.mirror);
      this._syncSegmented(this.segAlign, s.align);
      this._syncSegmented(this.segCountdown, String(s.countdown));
      this._syncSegmented(this.segArrowMode, s.arrowMode);
      this._syncSegmented(this.swatchGroup, s.prompterTheme);

      this.chkShowGuide.checked = Boolean(s.showGuide);
      this.chkFocusMask.checked = Boolean(s.focusMask);

      if (this.isOpen) {
        this._recalcBounds();
        if (prevRatio !== null) {
          this.setScrollY(prevRatio * this.maxScroll);
        } else {
          this._updateProgressHud();
        }
      }
    }

    _syncSegmented(container, activeVal) {
      const buttons = container.querySelectorAll('button[data-val]');
      buttons.forEach((btn) => {
        const isActive = btn.dataset.val === activeVal;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
      });
    }

    _recalcBounds() {
      const stageH = this.stage.clientHeight || window.innerHeight;
      const s = this.getSettings();
      const guidePx = (s.guidePos / 100) * stageH;
      this.content.style.paddingTop = Math.max(16, Math.round(guidePx - s.fontSize * 0.35)) + 'px';
      this.content.style.paddingBottom = Math.max(24, Math.round(stageH - guidePx + s.fontSize * 0.65)) + 'px';
      const contentH = this.content.scrollHeight || 0;
      this.maxScroll = Math.max(0, contentH - stageH);
      if (this.scrollY > this.maxScroll) {
        this.scrollY = this.maxScroll;
      }
      this._applyTransform();
      this._updateProgressHud();
    }

    _applyTransform() {
      this.content.style.transform = 'translate3d(0, ' + (-this.scrollY).toFixed(2) + 'px, 0)';
    }

    setScrollY(val) {
      const clamped = Math.max(0, Math.min(this.maxScroll, Number(val) || 0));
      this.scrollY = clamped;
      this._applyTransform();
      this._updateProgressHud();
    }

    _updateProgressHud() {
      const ratio = this.maxScroll > 0 ? this.scrollY / this.maxScroll : 0;
      const sliderVal = String(Math.round(ratio * 1000));
      const pctText = Math.round(ratio * 100) + '%';

      const pxSec = this._pxPerSecond();
      const totalSec = pxSec > 0 ? this.maxScroll / pxSec : 0;
      const elapsedSec = pxSec > 0 ? this.scrollY / pxSec : 0;
      const timeText = NS.Parser.formatClock(elapsedSec) + ' / ' + NS.Parser.formatClock(totalSec);

      if (sliderVal !== this._lastSliderVal) {
        this._lastSliderVal = sliderVal;
        this.progressSlider.value = sliderVal;
        this.progressSlider.style.setProperty('--range-pct', (ratio * 100).toFixed(2) + '%');
      }
      if (pctText !== this._lastPctText) {
        this._lastPctText = pctText;
        this.percentEl.textContent = pctText;
      }
      if (timeText !== this._lastTimeText) {
        this._lastTimeText = timeText;
        this.timeInfoEl.textContent = timeText;
      }
    }

    toggleVoice() {
      if (this.voice) {
        this.pause();
        return;
      }
      if (this.emptyScript) {
        this.showToast('稿件为空，请先输入提词内容');
        return;
      }
      // WebView2 的同步 COM 代理在访问不存在的 Android 方法时可能抛出异常。
      this.requestAccess('microphone', () => {
        const windows = location.hostname === 'liteprompter.local' && global.chrome && global.chrome.webview;
        let android = null;
        if (!windows) {
          const bridge = this._getNativeBridge();
          try {
            if (bridge && typeof bridge.startVoiceInput === 'function') android = bridge;
          } catch (_) {}
        }
        const Audio = global.AudioContext || global.webkitAudioContext;
        if (!android && (!Audio || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
          this.showToast('当前环境无法采音，请使用客户端或 HTTPS / localhost');
          return;
        }
        this.startVoice(Audio, android);
      });
    }

    beginFollowing(session, gate) {
      clearTimeout(session.timer);
      session.gate = gate;
      this.voiceLabel.textContent = '等待读稿';
      this.btnVoice.title = '关闭语音跟随并释放麦克风';
      this.togglePlay(true);
    }

    startNativeInput(session) {
      session.id = ++this.voiceSequence;
      NS.onVoiceFrame = (id, level, clarity) => {
        if (this.voice !== session || session.id !== id) return;
        if (clarity < 0) {
          this.pause();
          const reason = {
            '-1': '请在系统设置 → 应用 → 轻词提词器 → 权限中允许麦克风',
            '-2': '无法打开录音设备，请关闭占用麦克风的应用后重试',
            '-3': '系统采音中断，请检查麦克风隐私开关后重试',
            '-4': '所有采音配置均无信号，请检查系统麦克风开关或录音占用'
          };
          this.showToast(reason[clarity]);
          return;
        }
        const now = performance.now();
        if (!session.gate) {
          session.lastSignal = now;
          this.beginFollowing(session, new VoiceGate());
        }
        session.gate.observe(now, level, clarity);
        if (level > -96) session.lastSignal = now;
        if (now - session.lastSignal > 5000 && !session.warned) {
          session.warned = true;
          this.showToast('麦克风持续无信号，请检查系统麦克风开关或录音占用');
        }
      };
      session.native.startVoiceInput(session.id);
    }

    async startVoice(Audio, native) {
      if (!this.isOpen || document.hidden || this.voice) return;
      this.pause();
      const session = { native };
      this.voice = session;
      this.btnVoice.setAttribute('aria-pressed', 'true');
      this.voiceLabel.textContent = '连接中';
      session.timer = setTimeout(() => {
        if (this.voice !== session) return;
        this.pause();
        this.showToast('麦克风连接超时，已停止语音跟随，请重试');
      }, 15000);
      try {
        if (native) {
          this.startNativeInput(session);
          return;
        }
        session.context = new Audio();
        const resumed = session.context.resume();
        const capture = navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        }).then(stream => {
          if (this.voice !== session) {
            stream.getTracks().forEach(track => track.stop());
            return;
          }
          session.stream = stream;
          const track = stream.getAudioTracks()[0];
          if (!track || track.readyState === 'ended') throw new Error('缺少可用音轨');
          track.onended = () => {
            if (this.voice !== session) return;
            this.pause();
            this.showToast('麦克风已断开，语音跟随已停止');
          };
        });
        await Promise.all([resumed, capture]);
        if (this.voice !== session) return;
        if (document.hidden) {
          this.pause();
          return;
        }
        if (session.context.state !== 'running') throw new Error('音频未就绪');
        this.beginFollowing(session, new VoiceGate(new BrowserVoice(session.context, session.stream)));
      } catch (error) {
        if (this.voice !== session) return;
        this.pause();
        this.showToast(error.name === 'NotAllowedError'
          ? '未获麦克风权限，请在系统或浏览器设置中允许后重试'
          : '无法启动麦克风，请检查设备连接或占用情况');
      }
    }

    stopVoice() {
      const session = this.voice;
      if (!session) return;
      this.voice = null;
      clearTimeout(session.timer);
      if (session.native) {
        NS.onVoiceFrame = () => {};
        session.native.stopVoiceInput(session.id);
      }
      if (session.stream) session.stream.getTracks().forEach(track => track.stop());
      if (session.context) session.context.close().catch(() => {});
      this.btnVoice.setAttribute('aria-pressed', 'false');
      this.btnVoice.classList.remove('speaking');
      this.voiceLabel.textContent = '语音跟随';
      this.btnVoice.title = '检测到人声时按设定速度滚动，停顿时停止';
    }

    togglePlay(allowCountdown) {
      if (this.voice && !this.voice.gate) {
        this.pause();
        return;
      }
      if (this.countdownActive) {
        this.cancelCountdown();
        this.startPlayingImmediately();
        return;
      }

      if (this.isPlaying) {
        this.pause();
        return;
      }

      if (this.maxScroll > 0 && this.scrollY >= this.maxScroll - 2) {
        this.setScrollY(0);
      }

      const countdown = Number(this.getSettings().countdown) || 0;
      if (allowCountdown && countdown > 0 && this.scrollY < 10) {
        this._startCountdown(countdown);
      } else {
        this.startPlayingImmediately();
      }
    }

    _startCountdown(seconds) {
      this.closeDrawers();
      this.countdownActive = true;
      let remaining = Math.max(1, Math.round(seconds));
      this.countdownOverlay.hidden = false;

      const tick = () => {
        if (!this.countdownActive) return;
        if (remaining <= 0) {
          this.cancelCountdown();
          this.startPlayingImmediately();
          return;
        }
        this.countdownNumber.textContent = String(remaining);
        this.countdownNumber.style.animation = 'none';
        void this.countdownNumber.offsetWidth;
        this.countdownNumber.style.animation = '';

        remaining -= 1;
        this.countdownTimer = setTimeout(tick, 1000);
      };

      tick();
    }

    cancelCountdown() {
      if (this.countdownTimer) {
        clearTimeout(this.countdownTimer);
        this.countdownTimer = null;
      }
      this.countdownActive = false;
      this.countdownOverlay.hidden = true;
    }

    startPlayingImmediately() {
      if (this.isPlaying) return;
      this.isPlaying = true;
      this.lastFrameTime = performance.now();
      this._updatePlayIcon();
      this.scheduleHudHide();
      if (this.dragState.active && this.dragState.moved) return;
      this.rafId = requestAnimationFrame((ts) => this._loop(ts));
    }

    pause() {
      this.cancelCountdown();
      this.stopVoice();
      this.isPlaying = false;
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this._updatePlayIcon();
      this.showHud(false);
    }

    _loop(timestamp) {
      if (!this.isPlaying) return;
      const dt = Math.min(0.1, Math.max(0, (timestamp - this.lastFrameTime) / 1000));
      this.lastFrameTime = timestamp;

      // 人声只控制启停，滚动速度与普通播放共用同一设置。
      const speaking = !this.voice || this.voice.gate.isSpeaking(timestamp);
      if (this.voice && speaking !== this.voice.speaking) {
        this.voice.speaking = speaking;
        this.btnVoice.classList.toggle('speaking', speaking);
        this.voiceLabel.textContent = speaking ? '跟随中' : '等待读稿';
      }
      const nextY = this.scrollY + (speaking ? this._pxPerSecond() * dt : 0);
      if (nextY >= this.maxScroll) {
        this.setScrollY(this.maxScroll);
        this.pause();
        this.showToast('提词已播放完毕');
        return;
      }

      if (speaking) this.setScrollY(nextY);
      this.rafId = requestAnimationFrame((ts) => this._loop(ts));
    }

    _updatePlayIcon() {
      const playing = Boolean(this.isPlaying);
      this.iconPlay.classList.toggle('is-hidden', playing);
      this.iconPause.classList.toggle('is-hidden', !playing);
      if (playing) {
        this.iconPlay.setAttribute('hidden', '');
        this.iconPause.removeAttribute('hidden');
      } else {
        this.iconPlay.removeAttribute('hidden');
        this.iconPause.setAttribute('hidden', '');
      }
      this.btnPlayPause.setAttribute('aria-label', playing ? '暂停提词' : '开始提词');
    }

    resetScroll() {
      this.pause();
      this.setScrollY(0);
      this.showToast('已回到稿件开头');
    }

    adjustSpeed(delta) {
      const current = Number(this.getSettings().speed) || 3.5;
      const next = Math.max(0.5, Math.min(15, Math.round((current + delta) * 10) / 10));
      this.updateSettings({ speed: next });
      this.applySettings(false);
      this.showToast('滚动速度 ' + next.toFixed(1));
    }

    adjustFontSize(delta) {
      const current = Number(this.getSettings().fontSize) || 56;
      const next = Math.max(28, Math.min(110, current + delta));
      this.updateSettings({ fontSize: next });
      this.applySettings(true);
      this.showToast('字号 ' + next + 'px');
    }

    jumpLines(lines) {
      const s = this.getSettings();
      // 翻页笔/方向键语义始终按正文顺序快进(+)/快退(-)，不随垂直镜像颠倒
      const step = s.fontSize * s.lineHeight * lines;
      this.setScrollY(this.scrollY + step);
    }

    toggleHorizontalMirror() {
      const cur = this.getSettings().mirror;
      const next = NS.Storage.toggleHorizontalMirrorMode(cur);
      this.updateSettings({ mirror: next });
      this.applySettings(false);
      this.showToast(next === 'horizontal' || next === 'both' ? '已开启水平镜像' : '已关闭水平镜像');
    }

    _setHudHiddenState(hidden) {
      this.overlay.classList.toggle('hud-hidden', hidden);
      [this.topHud, this.bottomHud].forEach((hud) => {
        if (!hud) return;
        if (hidden && document.activeElement && hud.contains(document.activeElement)) {
          document.activeElement.blur();
          if (typeof this.stage.focus === 'function') {
            try {
              this.stage.focus({ preventScroll: true });
            } catch (_) {}
          }
        }
        hud.inert = hidden;
        hud.setAttribute('aria-hidden', hidden ? 'true' : 'false');
      });
    }

    showHud(autoHideIfPlaying) {
      this._setHudHiddenState(false);
      if (this.hudTimer) {
        clearTimeout(this.hudTimer);
        this.hudTimer = null;
      }
      if (autoHideIfPlaying && this.isPlaying && !this.hudPinned && !this._hasOpenDrawer()) {
        this.scheduleHudHide();
      }
    }

    scheduleHudHide() {
      if (this.hudTimer) clearTimeout(this.hudTimer);
      if (this.voice || this.hudPinned || this._hasOpenDrawer() || !this.isPlaying) return;
      this.hudTimer = setTimeout(() => {
        if (this.isPlaying && !this.hudPinned && !this._hasOpenDrawer()) {
          this._setHudHiddenState(true);
        }
      }, 2800);
    }

    _hasOpenDrawer() {
      return !this.settingsDrawer.hidden || !this.chaptersDrawer.hidden;
    }

    toggleDrawer(which) {
      if (this._stopStepHold) this._stopStepHold();
      const target = which === 'settings' ? this.settingsDrawer : this.chaptersDrawer;
      const other = which === 'settings' ? this.chaptersDrawer : this.settingsDrawer;
      other.hidden = true;
      target.hidden = !target.hidden;

      if (!target.hidden) {
        this.showHud(false);
      } else if (this.isPlaying) {
        this.scheduleHudHide();
      }
    }

    closeDrawers() {
      if (this._stopStepHold) this._stopStepHold();
      const hadFocusInDrawer =
        document.activeElement &&
        ((this.settingsDrawer && this.settingsDrawer.contains(document.activeElement)) ||
          (this.chaptersDrawer && this.chaptersDrawer.contains(document.activeElement)));
      this.settingsDrawer.hidden = true;
      this.chaptersDrawer.hidden = true;
      if (hadFocusInDrawer && this.stage && typeof this.stage.focus === 'function') {
        try {
          this.stage.focus({ preventScroll: true });
        } catch (_) {}
      }
      if (this.isPlaying) this.scheduleHudHide();
    }

    _renderChaptersDrawer() {
      this.chaptersList.innerHTML = '';
      if (!this.chapters.length) {
        const empty = document.createElement('p');
        empty.style.color = '#94a3b8';
        empty.style.fontSize = '13px';
        empty.style.lineHeight = '1.6';
        empty.textContent = '当前稿件暂无章节标记。在编辑区行首添加 "# 章节名" 即可生成可快速跳转的目录。';
        this.chaptersList.appendChild(empty);
        return;
      }

      this.chapters.forEach((ch) => {
        const btn = document.createElement('button');
        btn.className = 'chapter-item-btn';
        btn.textContent = ch.index + 1 + '. ' + ch.title;
        btn.addEventListener('click', () => {
          this._jumpToChapter(ch.index);
          this.closeDrawers();
        });
        this.chaptersList.appendChild(btn);
      });
    }

    _jumpToChapter(index) {
      const el = this.content.querySelector('[data-chapter-index="' + index + '"]');
      if (!el) return;
      const stageH = this.stage.clientHeight || window.innerHeight;
      const guidePx = ((this.getSettings().guidePos || 30) / 100) * stageH;
      const targetScroll = this._isVerticallyFlipped()
        ? el.offsetTop + el.offsetHeight - guidePx - 12
        : el.offsetTop - guidePx + 12;
      this.setScrollY(targetScroll);
      this.showToast('已跳转至：' + this.chapters[index].title);
    }

    _onPointerDown(e) {
      if (e.button !== undefined && e.button !== 0) return;
      // 忽略多指并发按下，避免第二根手指抢占当前拖拽并误触暂停
      if (this.dragState.active) return;
      if (this._hasOpenDrawer()) {
        this.closeDrawers();
        return;
      }
      this.dragState.active = true;
      this.dragState.pointerId = e.pointerId;
      this.dragState.startY = e.clientY;
      this.dragState.startScrollY = this.scrollY;
      this.dragState.moved = false;
      try {
        this.stage.setPointerCapture(e.pointerId);
      } catch (_) {}
    }

    _onPointerMove(e) {
      if (!this.dragState.active || e.pointerId !== this.dragState.pointerId) return;
      const dy = e.clientY - this.dragState.startY;
      if (!this.dragState.moved && Math.abs(dy) > 8) {
        this.dragState.moved = true;
        if (this.isPlaying && this.rafId) {
          cancelAnimationFrame(this.rafId);
          this.rafId = null;
        }
      }
      if (this.dragState.moved) {
        const dir = this._isVerticallyFlipped() ? -1 : 1;
        this.setScrollY(this.dragState.startScrollY - dy * dir);
      }
    }

    _onPointerUp(e) {
      if (!this.dragState.active || e.pointerId !== this.dragState.pointerId) return;
      this.dragState.active = false;
      try {
        this.stage.releasePointerCapture(e.pointerId);
      } catch (_) {}

      if (this.dragState.moved) {
        if (this.isPlaying && !this.rafId) {
          this.lastFrameTime = performance.now();
          this.rafId = requestAnimationFrame((ts) => this._loop(ts));
        }
        return;
      }

      // 仅纯轻触才切换播放/暂停
      this.togglePlay(true);
    }

    _onPointerCancel(e) {
      if (!this.dragState.active || e.pointerId !== this.dragState.pointerId) return;
      const shouldResume = this.dragState.moved && this.isPlaying && !this.rafId;
      this.dragState.active = false;
      this.dragState.moved = false;
      try {
        this.stage.releasePointerCapture(e.pointerId);
      } catch (_) {}

      if (shouldResume) {
        this.lastFrameTime = performance.now();
        this.rafId = requestAnimationFrame((ts) => this._loop(ts));
      }
    }

    _onKeyDown(e) {
      if (!this.isOpen) return;
      if (document.body.dataset.modalOpen === 'true') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const target = e.target;
      const tag = (target && target.tagName) || '';
      const inputType = tag === 'INPUT' ? String(target.type || 'text').toLowerCase() : '';
      const isTextControl =
        tag === 'TEXTAREA' ||
        (tag === 'INPUT' && ['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].indexOf(inputType) === -1) ||
        (target && target.isContentEditable);

      if (isTextControl) return;

      const key = e.key;
      const isInteractiveButton =
        tag === 'BUTTON' ||
        tag === 'A' ||
        (target && target.getAttribute && target.getAttribute('role') === 'button');
      const isRangeInput = tag === 'INPUT' && inputType === 'range';

      // 原生按钮聚焦时保留 Space / Enter 的默认点击激活语义
      if ((isInteractiveButton || tag === 'INPUT') && (key === ' ' || key === 'Enter')) {
        return;
      }

      // 滑块聚焦时保留方向键对其值的原生调节
      if (isRangeInput && (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown')) {
        return;
      }

      const arrowMode = this.getSettings().arrowMode;

      if (key === ' ' || key === 'Enter') {
        e.preventDefault();
        this.togglePlay(true);
      } else if (key === 'Escape') {
        e.preventDefault();
        if (this._hasOpenDrawer()) this.closeDrawers();
        else if (this.countdownActive) this.pause();
        else this.close();
      } else if (key === 'ArrowRight' || key === '+' || key === '=') {
        e.preventDefault();
        this.adjustSpeed(0.5);
      } else if (key === 'ArrowLeft' || key === '-' || key === '_') {
        e.preventDefault();
        this.adjustSpeed(-0.5);
      } else if (key === 'ArrowDown' || key === 'PageDown') {
        e.preventDefault();
        if (arrowMode === 'speed') this.adjustSpeed(-0.5);
        else this.jumpLines(2.5);
      } else if (key === 'ArrowUp' || key === 'PageUp') {
        e.preventDefault();
        if (arrowMode === 'speed') this.adjustSpeed(0.5);
        else this.jumpLines(-2.5);
      } else if (key === ']') {
        e.preventDefault();
        this.adjustFontSize(4);
      } else if (key === '[') {
        e.preventDefault();
        this.adjustFontSize(-4);
      } else if (key === 'm' || key === 'M') {
        e.preventDefault();
        this.toggleHorizontalMirror();
      } else if (key === 'r' || key === 'R') {
        e.preventDefault();
        this.resetScroll();
      } else if (key === 'f' || key === 'F') {
        e.preventDefault();
        this.toggleFullscreen();
      }
    }

    _getNativeBridge() {
      try {
        const nb = global.LitePrompterNative;
        if (nb && typeof nb.isNativeApp === 'function' && nb.isNativeApp()) {
          return nb;
        }
      } catch (_) {}
      return null;
    }

    async _requestWakeLock() {
      this._wakeLockSeq += 1;
      const seq = this._wakeLockSeq;

      const nb = this._getNativeBridge();
      if (nb && typeof nb.setKeepScreenOn === 'function') {
        try {
          nb.setKeepScreenOn(true);
          this.wakeLockBadge.hidden = false;
        } catch (_) {
          this.wakeLockBadge.hidden = true;
        }
        return;
      }

      if (!window.isSecureContext || !('wakeLock' in navigator)) {
        this.wakeLockBadge.hidden = true;
        if (!window.isSecureContext && !this._warnedInsecureWakeLock) {
          this._warnedInsecureWakeLock = true;
          this.showToast('当前为普通 HTTP 环境，浏览器禁用了屏幕常亮（防息屏）功能');
        }
        return;
      }

      try {
        if (this.wakeLock) return;
        const lock = await navigator.wakeLock.request('screen');
        // 竞态检查：如果在等待授权期间已退出提词器或被更新的请求取代，立刻释放
        if (!this.isOpen || seq !== this._wakeLockSeq) {
          await lock.release().catch(() => {});
          return;
        }
        this.wakeLock = lock;
        this.wakeLockBadge.hidden = false;
        lock.addEventListener('release', () => {
          if (this.wakeLock === lock) {
            this.wakeLock = null;
            this.wakeLockBadge.hidden = true;
          }
        });
      } catch (_) {
        this.wakeLockBadge.hidden = true;
      }
    }

    async _releaseWakeLock() {
      this._wakeLockSeq += 1;
      const nb = this._getNativeBridge();
      if (nb && typeof nb.setKeepScreenOn === 'function') {
        try {
          nb.setKeepScreenOn(false);
        } catch (_) {}
      }
      const lock = this.wakeLock;
      this.wakeLock = null;
      this.wakeLockBadge.hidden = true;
      if (!lock) return;
      try {
        await lock.release();
      } catch (_) {}
    }

    async toggleFullscreen() {
      const nb = this._getNativeBridge();
      if (nb && typeof nb.setFullscreen === 'function' && typeof nb.isFullscreen === 'function') {
        try {
          const nextFs = !nb.isFullscreen();
          nb.setFullscreen(nextFs);
          this.btnFullscreen.classList.toggle('active', nextFs);
          this.btnFullscreen.setAttribute('aria-pressed', String(nextFs));
          setTimeout(() => {
            if (!this.isOpen) return;
            const ratio = this.maxScroll > 0 ? this.scrollY / this.maxScroll : 0;
            this._recalcBounds();
            this.setScrollY(ratio * this.maxScroll);
          }, 160);
        } catch (_) {
          this.showToast('切换沉浸全屏失败');
        }
        return;
      }

      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      const target = this.overlay;
      const reqFs = target.requestFullscreen || target.webkitRequestFullscreen;
      const exitFs = document.exitFullscreen || document.webkitExitFullscreen;

      if (!reqFs && !fsEl) {
        this.showToast('当前浏览器不支持网页全屏，建议通过 HTTPS 添加到主屏幕全屏使用');
        return;
      }

      try {
        if (!fsEl) {
          await Promise.resolve(reqFs.call(target));
        } else if (exitFs) {
          await Promise.resolve(exitFs.call(document));
        }
      } catch (_) {
        this.showToast('当前浏览器拦截或不支持网页全屏，建议添加到主屏幕全屏使用');
      }
    }

    _exitFullscreenIfNeeded() {
      const nb = this._getNativeBridge();
      if (nb && typeof nb.setFullscreen === 'function') {
        try {
          nb.setFullscreen(false);
          this.btnFullscreen.classList.remove('active');
          this.btnFullscreen.setAttribute('aria-pressed', 'false');
        } catch (_) {}
        return;
      }
      try {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
        if (fsEl && exitFs) {
          Promise.resolve(exitFs.call(document)).catch(() => {});
        }
      } catch (_) {}
    }
  }

  NS.PrompterEngine = PrompterEngine;
})(window);
