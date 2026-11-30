// Copyright (c) 2025 Pongsathon. All rights reserved.
// Proprietary — see LICENSE. Do not copy, redistribute, or reverse engineer.
// ============================================================
// APP — the rest of the app (UI wiring, calculateAll pipeline,
// stopwatch, feedback, PWA install, onboarding, theme, etc.)
// Init/boot moved to main.js; language state + t()/gaTrack() moved
// to state.js so chart/history/tutorial can import them without a
// circular dependency on this file.
// ============================================================
import { APP_VERSION } from './version.js';
import {
    parseNum, pcsFromEff, calcDailyCapacity, calcRestTimeBreakdown, convertRestTimeMinutes, splitMinutesAndSeconds, calcRestTime, calcRequiredManpower, calcLineBalanceRate, calcScheduledWorkMinutes, calcRecoveryProgress, calcCapacityRecovery, randomizeTargetPieces, calcAvgMin, calcActualEff,
    newSamFromEff, calcActualPcsPerHr, calcPassRate, calcTrainingDay,
} from './calc.js';
import {
    fmtSw, fmtSec2, fmtSec4, snapLapMs,
    summarizeTimingSamples, summarizeTimedBatch,
    T_TABLE, tsTValue, computeSampleSize,
    csvEscape, csvRow, csvBuild,
} from './timeutil.js';
import {
    WESTINGHOUSE, WESTINGHOUSE_LABELS, ratingFactor,
    elementTimesFromReadings, computeStudy, maytagN, maytagCoeff,
} from './ie.js';
import { translations } from './translations.js';
import {
    currentLang, setCurrentLang, t, gaTrack,
    pcsPerHr, GA4_ENABLED, GA4_MEASUREMENT_ID,
} from './state.js';
import { setChartCache, resetChartAnimation, renderChartFromCache } from './chart.js';
import {
    HISTORY_MAX, saveCurrentToHistory, loadHistory,
    handleHistorySave, openCompareView, closeHistoryModal, historyModal,
} from './history.js';
import { updateTutProgressBadge, tutorialOnLangChange, tutBack, closeTutorial } from './tutorial.js';
import { gsdBasicMinutes, parseGsdCsv } from './gsd.js';

// ============================================================
// GOOGLE FORMS CONFIG
// ============================================================
const GFORM = {
    url:   'https://docs.google.com/forms/u/0/d/e/1FAIpQLSeK5EJHXXDH7wk9B9Y3tkEH_YN-pIgekLlzoVRdHNCNf4UaGw/formResponse',
    entry: {
        rating:  'entry.450855868',
        message: 'entry.1453433683',
        email:   'entry.32399215',
    }
};
const GFORM_ENABLED = true;

// ============================================================
// CONFIG
// ============================================================
const MAX_TRAINING_DAYS = 18;

// ============================================================
// PERSISTENCE (localStorage) — form auto-save
// ============================================================
const STORAGE_KEY_FORM    = 'csa_form_v1';
const STORAGE_KEY_SW      = 'csa_stopwatch_v1';
const SW_LAPS_MAX         = 1000;   // hard ceiling on restored lap count (anti-corruption)
// STORAGE_KEY_HISTORY + HISTORY_MAX moved to history.js (their consumers live there)
const STORAGE_KEY_THEME       = 'csa_theme';
const STORAGE_KEY_TRAIN_CURVE = 'csa_train_curve';
const STORAGE_KEY_RESULT_PRECISION = 'csa_result_precision_v1';
const FORM_FIELD_IDS = ['samInput','effTargetInput','totalMin','totalTime','totalCount','passQty','failQty','duration'];
const RESULT_PRECISION_PRESETS = new Set(['up', 'down', '1', '2', '3', '4']);

// --- 1. Local State (currentLang lives in state.js) ---
let samUnit = 'min'; // unit the user types SAM in: 'min' or 'sec'
let resultPrecision = (() => {
    try {
        const saved = localStorage.getItem(STORAGE_KEY_RESULT_PRECISION);
        return RESULT_PRECISION_PRESETS.has(saved) ? saved : '2';
    } catch { return '2'; }
})();

// Training-plan curve shape: 'scurve' (default — Hermite smoothstep, realistic
// learning curve) or 'linear' (flat rate/day). Persisted per user via
// localStorage; consumed by the calcTrainingDay call in _runHeavyUpdate.
let trainCurve = (() => {
    try {
        const v = localStorage.getItem(STORAGE_KEY_TRAIN_CURVE);
        return v === 'linear' ? 'linear' : 'scurve';
    } catch { return 'scurve'; }
})();
export function getTrainCurve() { return trainCurve; }
export function setTrainCurve(mode) {
    const next = mode === 'linear' ? 'linear' : 'scurve';
    if (next === trainCurve) return;
    trainCurve = next;
    try { localStorage.setItem(STORAGE_KEY_TRAIN_CURVE, trainCurve); } catch {}
    gaTrack('set_train_curve', { curve: trainCurve });
    renderTrainCurveToggle();
    // Recompute the plan + chart immediately so the switch is visible.
    if (_heavyPending) _runHeavyUpdate();
    else calculateAll();
}
function renderTrainCurveToggle() {
    const g = document.getElementById('trainCurveToggle');
    if (!g) return;
    g.querySelectorAll('.chart-toggle-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.arg === trainCurve);
    });
}

// Session tracking flags (track each feature only once per session)
const _tracked = { quality: false, training: false };

// --- 2. Stopwatch Modal State ---
const sw = {
    running:   false,
    paused:    false,   // true when frozen via Pause (not yet finalized)
    finalized: false,   // true after Stop — stats panel should be shown on reopen
    mode:      'lap',   // 'lap' | 'single'
    elapsed:   0,       // total elapsed ms
    startTs:   null,    // timestamp when last started
    lapStart:  0,       // elapsed ms at start of current lap
    laps:      [],      // [ms per completed lap]
    singleRounds: 1,    // completed rounds represented by one Single-mode reading
    interval:  null,
};

// --- 2b. Stopwatch persistence ---
// Save/restore across reloads and PWA re-launches so mid-shift lap data isn't
// lost. `startTs`, `running`, and `interval` are intentionally NOT persisted —
// on restore the clock is always frozen (paused or finalized).
function saveStopwatchState() {
    try {
        if (sw.elapsed === 0 && sw.laps.length === 0) {
            localStorage.removeItem(STORAGE_KEY_SW);
            return;
        }
        localStorage.setItem(STORAGE_KEY_SW, JSON.stringify({
            mode:      sw.mode,
            elapsed:   sw.elapsed,
            lapStart:  sw.lapStart,
            laps:      sw.laps.slice(),
            singleRounds: sw.singleRounds,
            finalized: !!sw.finalized,
        }));
    } catch (_) { /* private browsing / quota — skip silently */ }
}

export function restoreStopwatchState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_SW);
        if (!raw) return;
        const s = JSON.parse(raw);
        if (!s || typeof s !== 'object') return;
        sw.mode      = (s.mode === 'single' || s.mode === 'lap') ? s.mode : 'lap';
        sw.elapsed   = Number.isFinite(s.elapsed)  ? s.elapsed  : 0;
        sw.lapStart  = Number.isFinite(s.lapStart) ? s.lapStart : 0;
        // Keep only finite lap values, and cap the count so a corrupted/oversized
        // payload can't load a runaway array into memory (real time studies never
        // approach this many laps).
        sw.laps      = Array.isArray(s.laps)
            ? s.laps.filter(n => Number.isFinite(n)).slice(0, SW_LAPS_MAX)
            : [];
        sw.singleRounds = _swNormalizeSingleRounds(s.singleRounds);
        sw.running   = false;
        sw.finalized = !!s.finalized;
        // Anything not finalized is treated as paused so the user can Resume.
        sw.paused    = !sw.finalized && (sw.elapsed > 0 || sw.laps.length > 0);
    } catch (_) { /* corrupt storage — start fresh */ }
}

// Push the restored `sw` state onto the modal DOM. Called from
// openStopwatchModal() so the display, laps list, stats panel, and mode tabs
// reflect what was persisted.
function swSyncDomFromState() {
    const el = id => document.getElementById(id);
    // Mode tabs
    if (el('swTabLap'))    el('swTabLap').classList.toggle('active',    sw.mode === 'lap');
    if (el('swTabSingle')) el('swTabSingle').classList.toggle('active', sw.mode === 'single');
    if (el('swTabIE'))     el('swTabIE').classList.toggle('active',     sw.mode === 'ie');
    // Main display
    if (el('swDisplay')) el('swDisplay').textContent = fmtSw(sw.elapsed);
    if (el('swRoundsInput')) el('swRoundsInput').value = String(sw.singleRounds);
    // Laps list + section visibility
    if (sw.mode === 'lap' && sw.laps.length > 0) {
        if (el('swLapSection')) el('swLapSection').style.display = 'block';
        swRenderLaps();
    } else {
        if (el('swLapSection')) el('swLapSection').style.display = 'none';
        if (el('swLapList'))    el('swLapList').innerHTML = '';
    }
    // Stats panel — only when the session was finalized (Stop pressed)
    if (sw.finalized && (sw.laps.length > 0 || sw.elapsed > 0)) {
        swShowStats();
    } else {
        if (el('swStatsPanel')) el('swStatsPanel').style.display = 'none';
        if (el('swSavePanel'))  el('swSavePanel').style.display  = 'none';
    }
}

// fmtSw / fmtSec2 / fmtSec4 / snapLapMs are defined in timeutil.js (loaded
// before this file in index.html) so they can be unit-tested from Node.

// ---- Ambient status ----
// Semantic thresholds for driving the ok/warn/bad tint on result fields.
// The thresholds match how a garment-line supervisor would grade the shift.
function statusForEfficiency(actualEff, targetEff) {
    if (!(targetEff > 0) || !Number.isFinite(actualEff)) return null;
    const ratio = actualEff / targetEff;
    if (ratio >= 0.90) return 'ok';
    if (ratio >= 0.75) return 'warn';
    return 'bad';
}
function statusForPassRate(rate) {
    if (!Number.isFinite(rate)) return null;
    if (rate >= 95) return 'ok';
    if (rate >= 85) return 'warn';
    return 'bad';
}
function setStatus(elId, status) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (status) el.dataset.status = status;
    else        delete el.dataset.status;
}

// resetTimer: called by resetForm() — clears time input fields only
function resetTimer() {
    // Restore the initial defaults (matches the value="" attrs in index.html)
    // rather than blanking everything out.
    const defaults = { totalMin: '0', totalTime: '', totalCount: '1' };
    Object.entries(defaults).forEach(([id, val]) => {
        const el = document.getElementById(id);
        if (el) el.value = val;
    });
    calculateAll();
}

// ---- Stopwatch Modal ----
let _swReturnToTools = false;

export function openStopwatchModal() {
    gaTrack('open_stopwatch');
    document.getElementById('swModal').style.display = 'flex';
    document.body.style.overflow = 'hidden';
    swSyncDomFromState();   // restore display, laps, mode tabs, stats from persisted state
    swUpdateUI();
    // Reflect current mode's panel visibility (also renders IE panels when active)
    _swSyncModePanels();
    swSetupKeyboardWatch();
}

export function openStopwatchFromTools() {
    closeToolsModal();
    openStopwatchModal();
    _swReturnToTools = true;
}

export function closeStopwatchModal() {
    if (sw.running) {
        // Freeze the clock and mark as paused (not finalized). On reopen the
        // user resumes the same lap instead of silently losing the in-progress time.
        swCancelTick();
        sw.elapsed = performance.now() - sw.startTs;
        sw.running = false;
        sw.paused  = true;
        swUpdateUI();
    }
    if (ie.running) {
        // Same policy for IE: freeze the continuous clock; the user resumes
        // from the same tap count on reopen. Do NOT auto-finalize — the
        // operator hasn't seen the last element they were about to tap yet.
        ieCancelTick();
        ie.elapsed = performance.now() - ie.startTs;
        ie.running = false;
        ie.paused  = true;
        saveIEState();
    }
    document.getElementById('swModal').style.display = 'none';
    document.body.style.overflow = '';
    swTeardownKeyboardWatch();
    saveStopwatchState();
    _swReturnToTools = false;
}

// ---- Tools menu / daily-capacity calculator ----
let _toolsReturnFocus = null;
let _dailyCapacitySamUnit = 'min';
let _manpowerSamUnit = 'min';
let _dailyCapacityClockTimer = null;
let _dailyCapacityTimeMenuPart = null;
let _dailyCapacityTimeMenuTrigger = null;
let _dailyCapacityRandomTrigger = null;
const DAILY_CAPACITY_INPUTS_KEY = 'csa_daily_capacity_inputs_v1';
const MANPOWER_INPUTS_KEY = 'csa_manpower_inputs_v1';
const LINE_BALANCE_INPUTS_KEY = 'csa_line_balance_inputs_v1';
const LINE_EFFICIENCY_INPUTS_KEY = 'csa_line_efficiency_inputs_v1';
const REST_TIME_INPUTS_KEY = 'csa_rest_time_inputs_v1';
const DAILY_CAPACITY_DEFAULT_PERIODS = Object.freeze([60, 60, 60, 30, 30, 60, 60, 60, 60, 30, 60, 30]);
let _dailyCapacityPeriods = [...DAILY_CAPACITY_DEFAULT_PERIODS];
let _dailyCapacityActual = Array(DAILY_CAPACITY_DEFAULT_PERIODS.length).fill('');
let _dailyCapacityRandomizedActual = new Set();

function _displayCapacityHour(hour24) {
    return String(hour24).padStart(2, '0');
}

function _syncCapacityTimeControls() {
    const input = document.getElementById('capacityEndTimeInput');
    if (!input) return;
    const [hourText, minute] = input.value.split(':');
    const hour24 = Number(hourText);
    const hourButton = document.getElementById('capacityEndHour');
    const minuteButton = document.getElementById('capacityEndMinute');
    if (hourButton) hourButton.textContent = _displayCapacityHour(hour24);
    if (minuteButton) minuteButton.textContent = minute;
}

export function openDailyCapacityTimeMenu(part, trigger) {
    if (part !== 'hour' && part !== 'minute') return;
    const menu = document.getElementById('dailyCapacityTimeMenu');
    const input = document.getElementById('capacityEndTimeInput');
    if (!menu || !input) return;
    if (_dailyCapacityTimeMenuTrigger === trigger && menu.style.display !== 'none') {
        closeDailyCapacityTimeMenu();
        return;
    }
    const [hour, minute] = input.value.split(':');
    const selected = part === 'hour' ? _displayCapacityHour(Number(hour)) : minute;
    const firstValue = 0;
    const count = part === 'hour' ? 24 : 60;
    menu.dataset.part = part;
    menu.innerHTML = Array.from({ length: count }, (_, index) => {
        const option = String(index + firstValue).padStart(2, '0');
        const isSelected = option === selected;
        return `<button type="button" role="option" aria-selected="${isSelected}" data-capacity-time-choice="${option}" class="daily-capacity-time-option${isSelected ? ' selected' : ''}">${option}</button>`;
    }).join('');
    _dailyCapacityTimeMenuPart = part;
    _dailyCapacityTimeMenuTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    menu.style.display = 'block';
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(104, window.innerWidth - 16);
    const height = Math.min(count * 40 + 8, 320, Math.floor(window.innerHeight * 0.4));
    const below = window.innerHeight - rect.bottom - 8;
    const top = below >= height
        ? rect.bottom + 4
        : Math.max(8, rect.top - height - 4);
    menu.style.top = `${top}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    menu.style.width = `${width}px`;
    menu.style.height = `${height}px`;
    menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}

export function setDailyCapacityTimeMenuValue(value) {
    if (!_dailyCapacityTimeMenuPart || !_dailyCapacityTimeMenuTrigger) return;
    const input = document.getElementById('capacityEndTimeInput');
    if (!input) return;
    let [hour, minute] = input.value.split(':').map(Number);
    if (_dailyCapacityTimeMenuPart === 'hour') {
        hour = Number(value);
    } else {
        minute = Number(value);
    }
    input.value = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    _syncCapacityTimeControls();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    closeDailyCapacityTimeMenu(true);
}

export function closeDailyCapacityTimeMenu(restoreFocus = false) {
    const menu = document.getElementById('dailyCapacityTimeMenu');
    if (menu) menu.style.display = 'none';
    if (_dailyCapacityTimeMenuTrigger) {
        _dailyCapacityTimeMenuTrigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus) _dailyCapacityTimeMenuTrigger.focus({ preventScroll: true });
    }
    _dailyCapacityTimeMenuPart = null;
    _dailyCapacityTimeMenuTrigger = null;
}

function _resetDailyCapacityPeriods() {
    _dailyCapacityPeriods = [...DAILY_CAPACITY_DEFAULT_PERIODS];
}

export function openDailyCapacityConfig() {
    const body = document.getElementById('dailyCapacityScheduleBody');
    const dialog = document.getElementById('dailyCapacityConfig');
    if (!body || !dialog) return;
    body.innerHTML = _dailyCapacityPeriods.map((minutes, index) => {
        const hour = String(index + 8).padStart(2, '0');
        return `<tr><th scope="row">${hour}:00 – ${hour}:59</th><td><input type="number" min="0" max="60" step="1" value="${minutes}" data-capacity-period="${index}" aria-label="${hour}:00 ${t('daily_capacity_work_minutes')}"></td></tr>`;
    }).join('');
    dialog.style.display = 'flex';
    dialog.querySelector('[data-action="daily-capacity-config-close"]')?.focus({ preventScroll: true });
}

export function closeDailyCapacityConfig() {
    const dialog = document.getElementById('dailyCapacityConfig');
    if (dialog) dialog.style.display = 'none';
    document.querySelector('[data-action="daily-capacity-config-open"]')?.focus({ preventScroll: true });
}

export function setDailyCapacityPeriod(index, value) {
    if (!Number.isInteger(index) || index < 0 || index >= _dailyCapacityPeriods.length) return;
    const minutes = Number(value);
    if (!Number.isFinite(minutes)) return;
    _dailyCapacityPeriods[index] = Math.max(0, Math.min(60, Math.round(minutes)));
    const input = document.querySelector(`[data-capacity-period="${index}"]`);
    if (input) input.value = String(_dailyCapacityPeriods[index]);
    calculateDailyCapacityUI();
    saveDailyCapacityInputs();
}

export function openDailyCapacityRandomModal(trigger) {
    const modal = document.getElementById('dailyCapacityRandomModal');
    if (!modal) return;
    _dailyCapacityRandomTrigger = trigger || document.activeElement;
    const status = document.getElementById('dailyCapacityRandomStatus');
    if (status) status.textContent = '';
    modal.style.display = 'flex';
    modal.querySelector('input[name="capacityActualRandomMode"]:checked')?.focus({ preventScroll: true });
}

export function closeDailyCapacityRandomModal(restoreFocus = true) {
    const modal = document.getElementById('dailyCapacityRandomModal');
    if (modal) modal.style.display = 'none';
    if (restoreFocus && _dailyCapacityRandomTrigger instanceof HTMLElement && _dailyCapacityRandomTrigger.isConnected) {
        _dailyCapacityRandomTrigger.focus({ preventScroll: true });
    }
    _dailyCapacityRandomTrigger = null;
}

export function randomizeDailyCapacityActuals() {
    const status = document.getElementById('dailyCapacityRandomStatus');
    const showStatus = key => { if (status) status.textContent = t(key); };
    const mode = document.querySelector('input[name="capacityActualRandomMode"]:checked')?.value;
    const belowMax = parseNum(document.getElementById('capacityActualRandomBelow')?.value);
    const aboveMax = parseNum(document.getElementById('capacityActualRandomAbove')?.value);
    const belowLimit = mode === 'above' ? 0 : belowMax;
    const aboveLimit = mode === 'below' ? 0 : aboveMax;
    const samValue = parseNum(document.getElementById('capacitySamInput')?.value);
    const efficiency = parseNum(document.getElementById('capacityEfficiencyInput')?.value);
    const workers = parseNum(document.getElementById('capacityWorkersInput')?.value);
    const samMinutes = _dailyCapacitySamUnit === 'sec' ? samValue / 60 : samValue;
    const endTime = document.getElementById('capacityEndTimeInput')?.value || '';
    const [endHour, endMinute] = endTime.split(':').map(Number);
    const endMinuteOfDay = endHour * 60 + endMinute;
    if (!['below', 'above', 'mixed'].includes(mode)
        || (mode !== 'above' && (!Number.isFinite(belowMax) || belowMax < 0 || belowMax > 100))
        || (mode !== 'below' && (!Number.isFinite(aboveMax) || aboveMax < 0 || aboveMax > 100))
        || !(samMinutes > 0) || !(efficiency > 0)
        || !Number.isInteger(workers) || workers <= 0
        || !Number.isInteger(endMinuteOfDay)) {
        showStatus('daily_capacity_random_invalid');
        return;
    }

    const scheduleStart = 8 * 60;
    const scheduleEnd = Math.min(endMinuteOfDay, 20 * 60);
    const now = new Date();
    const nowMinuteOfDay = now.getHours() * 60 + now.getMinutes();
    const cutoff = Math.min(nowMinuteOfDay, scheduleEnd);
    const completedIndices = _dailyCapacityPeriods.map((_, index) => index).filter(index => {
        const periodStart = scheduleStart + index * 60;
        const periodEnd = Math.min(periodStart + 60, scheduleEnd);
        return periodEnd > periodStart && periodEnd <= cutoff;
    });
    if (!completedIndices.length) {
        showStatus('daily_capacity_random_no_completed');
        return;
    }

    const emptyIndices = completedIndices.filter(index => String(_dailyCapacityActual[index] ?? '').trim() === '');
    if (!emptyIndices.length) {
        showStatus('daily_capacity_random_no_empty');
        return;
    }

    emptyIndices.forEach(index => {
        const periodStart = scheduleStart + index * 60;
        const periodEnd = Math.min(periodStart + 60, scheduleEnd);
        const workMinutes = calcScheduledWorkMinutes(_dailyCapacityPeriods, periodStart, periodEnd);
        const targetPieces = calcDailyCapacity(samMinutes, efficiency, workMinutes, workers).total;
        _dailyCapacityActual[index] = String(randomizeTargetPieces(targetPieces, mode, belowLimit, aboveLimit));
        _dailyCapacityRandomizedActual.add(index);
        const input = document.querySelector(`#dailyCapacityTableBody [data-capacity-actual="${index}"]`);
        if (input) input.value = _dailyCapacityActual[index];
    });

    calculateDailyCapacityUI();
    saveDailyCapacityInputs();
    closeDailyCapacityRandomModal();
}

export function markDailyCapacityActualAsManual(index) {
    _dailyCapacityRandomizedActual.delete(index);
}

export function deleteDailyCapacityRandomActuals() {
    const indices = [..._dailyCapacityRandomizedActual].filter(index =>
        Number.isInteger(index) && index >= 0 && index < _dailyCapacityActual.length
        && String(_dailyCapacityActual[index] ?? '').trim() !== '');
    const status = document.getElementById('dailyCapacityRandomStatus');
    if (!indices.length) {
        if (status) status.textContent = t('daily_capacity_random_delete_empty');
        return;
    }

    showConfirm(t('daily_capacity_random_delete_random_title'), t('daily_capacity_random_delete_random_confirm'), () => {
        indices.forEach(index => {
            _dailyCapacityActual[index] = '';
            const input = document.querySelector(`#dailyCapacityTableBody [data-capacity-actual="${index}"]`);
            if (input) input.value = '';
        });
        _dailyCapacityRandomizedActual.clear();
        calculateDailyCapacityUI();
        saveDailyCapacityInputs();
        closeDailyCapacityRandomModal();
    });
}

export function deleteAllDailyCapacityActuals() {
    if (!_dailyCapacityActual.some(value => String(value ?? '').trim() !== '')) {
        const status = document.getElementById('dailyCapacityRandomStatus');
        if (status) status.textContent = t('daily_capacity_random_delete_empty');
        return;
    }

    showConfirm(t('daily_capacity_random_delete_all_title'), t('daily_capacity_random_delete_all_confirm'), () => {
        _dailyCapacityActual = Array(DAILY_CAPACITY_DEFAULT_PERIODS.length).fill('');
        _dailyCapacityRandomizedActual.clear();
        document.querySelectorAll('#dailyCapacityTableBody [data-capacity-actual]').forEach(input => { input.value = ''; });
        calculateDailyCapacityUI();
        saveDailyCapacityInputs();
        closeDailyCapacityRandomModal();
    });
}

function _updateDailyCapacityClock() {
    const now = new Date();
    const clock = document.getElementById('dailyCapacityClock');
    if (clock) {
        clock.textContent = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    }
    calculateDailyCapacityUI();
}

function _restoreManpowerInputs() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(MANPOWER_INPUTS_KEY) || 'null');
    } catch {
        return;
    }
    if (!saved || typeof saved !== 'object') return;
    for (const [key, id] of Object.entries({
        demand: 'manpowerDemandInput',
        standardTime: 'manpowerStandardTimeInput',
        availableTime: 'manpowerAvailableTimeInput',
        efficiency: 'manpowerEfficiencyInput',
    })) {
        const input = document.getElementById(id);
        if (typeof saved[key] === 'string' && input) input.value = saved[key];
    }
    if (saved.samUnit === 'min' || saved.samUnit === 'sec') _manpowerSamUnit = saved.samUnit;
    document.querySelectorAll('[data-action="manpower-sam-unit"]').forEach(button => {
        button.classList.toggle('active', button.dataset.arg === _manpowerSamUnit);
    });
}

export function saveManpowerInputs() {
    try {
        localStorage.setItem(MANPOWER_INPUTS_KEY, JSON.stringify({
            demand: document.getElementById('manpowerDemandInput')?.value ?? '',
            standardTime: document.getElementById('manpowerStandardTimeInput')?.value ?? '',
            samUnit: _manpowerSamUnit,
            availableTime: document.getElementById('manpowerAvailableTimeInput')?.value ?? '',
            efficiency: document.getElementById('manpowerEfficiencyInput')?.value ?? '',
        }));
    } catch {
        // Storage may be unavailable in private browsing or when full.
    }
}

export function calculateManpowerUI() {
    const demand = parseNum(document.getElementById('manpowerDemandInput')?.value);
    const standardTimeValue = parseNum(document.getElementById('manpowerStandardTimeInput')?.value);
    const standardTimeMinutes = _manpowerSamUnit === 'sec' ? standardTimeValue / 60 : standardTimeValue;
    const availableTime = parseNum(document.getElementById('manpowerAvailableTimeInput')?.value);
    const efficiencyPercent = parseNum(document.getElementById('manpowerEfficiencyInput')?.value);
    const efficiency = efficiencyPercent / 100;
    const setFormulaValue = (id, value, symbol) => {
        const slot = document.getElementById(id);
        const node = document.createElementNS('http://www.w3.org/1998/Math/MathML', Number.isFinite(value) ? 'mn' : 'mi');
        node.textContent = Number.isFinite(value)
            ? value.toLocaleString(undefined, { maximumFractionDigits: 3 })
            : symbol;
        if (!Number.isFinite(value) && symbol.length > 1) node.setAttribute('mathvariant', 'italic');
        slot.replaceChildren(node);
    };
    setFormulaValue('manpowerFormulaDemand', demand, 'D');
    setFormulaValue('manpowerFormulaSam', standardTimeMinutes, 'ST');
    setFormulaValue('manpowerFormulaAvailableTime', availableTime, 'A');
    setFormulaValue('manpowerFormulaEfficiency', efficiency, 'Eff');
    const result = calcRequiredManpower(
        demand,
        standardTimeMinutes,
        availableTime,
        efficiency,
    );
    const resultIds = ['manpowerWorkContent', 'manpowerEffectiveTime', 'manpowerRequiredExact', 'manpowerHeadcount'];
    if (!result) {
        resultIds.forEach(id => {
            const output = document.getElementById(id);
            output.textContent = '—';
            output.classList.add('is-placeholder');
        });
        return;
    }
    const format = value => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    document.getElementById('manpowerWorkContent').textContent = format(result.workContent);
    document.getElementById('manpowerEffectiveTime').textContent = format(result.effectiveAvailableTime);
    document.getElementById('manpowerRequiredExact').textContent = format(result.required);
    document.getElementById('manpowerHeadcount').textContent = result.headcount.toLocaleString();
    resultIds.forEach(id => document.getElementById(id).classList.remove('is-placeholder'));
}

function _restoreLineBalanceInputs() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(LINE_BALANCE_INPUTS_KEY) || 'null');
    } catch {
        return;
    }
    if (!saved || typeof saved !== 'object') return;
    for (const [key, id] of Object.entries({
        totalCycleTime: 'lineBalanceTotalCycleTimeInput',
        operatorCount: 'lineBalanceOperatorCountInput',
        bottleneckCycleTime: 'lineBalanceBottleneckCycleTimeInput',
    })) {
        const input = document.getElementById(id);
        if (typeof saved[key] === 'string' && input) input.value = saved[key];
    }
}

export function saveLineBalanceInputs() {
    try {
        localStorage.setItem(LINE_BALANCE_INPUTS_KEY, JSON.stringify({
            totalCycleTime: document.getElementById('lineBalanceTotalCycleTimeInput')?.value ?? '',
            operatorCount: document.getElementById('lineBalanceOperatorCountInput')?.value ?? '',
            bottleneckCycleTime: document.getElementById('lineBalanceBottleneckCycleTimeInput')?.value ?? '',
        }));
    } catch {
        // Storage may be unavailable in private browsing or when full.
    }
}

export function calculateLineBalanceUI() {
    const totalCycleTime = parseNum(document.getElementById('lineBalanceTotalCycleTimeInput')?.value);
    const operatorCount = parseNum(document.getElementById('lineBalanceOperatorCountInput')?.value);
    const bottleneckCycleTime = parseNum(document.getElementById('lineBalanceBottleneckCycleTimeInput')?.value);
    const setFormulaValue = (id, value, symbol) => {
        const slot = document.getElementById(id);
        if (!slot) return;
        const node = document.createElementNS('http://www.w3.org/1998/Math/MathML', Number.isFinite(value) ? 'mn' : 'mi');
        node.textContent = Number.isFinite(value)
            ? value.toLocaleString(undefined, { maximumFractionDigits: 3 })
            : symbol;
        if (!Number.isFinite(value) && symbol.length > 1) node.setAttribute('mathvariant', 'italic');
        slot.replaceChildren(node);
    };
    setFormulaValue('lineBalanceFormulaCycleTime', totalCycleTime, 'ΣCT');
    setFormulaValue('lineBalanceFormulaOperators', operatorCount, 'N');
    setFormulaValue('lineBalanceFormulaBottleneck', bottleneckCycleTime, 'CTmax');
    const format = value => Number.isFinite(value)
        ? value.toLocaleString(undefined, { maximumFractionDigits: 3 })
        : '—';
    const explanationValues = [
        ['lineBalanceExplainCycleTime', totalCycleTime],
        ['lineBalanceExplainOperators', operatorCount],
        ['lineBalanceExplainBottleneck', bottleneckCycleTime],
    ];
    explanationValues.forEach(([id, value]) => {
        const element = document.getElementById(id);
        if (element) element.textContent = format(value);
    });
    const bottleneckCapacity = operatorCount * bottleneckCycleTime;
    const capacityOutput = document.getElementById('lineBalanceBottleneckCapacity');
    if (capacityOutput) {
        capacityOutput.textContent = `${format(operatorCount)} × ${format(bottleneckCycleTime)} = ${format(bottleneckCapacity)}`;
    }
    const rate = calcLineBalanceRate(
        totalCycleTime,
        operatorCount,
        bottleneckCycleTime,
    );
    const output = document.getElementById('lineBalanceRate');
    if (output) output.textContent = format(rate);
}

function _restoreLineEfficiencyInputs() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(LINE_EFFICIENCY_INPUTS_KEY) || 'null');
    } catch {
        return;
    }
    if (!saved || typeof saved !== 'object') return;
    for (const [key, id] of Object.entries({
        totalSmv: 'lineEfficiencyTotalSmvInput',
        operatorCount: 'lineEfficiencyOperatorCountInput',
        bottleneckCycleTime: 'lineEfficiencyBottleneckCycleTimeInput',
    })) {
        const input = document.getElementById(id);
        if (typeof saved[key] === 'string' && input) input.value = saved[key];
    }
}

export function saveLineEfficiencyInputs() {
    try {
        localStorage.setItem(LINE_EFFICIENCY_INPUTS_KEY, JSON.stringify({
            totalSmv: document.getElementById('lineEfficiencyTotalSmvInput')?.value ?? '',
            operatorCount: document.getElementById('lineEfficiencyOperatorCountInput')?.value ?? '',
            bottleneckCycleTime: document.getElementById('lineEfficiencyBottleneckCycleTimeInput')?.value ?? '',
        }));
    } catch {
        // Storage may be unavailable in private browsing or when full.
    }
}

export function calculateLineEfficiencyUI() {
    const totalSmv = parseNum(document.getElementById('lineEfficiencyTotalSmvInput')?.value);
    const operatorCount = parseNum(document.getElementById('lineEfficiencyOperatorCountInput')?.value);
    const bottleneckCycleTime = parseNum(document.getElementById('lineEfficiencyBottleneckCycleTimeInput')?.value);
    const setFormulaValue = (id, value, symbol) => {
        const slot = document.getElementById(id);
        if (!slot) return;
        const node = document.createElementNS('http://www.w3.org/1998/Math/MathML', Number.isFinite(value) ? 'mn' : 'mi');
        node.textContent = Number.isFinite(value)
            ? value.toLocaleString(undefined, { maximumFractionDigits: 3 })
            : symbol;
        if (!Number.isFinite(value) && symbol.length > 1) node.setAttribute('mathvariant', 'italic');
        slot.replaceChildren(node);
    };
    setFormulaValue('lineEfficiencyFormulaSmv', totalSmv, 'ΣSMV');
    setFormulaValue('lineEfficiencyFormulaOperators', operatorCount, 'N');
    setFormulaValue('lineEfficiencyFormulaBottleneck', bottleneckCycleTime, 'CTmax');
    const format = value => Number.isFinite(value)
        ? value.toLocaleString(undefined, { maximumFractionDigits: 3 })
        : '—';
    [
        ['lineEfficiencyExplainSmv', totalSmv],
        ['lineEfficiencyExplainOperators', operatorCount],
        ['lineEfficiencyExplainBottleneck', bottleneckCycleTime],
    ].forEach(([id, value]) => {
        const element = document.getElementById(id);
        if (element) element.textContent = format(value);
    });
    const capacity = operatorCount * bottleneckCycleTime;
    const capacityOutput = document.getElementById('lineEfficiencyBottleneckCapacity');
    if (capacityOutput) {
        capacityOutput.textContent = `${format(operatorCount)} × ${format(bottleneckCycleTime)} = ${format(capacity)}`;
    }
    const rate = calcLineBalanceRate(totalSmv, operatorCount, bottleneckCycleTime);
    const output = document.getElementById('lineEfficiencyRate');
    if (output) output.textContent = format(rate);
}

const REST_TIME_DEFAULT_SETTINGS = Object.freeze({ raPercent: '16', mdaPercent: '6', caPercent: '1', tmuFactor: '0.0005' });
const GSD_CARD_TARGET_EFFICIENCY = 80;
let _restTimeDisplayUnit = 'min';
let _gsdDisplayUnit = 'min';
let _gsdImported = null;
let _gsdDetailReturnFocus = null;
const REST_TIME_SETTING_IDS = Object.freeze({
    raPercent: 'restTimeRaInput',
    mdaPercent: 'restTimeMdaInput',
    caPercent: 'restTimeCaInput',
});
const REST_TIME_TMU_FACTOR_NAME = 'restTimeTmuFactor';

function _syncRestTimeDisplayUnits() {
    document.querySelectorAll('[data-action="rest-time-display-unit"]').forEach(button => {
        const selected = button.dataset.arg === _restTimeDisplayUnit;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-pressed', String(selected));
    });
}

function _syncGsdDisplayUnits() {
    document.querySelectorAll('[data-action="gsd-display-unit"]').forEach(button => {
        const selected = button.dataset.arg === _gsdDisplayUnit;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-pressed', String(selected));
    });
}

function _syncGsdTableHeaders() {
    const unit = _gsdDisplayUnit === 'sec' ? 'seconds' : 'minutes';
    const headers = {
        gsdBasicHeader: `rest_time_basic_${unit}`,
        gsdElementBasicHeader: `rest_time_basic_${unit}`,
        gsdElementDetailBasicHeader: `rest_time_basic_${unit}`,
        gsdPaHeader: `rest_time_pa_${unit}`,
        gsdDelayHeader: `rest_time_delay_${unit}`,
        gsdTotalHeader: `rest_time_total_${unit}`,
        gsdCHeader: `rest_time_c_${unit}`,
        gsdSmvHeader: `rest_time_smv_${unit}`,
    };
    for (const [id, key] of Object.entries(headers)) {
        const header = document.getElementById(id);
        if (!header) continue;
        header.dataset.key = key;
        header.textContent = t(key);
    }
}

function _syncRestTimeTableHeaders() {
    const unit = _restTimeDisplayUnit === 'sec' ? 'seconds' : 'minutes';
    const headers = {
        restTimeBasicHeader: `rest_time_basic_${unit}`,
        restTimePaHeader: `rest_time_pa_${unit}`,
        restTimeDelayHeader: `rest_time_delay_${unit}`,
        restTimeTotalHeader: `rest_time_total_${unit}`,
        restTimeCHeader: `rest_time_c_${unit}`,
        restTimeSmvHeader: `rest_time_smv_${unit}`,
    };
    for (const [id, key] of Object.entries(headers)) {
        const header = document.getElementById(id);
        if (!header) continue;
        const label = t(key);
        const unitStart = label.lastIndexOf(' (');
        if (unitStart < 0) {
            header.textContent = label;
        } else {
            const name = document.createElement('span');
            name.textContent = label.slice(0, unitStart);
            const unitLabel = document.createElement('span');
            unitLabel.className = 'rest-time-header-unit';
            unitLabel.textContent = label.slice(unitStart);
            header.replaceChildren(name, unitLabel);
        }
        header.setAttribute('aria-label', label);
    }
}

function _restoreRestTimeInputs() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(REST_TIME_INPUTS_KEY) || 'null');
    } catch {
        return;
    }
    if (!saved || typeof saved !== 'object') return;
    if (saved.displayUnit === 'min' || saved.displayUnit === 'sec') _restTimeDisplayUnit = saved.displayUnit;
    for (const [key, id] of Object.entries({
        manualTmu: 'restTimeManualTmu',
        machineTmu: 'restTimeMachineTmu',
        bundleTmu: 'restTimeBundleTmu',
        efficiency: 'restTimeEfficiencyInput',
        amv: 'restTimeAmvInput',
        ...REST_TIME_SETTING_IDS,
    })) {
        const input = document.getElementById(id);
        if ((typeof saved[key] === 'string' || typeof saved[key] === 'number') && input) input.value = String(saved[key]);
    }
    if (typeof saved.tmuFactor === 'string') {
        document.querySelectorAll(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]`).forEach(input => {
            input.checked = input.value === saved.tmuFactor;
        });
    }
    _syncRestTimeDisplayUnits();
}

export function saveRestTimeInputs() {
    try {
        localStorage.setItem(REST_TIME_INPUTS_KEY, JSON.stringify({
            manualTmu: document.getElementById('restTimeManualTmu')?.value ?? '',
            machineTmu: document.getElementById('restTimeMachineTmu')?.value ?? '',
            bundleTmu: document.getElementById('restTimeBundleTmu')?.value ?? '',
            efficiency: document.getElementById('restTimeEfficiencyInput')?.value ?? '',
            amv: document.getElementById('restTimeAmvInput')?.value ?? '',
            displayUnit: _restTimeDisplayUnit,
            ...Object.fromEntries(Object.entries(REST_TIME_SETTING_IDS).map(([key, id]) => [
                key, document.getElementById(id)?.value ?? REST_TIME_DEFAULT_SETTINGS[key],
            ])),
            tmuFactor: document.querySelector(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]:checked`)?.value ?? REST_TIME_DEFAULT_SETTINGS.tmuFactor,
        }));
    } catch {
        // Storage may be unavailable in private browsing or when full.
    }
}

export function calculateRestTimeUI() {
    _syncRestTimeTableHeaders();
    const breakdown = calcRestTimeBreakdown({
        manualTmu: parseNum(document.getElementById('restTimeManualTmu')?.value),
        machineTmu: parseNum(document.getElementById('restTimeMachineTmu')?.value),
        bundleTmu: parseNum(document.getElementById('restTimeBundleTmu')?.value),
        raPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.raPercent)?.value),
        mdaPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.mdaPercent)?.value),
        caPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.caPercent)?.value),
        tmuFactor: parseNum(document.querySelector(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]:checked`)?.value),
    });
    const formatFixed = value => {
        const converted = convertRestTimeMinutes(value, _restTimeDisplayUnit);
        return Number.isFinite(converted) ? converted.toFixed(_restTimeDisplayUnit === 'sec' ? 2 : 4) : '—';
    };
    const setOutput = (id, value) => {
        const output = document.getElementById(id);
        if (output) output.textContent = value;
    };
    for (const key of ['manual', 'machine', 'bundle']) {
        const row = breakdown?.rows[key];
        const prefix = `restTime${key[0].toUpperCase()}${key.slice(1)}`;
        setOutput(`${prefix}Basic`, formatFixed(row?.basicMinutes));
        setOutput(`${prefix}Pa`, formatFixed(row?.paMinutes));
        setOutput(`${prefix}Delay`, key === 'machine' ? formatFixed(row?.delayMinutes) : t('rest_time_not_applicable'));
        setOutput(`${prefix}Total`, formatFixed(row?.totalMinutes));
        setOutput(`${prefix}C`, formatFixed(row?.cMinutes));
    }
    const totals = breakdown?.totals;
    setOutput('restTimeTotalTmu', Number.isFinite(totals?.tmu) ? totals.tmu.toFixed(1) : '—');
    setOutput('restTimeTotalBasic', formatFixed(totals?.basicMinutes));
    setOutput('restTimeTotalPa', formatFixed(totals?.paMinutes));
    setOutput('restTimeTotalDelay', formatFixed(totals?.delayMinutes));
    setOutput('restTimeTotalMinutes', formatFixed(totals?.totalMinutes));
    setOutput('restTimeTotalC', formatFixed(totals?.cMinutes));
    setOutput('restTimeSmv', formatFixed(totals?.smvMinutes));

    const result = totals ? calcRestTime(
        totals.smvMinutes,
        parseNum(document.getElementById('restTimeEfficiencyInput')?.value),
        parseNum(document.getElementById('restTimeAmvInput')?.value),
    ) : null;
    const valueIds = ['restTimePerHour', 'restTimeForecast', 'restTimeForecastSeconds', 'restTimeForecast1h', 'restTimeForecast1hSeconds', 'restTimeProductionPerHour',
        'restTimeActualEffOutput', 'restTimeActualPerHour', 'restTimeStandardPerHour', 'restTimeTarget8h', 'restTimeActual8h'];
    const bar = document.getElementById('restTimeBar');
    const status = document.getElementById('restTimeStatus');
    if (!result) {
        valueIds.forEach(id => { document.getElementById(id).textContent = '—'; });
        ['restTimeActualPerHourMetric', 'restTimeActual8hMetric', 'restTimeForecastMetric', 'restTimeForecast1hMetric']
            .forEach(id => document.getElementById(id)?.removeAttribute('data-status'));
        if (bar) {
            bar.style.setProperty('--rest-production-width', '0%');
            bar.style.setProperty('--rest-break-width', '0%');
        }
        if (status) status.textContent = '';
        return;
    }
    const format = value => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    document.getElementById('restTimePerHour').textContent = format(result.restMinutesPerHour);
    const setForecastDuration = (minuteId, secondId, totalMinutes) => {
        const duration = splitMinutesAndSeconds(totalMinutes);
        document.getElementById(minuteId).textContent = format(duration.minutes);
        document.getElementById(secondId).textContent = format(duration.seconds);
    };
    setForecastDuration('restTimeForecast', 'restTimeForecastSeconds', result.restMinutesForForecast);
    setForecastDuration('restTimeForecast1h', 'restTimeForecast1hSeconds', result.restMinutesPerHour);
    document.getElementById('restTimeActualEffOutput').value = format(result.actualEfficiencyPercent);
    document.getElementById('restTimeProductionPerHour').textContent = format(result.productionMinutesPerHour);
    document.getElementById('restTimeActualPerHour').textContent = format(result.actualPerHour);
    document.getElementById('restTimeStandardPerHour').textContent = format(result.standardPerHour);
    document.getElementById('restTimeTarget8h').textContent = format(result.targetPiecesForForecast);
    document.getElementById('restTimeActual8h').textContent = format(result.actualPiecesForForecast);
    document.getElementById('restTimeActualPerHourMetric').dataset.status =
        result.targetMet ? 'ok' : 'bad';
    document.getElementById('restTimeActual8hMetric').dataset.status =
        result.target8hMet ? 'ok' : 'bad';
    document.getElementById('restTimeForecastMetric').dataset.status =
        result.restMinutesForForecast > 0 ? 'ok' : 'bad';
    document.getElementById('restTimeForecast1hMetric').dataset.status =
        result.restMinutesPerHour > 0 ? 'ok' : 'bad';
    if (bar) {
        bar.style.setProperty('--rest-production-width', `${result.productionMinutesPerHour / 60 * 100}%`);
        bar.style.setProperty('--rest-break-width', `${result.restMinutesPerHour / 60 * 100}%`);
    }
    if (status) {
        status.dataset.status = result.targetMet ? 'ok' : 'warn';
        status.textContent = t(result.targetMet ? 'rest_time_target_met' : 'rest_time_target_short');
    }
}

function _renderGsdMetadata(metadata) {
    const container = document.getElementById('gsdMetadata');
    if (!container) return;

    const fields = [
        ['gsdCode', 'gsd_meta_code'],
        ['mc', 'gsd_meta_mc'],
        ['rpm', 'gsd_meta_rpm'],
        ['stitch', 'gsd_meta_stitch'],
    ];
    const items = [];
    for (const [field, labelKey] of fields) {
        const value = metadata?.[field];
        if (typeof value !== 'string' || value.trim() === '') continue;

        const item = document.createElement('span');
        item.className = 'gsd-metadata-item';
        const label = document.createElement('span');
        label.className = 'lang-text';
        label.dataset.key = labelKey;
        label.textContent = t(labelKey);
        const detail = document.createElement('strong');
        detail.textContent = value;
        item.append(label, document.createTextNode(': '), detail);
        items.push(item);
    }
    container.replaceChildren(...items);
    container.hidden = items.length === 0;
}

export function calculateGsdElementUI() {
    _syncGsdTableHeaders();
    const tmuFactor = parseNum(document.querySelector(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]:checked`)?.value);
    const compareEnabled = Boolean(_gsdImported && document.getElementById('gsdCompareFactorToggle')?.checked);
    const alternateFactor = tmuFactor === 0.0005 ? 0.0006 : 0.0005;
    const breakdownInputs = _gsdImported ? {
        ..._gsdImported.summary,
        raPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.raPercent)?.value),
        mdaPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.mdaPercent)?.value),
        caPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.caPercent)?.value),
    } : null;
    const breakdown = breakdownInputs ? calcRestTimeBreakdown({ ...breakdownInputs, tmuFactor }) : null;
    const comparisonBreakdown = compareEnabled
        ? calcRestTimeBreakdown({ ...breakdownInputs, tmuFactor: alternateFactor })
        : null;
    document.getElementById('gsdElementPanel')?.classList.toggle('gsd-compare-active', compareEnabled);
    const fixed = value => {
        const converted = convertRestTimeMinutes(value, _gsdDisplayUnit);
        return Number.isFinite(converted) ? converted.toFixed(_gsdDisplayUnit === 'sec' ? 2 : 4) : '—';
    };
    const deltaMinutes = (current, alternate) => {
        if (!compareEnabled || !Number.isFinite(current) || !Number.isFinite(alternate)) return null;
        return convertRestTimeMinutes(alternate - current, _gsdDisplayUnit);
    };
    const renderValue = (element, value, delta = null, precision = 4, suffix = '') => {
        if (!element) return;
        element.textContent = value;
        if (!compareEnabled || !Number.isFinite(delta)) return;
        const roundedDelta = Number(delta.toFixed(precision));
        if (roundedDelta === 0) return;
        const marker = document.createElement('span');
        marker.className = 'gsd-value-delta';
        marker.dataset.trend = roundedDelta > 0 ? 'up' : 'down';
        marker.textContent = `${roundedDelta > 0 ? '▲ +' : '▼ −'}${Math.abs(roundedDelta).toFixed(precision)}${suffix}`;
        element.append(marker);
    };
    const output = (id, value, delta = null, precision = 4, suffix = '') => {
        renderValue(document.getElementById(id), value, delta, precision, suffix);
    };

    for (const key of ['manual', 'machine', 'bundle']) {
        const row = breakdown?.rows[key];
        const comparisonRow = comparisonBreakdown?.rows[key];
        const prefix = `gsd${key[0].toUpperCase()}${key.slice(1)}`;
        const source = _gsdImported?.summary[`${key}Tmu`];
        output(`${prefix}Tmu`, Number.isFinite(source) ? source.toFixed(1) : '—');
        output(`${prefix}Basic`, fixed(row?.basicMinutes), deltaMinutes(row?.basicMinutes, comparisonRow?.basicMinutes));
        output(`${prefix}Pa`, fixed(row?.paMinutes), deltaMinutes(row?.paMinutes, comparisonRow?.paMinutes));
        output(`${prefix}Delay`, key === 'machine' ? fixed(row?.delayMinutes) : t('rest_time_not_applicable'),
            key === 'machine' ? deltaMinutes(row?.delayMinutes, comparisonRow?.delayMinutes) : null);
        output(`${prefix}Total`, fixed(row?.totalMinutes), deltaMinutes(row?.totalMinutes, comparisonRow?.totalMinutes));
        output(`${prefix}C`, fixed(row?.cMinutes), deltaMinutes(row?.cMinutes, comparisonRow?.cMinutes));
    }
    const totals = breakdown?.totals;
    const comparisonTotals = comparisonBreakdown?.totals;
    output('gsdTotalTmu', Number.isFinite(totals?.tmu) ? totals.tmu.toFixed(1) : '—');
    output('gsdTotalBasic', fixed(totals?.basicMinutes), deltaMinutes(totals?.basicMinutes, comparisonTotals?.basicMinutes));
    output('gsdTotalPa', fixed(totals?.paMinutes), deltaMinutes(totals?.paMinutes, comparisonTotals?.paMinutes));
    output('gsdTotalDelay', fixed(totals?.delayMinutes), deltaMinutes(totals?.delayMinutes, comparisonTotals?.delayMinutes));
    output('gsdTotalMinutes', fixed(totals?.totalMinutes), deltaMinutes(totals?.totalMinutes, comparisonTotals?.totalMinutes));
    output('gsdTotalC', fixed(totals?.cMinutes), deltaMinutes(totals?.cMinutes, comparisonTotals?.cMinutes));
    output('gsdSmv', fixed(totals?.smvMinutes), deltaMinutes(totals?.smvMinutes, comparisonTotals?.smvMinutes));

    const smvMinutes = totals?.smvMinutes;
    const comparisonSmvMinutes = comparisonTotals?.smvMinutes;
    const output100 = Number.isFinite(smvMinutes) && smvMinutes > 0 ? 60 / smvMinutes : null;
    const comparisonOutput100 = Number.isFinite(comparisonSmvMinutes) && comparisonSmvMinutes > 0
        ? 60 / comparisonSmvMinutes : null;
    const allowedTarget = Number.isFinite(smvMinutes) && smvMinutes > 0
        ? smvMinutes / (GSD_CARD_TARGET_EFFICIENCY / 100)
        : null;
    const comparisonAllowedTarget = Number.isFinite(comparisonSmvMinutes) && comparisonSmvMinutes > 0
        ? comparisonSmvMinutes / (GSD_CARD_TARGET_EFFICIENCY / 100)
        : null;
    const outputTarget = allowedTarget > 0 ? 60 / allowedTarget : null;
    const comparisonOutputTarget = comparisonAllowedTarget > 0 ? 60 / comparisonAllowedTarget : null;
    output('gsdCardEfficiencyTarget', `${GSD_CARD_TARGET_EFFICIENCY}%`);
    output('gsdCardAllowed100', fixed(smvMinutes), deltaMinutes(smvMinutes, comparisonSmvMinutes));
    output('gsdCardAllowedTarget', fixed(allowedTarget), deltaMinutes(allowedTarget, comparisonAllowedTarget));
    output('gsdCardOutput100', Number.isFinite(output100) ? output100.toFixed(2) : '—',
        Number.isFinite(output100) && Number.isFinite(comparisonOutput100) ? comparisonOutput100 - output100 : null, 2);
    output('gsdCardOutputTarget', Number.isFinite(outputTarget) ? outputTarget.toFixed(2) : '—',
        Number.isFinite(outputTarget) && Number.isFinite(comparisonOutputTarget) ? comparisonOutputTarget - outputTarget : null, 2);

    const humanBasic = (breakdown?.rows.manual?.basicMinutes ?? 0) + (breakdown?.rows.bundle?.basicMinutes ?? 0);
    const machineBasic = breakdown?.rows.machine?.basicMinutes ?? 0;
    const totalBasic = breakdown?.totals?.basicMinutes ?? 0;
    const humanPercent = totalBasic > 0 ? humanBasic / totalBasic * 100 : null;
    const machinePercent = totalBasic > 0 ? machineBasic / totalBasic * 100 : null;
    output('gsdHumanTime', Number.isFinite(humanPercent) ? `${humanPercent.toFixed(2)}%` : '—');
    output('gsdMachineTime', Number.isFinite(machinePercent) ? `${machinePercent.toFixed(2)}%` : '—');
    document.querySelectorAll('[data-gsd-basic-index]').forEach(element => {
        const source = _gsdImported?.elements[Number(element.dataset.gsdBasicIndex)];
        const basicMinutes = gsdBasicMinutes(source, tmuFactor);
        const comparisonBasicMinutes = compareEnabled ? gsdBasicMinutes(source, alternateFactor) : null;
        renderValue(element, fixed(basicMinutes), deltaMinutes(basicMinutes, comparisonBasicMinutes));
    });
    const elementTotals = _gsdImported?.elements.reduce((sum, element) => ({
        tmu: sum.tmu + (Number.isFinite(element.totalTmu) ? element.totalTmu : 0),
        basic: sum.basic + (gsdBasicMinutes(element, tmuFactor) ?? 0),
    }), { tmu: 0, basic: 0 });
    const comparisonElementBasic = compareEnabled ? _gsdImported.elements.reduce((sum, element) => (
        sum + (gsdBasicMinutes(element, alternateFactor) ?? 0)
    ), 0) : null;
    output('gsdElementsTotalTmu', Number.isFinite(elementTotals?.tmu) ? elementTotals.tmu.toFixed(1) : '—');
    output('gsdElementsTotalBasic', fixed(elementTotals?.basic), deltaMinutes(elementTotals?.basic, comparisonElementBasic));
}

export function exportGsdCsv() {
    if (!_gsdImported) return;

    const tmuFactor = parseNum(document.querySelector(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]:checked`)?.value);
    const breakdown = calcRestTimeBreakdown({
        ..._gsdImported.summary,
        raPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.raPercent)?.value),
        mdaPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.mdaPercent)?.value),
        caPercent: parseNum(document.getElementById(REST_TIME_SETTING_IDS.caPercent)?.value),
        tmuFactor,
    });
    const unitLabel = _gsdDisplayUnit === 'sec' ? 'sec' : 'min';
    const displayValue = value => {
        const converted = convertRestTimeMinutes(value, _gsdDisplayUnit);
        return Number.isFinite(converted) ? converted.toFixed(_gsdDisplayUnit === 'sec' ? 2 : 4) : '';
    };
    const rows = [
        ['GSD Element Export'],
        ['GSD Code', _gsdImported.metadata.gsdCode],
        ['MC', _gsdImported.metadata.mc],
        ['RPM', _gsdImported.metadata.rpm],
        ['Stitch', _gsdImported.metadata.stitch],
        ['Display unit', unitLabel],
        [],
        ['Component Breakdown'],
        ['Component', 'TMU', `Basic (${unitLabel})`, `PA (${unitLabel})`, `Delay (${unitLabel})`,
            `Total (${unitLabel})`, `C (${unitLabel})`, `SMV (${unitLabel})`],
    ];
    for (const key of ['manual', 'machine', 'bundle']) {
        const row = breakdown?.rows[key];
        const source = _gsdImported.summary[`${key}Tmu`];
        rows.push([
            key[0].toUpperCase() + key.slice(1),
            Number.isFinite(source) ? source : '',
            displayValue(row?.basicMinutes),
            displayValue(row?.paMinutes),
            key === 'machine' ? displayValue(row?.delayMinutes) : 'N/A',
            displayValue(row?.totalMinutes),
            displayValue(row?.cMinutes),
            '',
        ]);
    }
    const totals = breakdown?.totals;
    rows.push([
        'Totals',
        Number.isFinite(totals?.tmu) ? totals.tmu : '',
        displayValue(totals?.basicMinutes),
        displayValue(totals?.paMinutes),
        displayValue(totals?.delayMinutes),
        displayValue(totals?.totalMinutes),
        displayValue(totals?.cMinutes),
        displayValue(totals?.smvMinutes),
    ]);

    const smvMinutes = totals?.smvMinutes;
    const targetEfficiency = GSD_CARD_TARGET_EFFICIENCY;
    const allowedTarget = Number.isFinite(smvMinutes) && smvMinutes > 0
        ? smvMinutes / (targetEfficiency / 100)
        : null;
    const humanBasic = (breakdown?.rows.manual?.basicMinutes ?? 0) + (breakdown?.rows.bundle?.basicMinutes ?? 0);
    const machineBasic = breakdown?.rows.machine?.basicMinutes ?? 0;
    const totalBasic = totals?.basicMinutes ?? 0;
    rows.push(
        [],
        ['Capacity and Engineering'],
        ['Metric', 'Efficiency (%)', `Allowed Time (${unitLabel})`, 'Output/hr'],
        ['Capacity', 100, displayValue(smvMinutes), Number.isFinite(smvMinutes) && smvMinutes > 0 ? (60 / smvMinutes).toFixed(2) : ''],
        ['Capacity', targetEfficiency, displayValue(allowedTarget), allowedTarget > 0 ? (60 / allowedTarget).toFixed(2) : ''],
        ['Human Time', '', totalBasic > 0 ? `${(humanBasic / totalBasic * 100).toFixed(2)}%` : '', ''],
        ['Machine Time', '', totalBasic > 0 ? `${(machineBasic / totalBasic * 100).toFixed(2)}%` : '', ''],
        [],
        ['Elements'],
        ['#', 'Type', 'Code', 'Title', 'Description', 'Frequency', 'Total TMU', `Basic (${unitLabel})`],
    );
    for (const element of _gsdImported.elements) {
        rows.push([
            element.number,
            element.type,
            element.code,
            element.title,
            element.description,
            Number.isFinite(element.frequency) ? element.frequency : '',
            Number.isFinite(element.totalTmu) ? element.totalTmu : '',
            displayValue(gsdBasicMinutes(element, tmuFactor)),
        ]);
    }

    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    const fileStamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const code = _gsdImported.metadata.gsdCode?.replace(/[^a-zA-Z0-9_-]/g, '') || 'report';
    const blob = new Blob([csvBuild(rows)], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `GSD-${code}-${fileStamp}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(() => URL.revokeObjectURL(url), 0);
    gaTrack('gsd_export_csv', { elements: _gsdImported.elements.length, unit: unitLabel });
    showToast(t('gsd_export_success'));
}

export function exportGsdPdf() {
    if (!_gsdImported || document.body.classList.contains('gsd-print-mode')) return;

    const summary = document.querySelector('.gsd-element-summary-wrap')?.cloneNode(true);
    const opportunity = document.querySelector('.gsd-opportunity-panel')?.cloneNode(true);
    const elementTable = document.querySelector('.gsd-element-list-table')?.cloneNode(true);
    if (!summary || !opportunity || !elementTable) {
        throw new Error('GSD PDF report is missing required content.');
    }

    for (const clone of [summary, opportunity, elementTable]) {
        clone.removeAttribute('hidden');
        clone.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
    }
    elementTable.querySelectorAll('button').forEach(button => {
        const label = document.createElement('span');
        label.textContent = button.textContent;
        button.replaceWith(label);
    });

    const report = document.createElement('main');
    report.className = 'gsd-print-report';
    const header = document.createElement('header');
    header.className = 'gsd-print-header';
    const title = document.createElement('h1');
    title.textContent = t('gsd_element_title');
    const generated = document.createElement('p');
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    generated.textContent = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}, ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    header.append(title, generated);

    const metadata = document.getElementById('gsdMetadata')?.cloneNode(true);
    if (metadata) {
        metadata.removeAttribute('id');
        metadata.hidden = false;
        metadata.classList.add('gsd-print-metadata');
        metadata.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
        header.append(metadata);
    }
    report.append(header);

    const addSection = (headingKey, content) => {
        const section = document.createElement('section');
        section.className = 'gsd-print-section';
        const heading = document.createElement('h2');
        heading.textContent = t(headingKey);
        section.append(heading, content);
        report.append(section);
    };
    addSection('rest_time_component', summary);
    addSection('gsd_engineering_opportunity', opportunity);
    addSection('gsd_elements_toggle', elementTable);
    document.body.append(report);
    document.body.classList.add('gsd-print-mode');

    const originalTitle = document.title;
    const code = _gsdImported.metadata.gsdCode?.replace(/[^a-zA-Z0-9_-]/g, '') || 'report';
    document.title = `GSD-${code}-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const cleanup = () => {
        document.body.classList.remove('gsd-print-mode');
        report.remove();
        document.title = originalTitle;
        window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup, { once: true });
    gaTrack('gsd_export_pdf', { elements: _gsdImported.elements.length, unit: _gsdDisplayUnit });
    try {
        window.print();
    } catch (error) {
        cleanup();
        throw error;
    }
}

export async function importGsdCsv(file) {
    const message = document.getElementById('gsdImportMessage');
    const details = document.getElementById('gsdElementsDetails');
    const body = document.getElementById('gsdElementsBody');
    const count = document.getElementById('gsdElementCount');
    const exportButton = document.getElementById('gsdExportCsvButton');
    const exportPdfButton = document.getElementById('gsdExportPdfButton');
    if (!file) return;
    try {
        const imported = parseGsdCsv(await file.text());
        _gsdImported = imported;
        const opportunityPanel = document.querySelector('.gsd-opportunity-panel');
        if (opportunityPanel) opportunityPanel.hidden = false;
        if (exportButton) exportButton.hidden = false;
        if (exportPdfButton) exportPdfButton.hidden = false;
        if (message) {
            message.hidden = true;
            message.textContent = '';
            message.removeAttribute('data-key');
        }
        _renderGsdMetadata(imported.metadata);
        if (count) count.textContent = ` · ${imported.elements.length}`;
        if (body) {
            body.replaceChildren(...imported.elements.map((element, index) => {
                const row = document.createElement('tr');
                const values = [element.number, element.type, element.code, element.title,
                    Number.isFinite(element.frequency) ? element.frequency : '—',
                    Number.isFinite(element.totalTmu) ? element.totalTmu.toFixed(1) : '—'];
                for (const [columnIndex, value] of values.entries()) {
                    const cell = document.createElement('td');
                    if (columnIndex === 3) {
                        const trigger = document.createElement('button');
                        trigger.type = 'button';
                        trigger.className = 'gsd-element-cell-trigger';
                        trigger.dataset.action = 'gsd-element-detail';
                        trigger.dataset.arg = String(index);
                        trigger.textContent = String(value || '—');
                        trigger.title = String(value || '—');
                        cell.append(trigger);
                    } else {
                        cell.textContent = String(value ?? '');
                    }
                    row.append(cell);
                }
                const basicCell = document.createElement('td');
                const basicOutput = document.createElement('output');
                basicOutput.dataset.gsdBasicIndex = String(index);
                basicCell.append(basicOutput);
                row.append(basicCell);
                return row;
            }));
        }
        if (details) details.hidden = false;
        calculateGsdElementUI();
    } catch {
        _gsdImported = null;
        const opportunityPanel = document.querySelector('.gsd-opportunity-panel');
        if (opportunityPanel) opportunityPanel.hidden = true;
        if (exportButton) exportButton.hidden = true;
        if (exportPdfButton) exportPdfButton.hidden = true;
        if (message) {
            message.hidden = false;
            message.dataset.key = 'gsd_import_invalid';
            message.textContent = t('gsd_import_invalid');
        }
        _renderGsdMetadata(null);
        if (count) count.textContent = '';
        if (body) body.replaceChildren();
        if (details) details.hidden = true;
        calculateGsdElementUI();
    }
}

export function openGsdElementTool() {
    if (document.getElementById('toolsModal')?.style.display === 'none') openToolsModal();
    _restoreRestTimeInputs();
    _setToolsPage('gsd-element');
    _syncGsdDisplayUnits();
    calculateGsdElementUI();
}

export function setGsdDisplayUnit(unit) {
    if (unit !== 'min' && unit !== 'sec') return;
    _gsdDisplayUnit = unit;
    _syncGsdDisplayUnits();
    calculateGsdElementUI();
}

export function openGsdElementDetail(index) {
    const element = _gsdImported?.elements[Number(index)];
    if (!element) return;
    _gsdDetailReturnFocus = document.activeElement;
    const setText = (id, value) => {
        const node = document.getElementById(id);
        if (node) node.textContent = value;
    };
    const tmuFactor = parseNum(document.querySelector(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]:checked`)?.value);
    const basicMinutes = gsdBasicMinutes(element, tmuFactor);
    setText('gsdElementDetailMeta', `#${element.number} · ${element.type}${element.code ? ` · ${element.code}` : ''}`);
    setText('gsdElementDetailName', element.title || '—');
    setText('gsdElementDetailDescription', element.description || '—');
    setText('gsdElementDetailFrequency', Number.isFinite(element.frequency) ? String(element.frequency) : '—');
    setText('gsdElementDetailTmu', Number.isFinite(element.totalTmu) ? element.totalTmu.toFixed(1) : '—');
    const displayedBasic = convertRestTimeMinutes(basicMinutes, _gsdDisplayUnit);
    setText('gsdElementDetailBasic', Number.isFinite(displayedBasic)
        ? displayedBasic.toFixed(_gsdDisplayUnit === 'sec' ? 2 : 4) : '—');
    const modal = document.getElementById('gsdElementDetailModal');
    if (modal) modal.style.display = 'flex';
    modal?.querySelector('[data-action="gsd-element-detail-close"]')?.focus({ preventScroll: true });
}

export function closeGsdElementDetail() {
    const modal = document.getElementById('gsdElementDetailModal');
    if (modal) modal.style.display = 'none';
    if (_gsdDetailReturnFocus instanceof HTMLElement && _gsdDetailReturnFocus.isConnected) {
        _gsdDetailReturnFocus.focus({ preventScroll: true });
    }
    _gsdDetailReturnFocus = null;
}

export function openRestTimeTool() {
    if (document.getElementById('toolsModal')?.style.display === 'none') openToolsModal();
    _restoreRestTimeInputs();
    _setToolsPage('rest-time');
    calculateRestTimeUI();
}

export function setRestTimeDisplayUnit(unit) {
    if (unit !== 'min' && unit !== 'sec') return;
    _restTimeDisplayUnit = unit;
    _syncRestTimeDisplayUnits();
    calculateRestTimeUI();
    saveRestTimeInputs();
}

export function openRestTimeConfig() {
    const dialog = document.getElementById('restTimeConfig');
    if (!dialog) return;
    dialog.style.display = 'flex';
    dialog.querySelector('[data-action="rest-time-config-close"]')?.focus({ preventScroll: true });
}

export function closeRestTimeConfig() {
    const dialog = document.getElementById('restTimeConfig');
    if (dialog) dialog.style.display = 'none';
    document.querySelector('[data-action="rest-time-config-open"]')?.focus({ preventScroll: true });
}

export function clearRestTimeData() {
    showConfirm(t('rest_time_clear_title'), t('rest_time_clear_confirm'), () => {
        document.getElementById('restTimeManualTmu').value = '';
        document.getElementById('restTimeMachineTmu').value = '';
        document.getElementById('restTimeBundleTmu').value = '100';
        document.getElementById('restTimeEfficiencyInput').value = '80';
        document.getElementById('restTimeAmvInput').value = '';
        _restTimeDisplayUnit = 'min';
        _syncRestTimeDisplayUnits();
        for (const [key, id] of Object.entries(REST_TIME_SETTING_IDS)) {
            document.getElementById(id).value = REST_TIME_DEFAULT_SETTINGS[key];
        }
        document.querySelectorAll(`input[name="${REST_TIME_TMU_FACTOR_NAME}"]`).forEach(input => {
            input.checked = input.value === REST_TIME_DEFAULT_SETTINGS.tmuFactor;
        });
        try { localStorage.removeItem(REST_TIME_INPUTS_KEY); } catch {}
        calculateRestTimeUI();
    });
}

export function setManpowerSamUnit(unit) {
    if (unit !== 'min' && unit !== 'sec') return;
    if (unit !== _manpowerSamUnit) {
        const input = document.getElementById('manpowerStandardTimeInput');
        const raw = parseNum(input?.value);
        if (input && Number.isFinite(raw)) {
            input.value = trimNum(unit === 'sec' ? raw * 60 : raw / 60);
        }
    }
    _manpowerSamUnit = unit;
    document.querySelectorAll('[data-action="manpower-sam-unit"]').forEach(button => {
        button.classList.toggle('active', button.dataset.arg === unit);
    });
    saveManpowerInputs();
    calculateManpowerUI();
}

function _setToolsPage(page) {
    const showCapacity = page === 'capacity';
    const showManpower = page === 'manpower';
    const showRestTime = page === 'rest-time';
    const showGsdElement = page === 'gsd-element';
    const showLineBalance = page === 'line-balance';
    const showLineEfficiency = page === 'line-efficiency';
    const capacityPanel = document.getElementById('dailyCapacityPanel');
    const manpowerPanel = document.getElementById('manpowerPanel');
    const restTimePanel = document.getElementById('restTimePanel');
    const gsdElementPanel = document.getElementById('gsdElementPanel');
    const lineBalancePanel = document.getElementById('lineBalancePanel');
    const lineEfficiencyPanel = document.getElementById('lineEfficiencyPanel');
    if (!showCapacity && capacityPanel?.style.display !== 'none') saveDailyCapacityInputs();
    if (!showManpower && manpowerPanel?.style.display !== 'none') saveManpowerInputs();
    if (!showRestTime && !showGsdElement && (restTimePanel?.style.display !== 'none' || gsdElementPanel?.style.display !== 'none')) saveRestTimeInputs();
    if (!showLineBalance && lineBalancePanel?.style.display !== 'none') saveLineBalanceInputs();
    if (!showLineEfficiency && lineEfficiencyPanel?.style.display !== 'none') saveLineEfficiencyInputs();
    if (!showCapacity) closeDailyCapacityTimeMenu();
    if (!showCapacity) closeDailyCapacityRandomModal(false);
    const menuPanel = document.getElementById('toolsMenuPanel');
    const title = document.getElementById('toolsPageTitle');
    const clock = document.getElementById('dailyCapacityClock');
    const clockGroup = document.getElementById('dailyCapacityClockGroup');
    const footerActions = document.getElementById('dailyCapacityFooterActions');
    const manpowerClearButton = document.getElementById('manpowerClearButton');
    const lineBalanceClearButton = document.getElementById('lineBalanceClearButton');
    const lineEfficiencyClearButton = document.getElementById('lineEfficiencyClearButton');
    if (menuPanel) menuPanel.style.display = showCapacity || showManpower || showRestTime || showGsdElement || showLineBalance || showLineEfficiency ? 'none' : 'grid';
    if (capacityPanel) capacityPanel.style.display = showCapacity ? '' : 'none';
    if (manpowerPanel) manpowerPanel.style.display = showManpower ? '' : 'none';
    if (restTimePanel) restTimePanel.style.display = showRestTime ? '' : 'none';
    if (gsdElementPanel) gsdElementPanel.style.display = showGsdElement ? '' : 'none';
    if (lineBalancePanel) lineBalancePanel.style.display = showLineBalance ? '' : 'none';
    if (lineEfficiencyPanel) lineEfficiencyPanel.style.display = showLineEfficiency ? '' : 'none';
    if (clock) {
        clock.setAttribute('aria-hidden', showCapacity ? 'false' : 'true');
    }
    if (clockGroup) clockGroup.style.visibility = showCapacity ? 'visible' : 'hidden';
    if (footerActions) footerActions.style.display = showCapacity || showManpower || showRestTime || showLineBalance || showLineEfficiency ? 'flex' : 'none';
    if (manpowerClearButton) manpowerClearButton.style.display = showManpower ? '' : 'none';
    const restTimeClearButton = document.getElementById('restTimeClearButton');
    if (restTimeClearButton) restTimeClearButton.style.display = showRestTime ? '' : 'none';
    if (lineBalanceClearButton) lineBalanceClearButton.style.display = showLineBalance ? '' : 'none';
    if (lineEfficiencyClearButton) lineEfficiencyClearButton.style.display = showLineEfficiency ? '' : 'none';
    footerActions?.querySelector('[data-action="daily-capacity-clear"]')?.style.setProperty('display', showCapacity ? '' : 'none');
    if (title) {
        title.dataset.key = showCapacity ? 'daily_capacity_title' : showManpower ? 'manpower_title'
            : showRestTime ? 'rest_time_title' : showGsdElement ? 'gsd_element_title' : showLineBalance ? 'line_balance_title'
                : showLineEfficiency ? 'line_efficiency_title' : 'tools_title';
        title.textContent = t(title.dataset.key);
    }
    if (showCapacity) {
        _updateDailyCapacityClock();
        if (_dailyCapacityClockTimer === null) {
            _dailyCapacityClockTimer = setInterval(_updateDailyCapacityClock, 1000);
        }
    } else if (_dailyCapacityClockTimer !== null) {
        clearInterval(_dailyCapacityClockTimer);
        _dailyCapacityClockTimer = null;
    }
}

export function openToolsModal() {
    const modal = document.getElementById('toolsModal');
    if (!modal) return;
    _toolsReturnFocus = document.activeElement;
    _setToolsPage('menu');
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    modal.querySelector('.tools-card')?.focus({ preventScroll: true });
}

export function closeToolsModal() {
    const modal = document.getElementById('toolsModal');
    if (document.getElementById('dailyCapacityPanel')?.style.display !== 'none') saveDailyCapacityInputs();
    if (document.getElementById('manpowerPanel')?.style.display !== 'none') saveManpowerInputs();
    if (document.getElementById('restTimePanel')?.style.display !== 'none') saveRestTimeInputs();
    if (document.getElementById('gsdElementPanel')?.style.display !== 'none') saveRestTimeInputs();
    if (document.getElementById('lineBalancePanel')?.style.display !== 'none') saveLineBalanceInputs();
    if (document.getElementById('lineEfficiencyPanel')?.style.display !== 'none') saveLineEfficiencyInputs();
    closeDailyCapacityRandomModal(false);
    if (modal) modal.style.display = 'none';
    document.getElementById('dailyCapacityConfig').style.display = 'none';
    if (_dailyCapacityClockTimer !== null) {
        clearInterval(_dailyCapacityClockTimer);
        _dailyCapacityClockTimer = null;
    }
    document.body.style.overflow = '';
    if (_toolsReturnFocus instanceof HTMLElement && _toolsReturnFocus.isConnected) {
        _toolsReturnFocus.focus({ preventScroll: true });
    }
    _toolsReturnFocus = null;
}

export function toolsBack() {
    const capacityPanel = document.getElementById('dailyCapacityPanel');
    const manpowerPanel = document.getElementById('manpowerPanel');
    const restTimePanel = document.getElementById('restTimePanel');
    const gsdElementPanel = document.getElementById('gsdElementPanel');
    const lineBalancePanel = document.getElementById('lineBalancePanel');
    const lineEfficiencyPanel = document.getElementById('lineEfficiencyPanel');
    if (capacityPanel?.style.display !== 'none' || manpowerPanel?.style.display !== 'none'
        || restTimePanel?.style.display !== 'none' || gsdElementPanel?.style.display !== 'none' || lineBalancePanel?.style.display !== 'none'
        || lineEfficiencyPanel?.style.display !== 'none') {
        _setToolsPage('menu');
        document.querySelector('#toolsMenuPanel .tools-card')?.focus({ preventScroll: true });
        return;
    }
    closeToolsModal();
}

export function openDailyCapacityTool() {
    if (document.getElementById('toolsModal')?.style.display === 'none') openToolsModal();
    _restoreDailyCapacityInputs();
    _setToolsPage('capacity');
    calculateDailyCapacityUI();
}

export function openManpowerTool() {
    if (document.getElementById('toolsModal')?.style.display === 'none') openToolsModal();
    _restoreManpowerInputs();
    _setToolsPage('manpower');
    calculateManpowerUI();
    document.getElementById('manpowerDemandInput')?.focus({ preventScroll: true });
}

export function openLineBalanceTool() {
    if (document.getElementById('toolsModal')?.style.display === 'none') openToolsModal();
    _restoreLineBalanceInputs();
    _setToolsPage('line-balance');
    calculateLineBalanceUI();
    document.getElementById('lineBalanceTotalCycleTimeInput')?.focus({ preventScroll: true });
}

export function openLineEfficiencyTool() {
    if (document.getElementById('toolsModal')?.style.display === 'none') openToolsModal();
    _restoreLineEfficiencyInputs();
    _setToolsPage('line-efficiency');
    calculateLineEfficiencyUI();
    document.getElementById('lineEfficiencyTotalSmvInput')?.focus({ preventScroll: true });
}

export function clearLineEfficiencyData() {
    showConfirm(t('line_efficiency_clear_title'), t('line_efficiency_clear_confirm'), () => {
        document.getElementById('lineEfficiencyTotalSmvInput').value = '';
        document.getElementById('lineEfficiencyOperatorCountInput').value = '';
        document.getElementById('lineEfficiencyBottleneckCycleTimeInput').value = '';
        try { localStorage.removeItem(LINE_EFFICIENCY_INPUTS_KEY); } catch {}
        calculateLineEfficiencyUI();
    });
}

export function clearLineBalanceData() {
    showConfirm(t('line_balance_clear_title'), t('line_balance_clear_confirm'), () => {
        document.getElementById('lineBalanceTotalCycleTimeInput').value = '';
        document.getElementById('lineBalanceOperatorCountInput').value = '';
        document.getElementById('lineBalanceBottleneckCycleTimeInput').value = '';
        try { localStorage.removeItem(LINE_BALANCE_INPUTS_KEY); } catch {}
        calculateLineBalanceUI();
    });
}

export function clearManpowerData() {
    showConfirm(t('manpower_clear_title'), t('manpower_clear_confirm'), () => {
        document.getElementById('manpowerDemandInput').value = '';
        document.getElementById('manpowerStandardTimeInput').value = '';
        document.getElementById('manpowerAvailableTimeInput').value = '480';
        document.getElementById('manpowerEfficiencyInput').value = '80';
        _manpowerSamUnit = 'min';
        document.querySelectorAll('[data-action="manpower-sam-unit"]').forEach(button => {
            button.classList.toggle('active', button.dataset.arg === 'min');
        });
        try { localStorage.removeItem(MANPOWER_INPUTS_KEY); } catch {}
        calculateManpowerUI();
    });
}

function _restoreDailyCapacityInputs() {
    let saved;
    try {
        saved = JSON.parse(localStorage.getItem(DAILY_CAPACITY_INPUTS_KEY) || 'null');
    } catch {
        return;
    }
    if (!saved || typeof saved !== 'object') return;

    const samInput = document.getElementById('capacitySamInput');
    const workersInput = document.getElementById('capacityWorkersInput');
    const efficiencyInput = document.getElementById('capacityEfficiencyInput');
    const endTimeInput = document.getElementById('capacityEndTimeInput');
    if (typeof saved.sam === 'string' && samInput) samInput.value = saved.sam;
    if (typeof saved.workers === 'string' && workersInput) workersInput.value = saved.workers;
    if (typeof saved.efficiency === 'string' && efficiencyInput) efficiencyInput.value = saved.efficiency;
    if (typeof saved.endTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(saved.endTime) && endTimeInput) {
        endTimeInput.value = saved.endTime;
    }
    if (saved.samUnit === 'min' || saved.samUnit === 'sec') {
        _dailyCapacitySamUnit = saved.samUnit;
        document.querySelectorAll('[data-action="capacity-sam-unit"]').forEach(button => {
            button.classList.toggle('active', button.dataset.arg === _dailyCapacitySamUnit);
        });
    }
    if (Array.isArray(saved.periods) && saved.periods.length === DAILY_CAPACITY_DEFAULT_PERIODS.length
        && saved.periods.every(value => Number.isInteger(value) && value >= 0 && value <= 60)) {
        _dailyCapacityPeriods = [...saved.periods];
    }
    if (Array.isArray(saved.actual)) {
        _dailyCapacityActual = DAILY_CAPACITY_DEFAULT_PERIODS.map((_, index) =>
            typeof saved.actual[index] === 'string' ? saved.actual[index] : '');
    }
    _dailyCapacityRandomizedActual = new Set(Array.isArray(saved.randomizedActual)
        ? saved.randomizedActual.filter(index => Number.isInteger(index) && index >= 0
            && index < _dailyCapacityActual.length && String(_dailyCapacityActual[index] ?? '').trim() !== '')
        : []);
    if (typeof saved.showEff100 === 'boolean') {
        document.getElementById('dailyCapacityEff100Toggle')?.setAttribute('aria-pressed', String(saved.showEff100));
    }
    if (typeof saved.showEff === 'boolean') {
        document.getElementById('dailyCapacityEffToggle')?.setAttribute('aria-pressed', String(saved.showEff));
    }
    _syncCapacityTimeControls();
}

export function saveDailyCapacityInputs() {
    const samInput = document.getElementById('capacitySamInput');
    const workersInput = document.getElementById('capacityWorkersInput');
    const actualInputs = document.querySelectorAll('#dailyCapacityTableBody [data-capacity-actual]');
    actualInputs.forEach(input => {
        _dailyCapacityActual[Number(input.dataset.capacityActual)] = input.value;
    });
    try {
        localStorage.setItem(DAILY_CAPACITY_INPUTS_KEY, JSON.stringify({
            sam: samInput?.value ?? '',
            samUnit: _dailyCapacitySamUnit,
            workers: workersInput?.value ?? '',
            efficiency: document.getElementById('capacityEfficiencyInput')?.value ?? '80',
            endTime: document.getElementById('capacityEndTimeInput')?.value ?? '17:00',
            periods: _dailyCapacityPeriods,
            actual: _dailyCapacityActual,
            randomizedActual: [..._dailyCapacityRandomizedActual],
            showEff100: document.getElementById('dailyCapacityEff100Toggle')?.getAttribute('aria-pressed') !== 'false',
            showEff: document.getElementById('dailyCapacityEffToggle')?.getAttribute('aria-pressed') !== 'false',
        }));
    } catch {
        // Storage may be unavailable in private browsing or when full.
    }
}

export function clearDailyCapacityData() {
    showConfirm(t('daily_capacity_clear_title'), t('daily_capacity_clear_confirm'), () => {
        document.getElementById('capacitySamInput').value = '';
        document.getElementById('capacityWorkersInput').value = '';
        document.getElementById('capacityEfficiencyInput').value = '80';
        document.getElementById('capacityEndTimeInput').value = '17:00';
        _dailyCapacitySamUnit = 'min';
        document.querySelectorAll('[data-action="capacity-sam-unit"]').forEach(button => {
            button.classList.toggle('active', button.dataset.arg === 'min');
        });
        _resetDailyCapacityPeriods();
        _dailyCapacityActual = Array(DAILY_CAPACITY_DEFAULT_PERIODS.length).fill('');
        _dailyCapacityRandomizedActual.clear();
        document.querySelectorAll('#dailyCapacityTableBody [data-capacity-actual]').forEach(input => { input.value = ''; });
        document.getElementById('dailyCapacityEff100Toggle').setAttribute('aria-pressed', 'true');
        document.getElementById('dailyCapacityEffToggle').setAttribute('aria-pressed', 'true');
        closeDailyCapacityConfig();
        _syncCapacityTimeControls();
        try { localStorage.removeItem(DAILY_CAPACITY_INPUTS_KEY); } catch {}
        calculateDailyCapacityUI();
    });
}

export function scrollDailyCapacityPage(position) {
    const page = document.querySelector('#toolsModal .sw-page');
    if (!page) return;
    page.scrollTo({
        top: position === 'bottom' ? page.scrollHeight : 0,
        behavior: 'smooth',
    });
}

export function setDailyCapacitySamUnit(unit) {
    if (unit !== 'min' && unit !== 'sec') return;
    if (unit !== _dailyCapacitySamUnit) {
        const input = document.getElementById('capacitySamInput');
        const raw = parseNum(input?.value);
        if (input && !isNaN(raw)) {
            input.value = trimNum(unit === 'sec' ? raw * 60 : raw / 60);
        }
    }
    _dailyCapacitySamUnit = unit;
    document.querySelectorAll('[data-action="capacity-sam-unit"]').forEach(button => {
        button.classList.toggle('active', button.dataset.arg === unit);
    });
    saveDailyCapacityInputs();
    calculateDailyCapacityUI();
}

function _formatCapacityTableTime(minuteOfDay) {
    const hour24 = Math.floor(minuteOfDay / 60);
    const minute = minuteOfDay % 60;
    return `${String(hour24).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function _renderDailyCapacityChart(labels, series, efficiency) {
    const container = document.getElementById('dailyCapacityChart');
    if (!container) return;

    const namespace = 'http://www.w3.org/2000/svg';
    const width = Math.max(320, Math.round(container.getBoundingClientRect().width || 720));
    const height = 280;
    const margin = { top: 14, right: 12, bottom: 36, left: 42 };
    const showEff100 = document.getElementById('dailyCapacityEff100Toggle')?.getAttribute('aria-pressed') !== 'false';
    const showEff = document.getElementById('dailyCapacityEffToggle')?.getAttribute('aria-pressed') !== 'false';
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const values = [
        ...(showEff100 ? series.eff100 : []),
        ...(showEff ? series.eff : []),
        ...series.actual,
    ].filter(Number.isFinite);
    const rawStep = Math.max(1, Math.max(...values, 1) / 4);
    const magnitude = 10 ** Math.floor(Math.log10(rawStep));
    const step = Math.ceil(rawStep / magnitude) * magnitude;
    const maxY = step * 4;
    const x = index => labels.length < 2
        ? margin.left + plotWidth / 2
        : margin.left + index * plotWidth / (labels.length - 1);
    const y = value => margin.top + plotHeight - value / maxY * plotHeight;
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-labelledby', 'dailyCapacityChartSvgTitle dailyCapacityChartSvgDesc');

    const addSvg = (tag, attributes = {}, text = '') => {
        const element = document.createElementNS(namespace, tag);
        Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, String(value)));
        if (text) element.textContent = text;
        svg.append(element);
        return element;
    };
    addSvg('title', { id: 'dailyCapacityChartSvgTitle' }, t('daily_capacity_chart_title'));
    addSvg('desc', { id: 'dailyCapacityChartSvgDesc' }, `${t('daily_capacity_chart_pieces')} by ${t('daily_capacity_chart_hour')}`);

    for (let tick = 0; tick <= 4; tick += 1) {
        const value = step * tick;
        const tickY = y(value);
        addSvg('line', { x1: margin.left, y1: tickY, x2: width - margin.right, y2: tickY, class: 'daily-capacity-chart-gridline' });
        addSvg('text', { x: margin.left - 8, y: tickY + 4, 'text-anchor': 'end', class: 'daily-capacity-chart-tick' }, value.toLocaleString(undefined, { maximumFractionDigits: 0 }));
    }
    addSvg('line', { x1: margin.left, y1: margin.top, x2: margin.left, y2: margin.top + plotHeight, class: 'daily-capacity-chart-axis' });
    addSvg('line', { x1: margin.left, y1: margin.top + plotHeight, x2: width - margin.right, y2: margin.top + plotHeight, class: 'daily-capacity-chart-axis' });

    labels.forEach((label, index) => {
        const tick = addSvg('text', { x: x(index), y: height - margin.bottom + 20, 'text-anchor': 'middle', class: 'daily-capacity-chart-tick' }, width <= 560 ? label.slice(0, 2) : label);
        const tickTitle = document.createElementNS(namespace, 'title');
        tickTitle.textContent = label;
        tick.append(tickTitle);
    });
    const chartSeries = [
        ...(showEff100 ? [{ key: 'eff100', className: 'is-eff-100', name: t('daily_capacity_eff_100') }] : []),
        ...(showEff ? [{ key: 'eff', className: 'is-eff', name: `${t('daily_capacity_eff_short')} ${Number.isFinite(efficiency) ? efficiency : ''}%` }] : []),
        ...(series.actual.some(Number.isFinite)
            ? [{ key: 'actual', className: 'is-actual', name: t('daily_capacity_actual') }]
            : []),
    ];
    const actualLegend = document.getElementById('dailyCapacityActualLegend');
    if (actualLegend) actualLegend.hidden = !series.actual.some(Number.isFinite);
    chartSeries.forEach(item => {
        let path = '';
        const flushPath = () => {
            if (path) addSvg('path', { d: path, class: `daily-capacity-chart-line ${item.className}` });
            path = '';
        };
        series[item.key].forEach((value, index) => {
            if (!Number.isFinite(value)) {
                flushPath();
                return;
            }
            path += `${path ? ' L' : 'M'}${x(index).toFixed(2)} ${y(value).toFixed(2)}`;
            const point = addSvg('circle', { cx: x(index), cy: y(value), r: 3, class: `daily-capacity-chart-point ${item.className}` });
            const pointTitle = document.createElementNS(namespace, 'title');
            pointTitle.textContent = `${item.name} ${labels[index]}: ${value.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
            point.append(pointTitle);
        });
        flushPath();
    });

    if (!values.length) {
        addSvg('text', { x: margin.left + plotWidth / 2, y: margin.top + plotHeight / 2, 'text-anchor': 'middle', class: 'daily-capacity-chart-empty' }, t('daily_capacity_chart_empty'));
    }
    const effValue = document.getElementById('dailyCapacityChartEffValue');
    if (effValue) effValue.textContent = Number.isFinite(efficiency) ? String(efficiency) : '—';
    container.replaceChildren(svg);
}

function _updateDailyCapacityHourlyTable(samMinutes, efficiency, workers, endMinuteOfDay) {
    const body = document.getElementById('dailyCapacityTableBody');
    if (!body) return;

    body.querySelectorAll('[data-capacity-actual]').forEach(input => {
        _dailyCapacityActual[Number(input.dataset.capacityActual)] = input.value;
    });

    const rowCount = Number.isInteger(endMinuteOfDay)
        ? Math.max(0, Math.min(_dailyCapacityPeriods.length, Math.ceil((endMinuteOfDay - 8 * 60) / 60)))
        : 0;
    if (body.children.length !== rowCount) {
        const rows = [];
        for (let index = 0; index < rowCount; index += 1) {
            const row = document.createElement('tr');
            row.dataset.capacityRow = String(index);
            const hourCell = document.createElement('th');
            hourCell.scope = 'row';
            hourCell.className = 'daily-capacity-hour-label';
            row.append(hourCell);
            ['eff-100', 'eff-80'].forEach(kind => {
                const cell = document.createElement('td');
                cell.className = `daily-capacity-${kind}`;
                row.append(cell);
            });
            const actualCell = document.createElement('td');
            const actualInput = document.createElement('input');
            actualInput.type = 'text';
            actualInput.inputMode = 'none';
            actualInput.pattern = '[0-9]*';
            actualInput.dataset.numpad = 'int';
            actualInput.dataset.numpadLabel = 'daily_capacity_actual';
            actualInput.dataset.capacityActual = String(index);
            actualInput.setAttribute('aria-label', `${t('daily_capacity_actual')} ${index + 1}`);
            actualInput.value = _dailyCapacityActual[index] || '';
            actualCell.append(actualInput);
            row.append(actualCell);
            const actualAccumulatedCell = document.createElement('td');
            actualAccumulatedCell.className = 'daily-capacity-actual-acc';
            row.append(actualAccumulatedCell);
            const varianceCell = document.createElement('td');
            varianceCell.className = 'daily-capacity-variance';
            row.append(varianceCell);
            rows.push(row);
        }
        body.replaceChildren(...rows);
    }

    const canCalculate = samMinutes > 0 && Number.isInteger(workers) && workers > 0;
    const canCalculateEfficiency = Number.isFinite(efficiency) && efficiency >= 0;
    const format = value => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    const formatWhole = value => Math.round(value).toLocaleString();
    let accumulated100 = 0;
    let accumulatedEfficiency = 0;
    let accumulatedActual = 0;
    let hasActual = false;
    let lastActualIndex = -1;
    for (let index = 0; index < rowCount; index += 1) {
        const rawActual = String(_dailyCapacityActual[index] ?? '').trim();
        const actualValue = parseNum(rawActual);
        if (rawActual !== '' && Number.isFinite(actualValue) && actualValue >= 0) lastActualIndex = index;
    }
    const chartLabels = [];
    const chartSeries = { eff100: [], eff: [], actual: [] };

    for (let index = 0; index < rowCount; index += 1) {
        const row = body.children[index];
        const startMinute = 8 * 60 + index * 60;
        const endMinute = Math.min(startMinute + 60, endMinuteOfDay);
        const productiveMinutes = calcScheduledWorkMinutes(_dailyCapacityPeriods, startMinute, endMinute);
        row.querySelector('.daily-capacity-hour-label').textContent = `${_formatCapacityTableTime(startMinute)} – ${_formatCapacityTableTime(endMinute - 1)}`;
        chartLabels.push(_formatCapacityTableTime(endMinute));
        row.querySelector('[data-capacity-actual]').setAttribute('aria-label', `${t('daily_capacity_actual')} ${_formatCapacityTableTime(startMinute)}`);

        const target100 = canCalculate && productiveMinutes !== null
            ? calcDailyCapacity(samMinutes, 100, productiveMinutes, workers).total
            : null;
        const targetEfficiency = target100 !== null && canCalculateEfficiency
            ? target100 * efficiency / 100
            : null;
        if (target100 === null) {
            row.querySelector('.daily-capacity-eff-100').textContent = '—';
            chartSeries.eff100.push(null);
        } else {
            accumulated100 += target100;
            row.querySelector('.daily-capacity-eff-100').textContent = formatWhole(accumulated100);
            chartSeries.eff100.push(accumulated100);
        }
        if (targetEfficiency === null) {
            row.querySelector('.daily-capacity-eff-80').textContent = '—';
            chartSeries.eff.push(null);
        } else {
            accumulatedEfficiency += targetEfficiency;
            row.querySelector('.daily-capacity-eff-80').textContent = formatWhole(accumulatedEfficiency);
            chartSeries.eff.push(accumulatedEfficiency);
        }

        const actualValue = parseNum(_dailyCapacityActual[index]);
        if (Number.isFinite(actualValue) && actualValue >= 0) {
            if (String(_dailyCapacityActual[index] ?? '').trim() !== '') hasActual = true;
            accumulatedActual += actualValue;
        }
        row.querySelector('.daily-capacity-actual-acc').textContent = index <= lastActualIndex ? format(accumulatedActual) : '';
        chartSeries.actual.push(index <= lastActualIndex ? accumulatedActual : null);
        const varianceCell = row.querySelector('.daily-capacity-variance');
        if (hasActual && targetEfficiency !== null) {
            const variance = accumulatedActual - accumulatedEfficiency;
            const displayedVariance = Math.round(variance);
            varianceCell.textContent = `${displayedVariance > 0 ? '+' : displayedVariance < 0 ? '-' : ''}${format(Math.abs(displayedVariance))}`;
            varianceCell.dataset.status = variance > 0 ? 'ahead' : variance < 0 ? 'behind' : 'on-target';
        } else {
            varianceCell.textContent = '';
            varianceCell.removeAttribute('data-status');
        }
    }
    _renderDailyCapacityChart(chartLabels, chartSeries, efficiency);
    const actualWorkMinutes = lastActualIndex >= 0
        ? calcScheduledWorkMinutes(
            _dailyCapacityPeriods,
            8 * 60,
            Math.min(8 * 60 + (lastActualIndex + 1) * 60, endMinuteOfDay),
        )
        : 0;
    return {
        actualTotal: lastActualIndex >= 0 ? accumulatedActual : 0,
        actualWorkMinutes: actualWorkMinutes ?? 0,
    };
}

export function calculateDailyCapacityUI() {
    const samValue = parseNum(document.getElementById('capacitySamInput')?.value);
    const efficiency = parseNum(document.getElementById('capacityEfficiencyInput')?.value);
    const workerValue = parseNum(document.getElementById('capacityWorkersInput')?.value);
    const samMinutes = _dailyCapacitySamUnit === 'sec' ? samValue / 60 : samValue;
    const endTime = document.getElementById('capacityEndTimeInput')?.value || '';
    const [endHour, endMinute] = endTime.split(':').map(Number);
    const now = new Date();
    const endMinuteOfDay = endTime ? endHour * 60 + endMinute : NaN;
    const remainingStartMinute = Math.max(8 * 60, now.getHours() * 60 + now.getMinutes());
    const workMinutes = endTime
        ? calcScheduledWorkMinutes(_dailyCapacityPeriods, 8 * 60, endMinuteOfDay)
        : null;
    const actualSummary = _updateDailyCapacityHourlyTable(samMinutes, efficiency, workerValue, endMinuteOfDay);
    const remainingMinutes = endTime
        ? calcScheduledWorkMinutes(_dailyCapacityPeriods, remainingStartMinute, endMinuteOfDay)
        : null;
    const remainingTimeEl = document.getElementById('capacityRemainingTime');
    if (remainingTimeEl) {
        if (remainingMinutes === null) {
            remainingTimeEl.textContent = '—';
        } else {
            const roundedMinutes = Math.ceil(remainingMinutes);
            const hours = Math.floor(roundedMinutes / 60);
            const minutes = roundedMinutes % 60;
            remainingTimeEl.textContent = `${hours} ${t('daily_capacity_hour')} ${minutes} ${t('capacity_recovery_minutes')}`;
        }
    }
    const valid = samMinutes > 0 && efficiency >= 0 && workMinutes > 0 && remainingMinutes !== null
        && Number.isInteger(workerValue) && workerValue > 0;
    const totalEl = document.getElementById('dailyCapacityTotal');
    const perHourEl = document.getElementById('dailyCapacityPerHour');
    const recoveryIds = ['capacityRequiredPerHour', 'capacityRequiredEfficiency', 'capacityRequiredOt'];
    const clearRecovery = () => {
        recoveryIds.forEach(id => { document.getElementById(id).textContent = '—'; });
        const status = document.getElementById('capacityRecoveryStatus');
        status.textContent = '';
        status.removeAttribute('data-status');
    };
    if (!totalEl || !perHourEl) return;
    if (!valid) {
        totalEl.textContent = '—';
        perHourEl.textContent = '—';
        clearRecovery();
        return;
    }
    const capacity = calcDailyCapacity(samMinutes, efficiency, workMinutes, workerValue);
    const numberFormat = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    const wholeNumberFormat = { maximumFractionDigits: 0 };
    totalEl.textContent = capacity.total.toLocaleString(undefined, wholeNumberFormat);
    perHourEl.textContent = capacity.perHour.toLocaleString(undefined, wholeNumberFormat);
    const targetDailyOutput = capacity.total;
    const targetHourlyOutput = capacity.perHour;
    const actualOutput = actualSummary?.actualTotal ?? 0;
    const actualHours = (actualSummary?.actualWorkMinutes ?? 0) / 60;
    const actualPerHour = actualHours > 0 ? actualOutput / actualHours : 0;
    const remainingHours = remainingMinutes === null ? null : remainingMinutes / 60;
    const progress = targetDailyOutput > 0 && targetHourlyOutput > 0 && remainingHours !== null
        ? calcRecoveryProgress(
            actualPerHour,
            actualOutput,
            targetDailyOutput,
            targetHourlyOutput,
            actualHours,
            remainingHours,
        )
        : null;
    if (!progress) { clearRecovery(); return; }
    const outstandingPieces = Math.max(0, progress.dailyGap);
    const recovery = calcCapacityRecovery(samMinutes, efficiency, workerValue, outstandingPieces, remainingHours);
    if (!recovery) { clearRecovery(); return; }
    // Round required rates upward so the displayed plan never understates them.
    const upward2 = value => Math.ceil(value * 100 - 1e-9) / 100;
    const requiredRate = recovery.requiredPerHour === null
        ? null
        : recovery.deficit === 0 ? Math.round(recovery.targetPerHour) : Math.ceil(recovery.requiredPerHour - 1e-9);
    document.getElementById('capacityRequiredPerHour').textContent = requiredRate === null ? '—' : requiredRate.toLocaleString();
    document.getElementById('capacityRequiredEfficiency').textContent = recovery.requiredEfficiency === null
        ? '—'
        : upward2(recovery.requiredEfficiency).toLocaleString(undefined, numberFormat);
    const hours = Math.floor(recovery.otMinutes / 60);
    const minutes = recovery.otMinutes % 60;
    document.getElementById('capacityRequiredOt').textContent = `${hours} ${t('daily_capacity_hour')} ${minutes} ${t('capacity_recovery_minutes')}`;
    const status = document.getElementById('capacityRecoveryStatus');
    const statusKey = remainingHours === 0 && recovery.deficit > 0 ? 'capacity_recovery_shift_ended'
        : recovery.deficit === 0 ? 'capacity_recovery_on_track'
        : recovery.withinNormalTime ? 'capacity_recovery_feasible' : 'capacity_recovery_impossible';
    status.dataset.status = recovery.deficit === 0 || recovery.withinNormalTime ? 'ok' : 'bad';
    status.textContent = t(statusKey);
}

// iOS Safari doesn't resize the layout viewport when the on-screen keyboard
// opens over a fixed overlay, so sticky bottom controls sit *under* the
// keyboard. Translate the save panel + continue button up by the height the
// visualViewport lost. No-op on browsers without visualViewport API.
function swSetupKeyboardWatch() {
    if (!window.visualViewport) return;
    const handler = () => {
        const vv = window.visualViewport;
        const lift = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
        const savePanel = document.getElementById('swSavePanel');
        if (savePanel) savePanel.style.transform = lift > 0 ? `translateY(-${lift}px)` : '';
    };
    window.visualViewport.addEventListener('resize', handler);
    window.visualViewport.addEventListener('scroll', handler);
    sw._kbHandler = handler;
}
function swTeardownKeyboardWatch() {
    if (!window.visualViewport || !sw._kbHandler) return;
    window.visualViewport.removeEventListener('resize', sw._kbHandler);
    window.visualViewport.removeEventListener('scroll', sw._kbHandler);
    const savePanel = document.getElementById('swSavePanel');
    if (savePanel) savePanel.style.transform = '';
    sw._kbHandler = null;
}

export function swSetMode(mode) {
    if (mode !== 'lap' && mode !== 'single' && mode !== 'ie') return;
    if (mode === sw.mode) return; // no-op tap on the already-active tab
    // Guard: only block a switch when the CURRENT mode's timer is actively
    // running — fat-finger protection on a live capture. A paused/finalized
    // stopwatch or IE panel is fine to tab away from because each mode owns
    // its own state (sw.* vs ie.*), and _swApplyMode never wipes either.
    // Earlier, `sw.elapsed > 0` blocked ANY move to Lap/Single, which locked
    // the user inside IE the moment sw.elapsed was non-zero (even from a
    // persisted paused session).
    if (sw.running && (sw.mode === 'lap' || sw.mode === 'single')) return;
    if (ie.running &&  sw.mode === 'ie') return;
    // Switching INTO IE from another mode surfaces a one-tap gate so a
    // non-IE user (CSA / QCO instructor doing Cycle Time) doesn't fall into
    // the heavier element-by-element flow by accident. Re-tapping the IE tab
    // while already in IE is caught by the no-op guard above.
    if (mode === 'ie') {
        _ieShowIntroModal();
        return;
    }
    _swApplyMode(mode);
}

function _swApplyMode(mode) {
    sw.mode = mode;
    document.getElementById('swTabLap')?.classList.toggle('active',    mode === 'lap');
    document.getElementById('swTabSingle')?.classList.toggle('active', mode === 'single');
    document.getElementById('swTabIE')?.classList.toggle('active',     mode === 'ie');
    _swSyncModePanels();
    if (mode !== 'ie') {
        swUpdateUI();
        saveStopwatchState();
    }
}

// ---- IE: intro gate ----
function _ieShowIntroModal() {
    const modal = document.getElementById('ieIntroModal');
    if (!modal) { _swApplyMode('ie'); return; }
    modal.style.display = 'flex';
}
function _ieHideIntroModal() {
    const modal = document.getElementById('ieIntroModal');
    if (modal) modal.style.display = 'none';
}
export function ieIntroConfirm() {
    _ieHideIntroModal();
    gaTrack('ie_intro_accept');
    _swApplyMode('ie');
}
export function ieIntroCancel() {
    _ieHideIntroModal();
    gaTrack('ie_intro_cancel');
}

// Show/hide the top-level panels that belong to each mode. Lap/Single reuse
// the classic stopwatch chrome; IE swaps in one of three IE panels driven by
// ie.setupDone / ie.finalized.
function _swSyncModePanels() {
    const g = id => document.getElementById(id);
    const stopwatchEls = [
        g('swTimerWrap') || document.querySelector('.sw-timer-wrap'),
        document.querySelector('.sw-controls'),
    ];
    const isIE = sw.mode === 'ie';
    stopwatchEls.forEach(el => { if (el) el.style.display = isIE ? 'none' : ''; });
    // Stats/lap/save panels only reveal themselves in stopwatch flow; hide
    // hard when we swap to IE regardless of their prior state.
    if (isIE) {
        ['swStatsPanel', 'swLapSection', 'swSavePanel'].forEach(id => {
            const el = g(id); if (el) el.style.display = 'none';
        });
    }
    // IE panels: chooser → setup → capture → result. The chooser gates the
    // rest; without a flow (SAM vs CT) there is nothing meaningful to set up.
    const inChooser = isIE && !ie.flow;
    const inSetup   = isIE &&  ie.flow && !ie.setupDone;
    const inCapture = isIE &&  ie.flow &&  ie.setupDone && !ie.finalized;
    const inResult  = isIE &&  ie.flow &&  ie.finalized;
    g('ieChooserPanel')&& (g('ieChooserPanel').style.display = inChooser ? 'block' : 'none');
    g('ieSetupPanel')  && (g('ieSetupPanel').style.display   = inSetup   ? 'block' : 'none');
    g('ieCapturePanel')&& (g('ieCapturePanel').style.display = inCapture ? 'block' : 'none');
    g('ieResultPanel') && (g('ieResultPanel').style.display  = inResult  ? 'block' : 'none');

    if (inSetup) ieRenderSetup();
    else if (inCapture) ieRenderCapture();
    else if (inResult) ieRenderResult();
}

export function swStartStop() {
    if (!sw.running && !sw.paused) {
        // Start (or resume after a finalized Stop) — use monotonic time so
        // NTP corrections mid-lap can't jump the clock.
        sw.running   = true;
        sw.finalized = false;
        sw.startTs   = performance.now() - sw.elapsed;
        swScheduleTick();
    } else {
        // Stop / finalize. If we got here from Pause, the clock is already
        // frozen; otherwise freeze it now.
        if (sw.running) {
            swCancelTick();
            sw.elapsed = performance.now() - sw.startTs;
        }
        sw.running   = false;
        sw.paused    = false;
        sw.finalized = true;
        // In lap mode, Stop closes the in-progress lap so it counts as a
        // round too — e.g. Start → Lap ×3 → Stop yields 4 laps, not 3.
        if (sw.mode === 'lap' && sw.elapsed - sw.lapStart > 0) {
            sw.laps.push(snapLapMs(sw.elapsed - sw.lapStart));
            sw.lapStart = sw.elapsed;
        }
        swShowStats();
    }
    swUpdateUI();
    saveStopwatchState();
}

// Pause freezes the clock without ending the current lap or showing results;
// Resume continues the same lap from where it left off.
export function swPauseResume() {
    if (sw.running) {
        // Pause
        swCancelTick();
        sw.elapsed = performance.now() - sw.startTs;
        sw.running = false;
        sw.paused  = true;
        swRenderLaps();   // freeze the running-lap row at its paused value
    } else if (sw.paused) {
        // Resume — same lap, no split
        sw.running = true;
        sw.paused  = false;
        sw.startTs = performance.now() - sw.elapsed;
        swScheduleTick();
    }
    swUpdateUI();
    saveStopwatchState();
}

export function swLapOrReset() {
    if (sw.running) {
        // Record lap — snap to 10 ms so stored value == displayed value
        const lapMs = snapLapMs(sw.elapsed - sw.lapStart);
        sw.laps.push(lapMs);
        sw.lapStart = sw.elapsed;
        // Show lap section on first lap
        const lapSec = document.getElementById('swLapSection');
        if (lapSec) lapSec.style.display = 'block';
        swRenderLaps();
    } else {
        // Reset everything
        swCancelTick();
        Object.assign(sw, { running:false, paused:false, finalized:false, elapsed:0, startTs:null, lapStart:0, laps:[], singleRounds:1, interval:null });
        const el = id => document.getElementById(id);
        if (el('swDisplay'))    el('swDisplay').innerText    = '00:00.00';
        if (el('swRoundsInput')) el('swRoundsInput').value = '1';
        if (el('swCurrentLap')) el('swCurrentLap').innerText = '';
        if (el('swLapList'))    el('swLapList').innerHTML    = '';
        if (el('swStatsPanel'))  el('swStatsPanel').style.display  = 'none';
        if (el('swLapSection'))  el('swLapSection').style.display  = 'none';
        if (el('swSavePanel'))   el('swSavePanel').style.display   = 'none';
        if (el('swContinueBtn')) el('swContinueBtn').style.display = 'none';
        swUpdateUI();
    }
    saveStopwatchState();
}

// rAF-driven ticker — ~30fps refresh (every 2nd frame at 60Hz displays),
// cached element refs, and monotonic time. Replaces the previous 100fps
// setInterval that was measurable battery drain on low-end Android.
let _swRafId = null;
let _swRafLast = 0;
let _swDispEl = null, _swLapTimeEl = null;

function swScheduleTick() {
    swCancelTick();
    _swDispEl    = null;   // resolved lazily below — the current-lap row
    _swLapTimeEl = null;   // in particular gets re-created by swRenderLaps()
    _swRafLast = 0;
    _swRafId = requestAnimationFrame(_swRafLoop);
}
function swCancelTick() {
    if (_swRafId !== null) cancelAnimationFrame(_swRafId);
    if (sw.interval)       clearInterval(sw.interval);  // legacy safety
    _swRafId = null;
    sw.interval = null;
}
function _swRafLoop(ts) {
    // Throttle to ~30fps — 2-decimal centisecond display doesn't need more.
    if (ts - _swRafLast >= 33) {
        _swRafLast = ts;
        sw.elapsed = performance.now() - sw.startTs;
        // Re-resolve elements when the cached ref is missing or detached.
        // The current-lap row (`swCurrentLapTime`) is recreated by
        // swRenderLaps() on every Lap press, so a stale cache would freeze
        // the running-lap counter — which is exactly the bug this fixes.
        if (!_swDispEl || !_swDispEl.isConnected) {
            _swDispEl = document.getElementById('swDisplay');
        }
        if (_swDispEl) _swDispEl.textContent = fmtSw(sw.elapsed);
        if (sw.mode === 'lap') {
            if (!_swLapTimeEl || !_swLapTimeEl.isConnected) {
                _swLapTimeEl = document.getElementById('swCurrentLapTime');
            }
            if (_swLapTimeEl) _swLapTimeEl.textContent = fmtSw(sw.elapsed - sw.lapStart);
        }
    }
    if (sw.running) _swRafId = requestAnimationFrame(_swRafLoop);
    else _swRafId = null;
}

function swUpdateUI() {
    const startBtn    = document.getElementById('swStartStopBtn');
    const pauseBtn    = document.getElementById('swPauseBtn');
    const lapResetBtn = document.getElementById('swLapResetBtn');
    if (!startBtn || !pauseBtn || !lapResetBtn) return;

    if (sw.running) {
        // Timing — right = Stop, middle = Pause, left = Lap
        startBtn.textContent    = t('sw_stop');
        startBtn.className       = 'sw-modal-btn sw-btn-stop';
        pauseBtn.disabled       = false;
        pauseBtn.textContent    = t('sw_pause');
        pauseBtn.className       = 'sw-modal-btn sw-btn-secondary';
        lapResetBtn.disabled    = sw.mode === 'single';
        lapResetBtn.textContent = t('sw_lap');
        lapResetBtn.className    = 'sw-modal-btn sw-btn-secondary' + (sw.mode === 'single' ? ' sw-btn-disabled' : '');
    } else if (sw.paused) {
        // Frozen mid-run — right = Stop (finalize), middle = Resume, left = Lap (off)
        startBtn.textContent    = t('sw_stop');
        startBtn.className       = 'sw-modal-btn sw-btn-stop';
        pauseBtn.disabled       = false;
        pauseBtn.textContent    = t('sw_resume');
        pauseBtn.className       = 'sw-modal-btn sw-btn-start';
        lapResetBtn.disabled    = true;
        lapResetBtn.textContent = t('sw_lap');
        lapResetBtn.className    = 'sw-modal-btn sw-btn-secondary sw-btn-disabled';
    } else if (sw.elapsed > 0) {
        // Finalized — right = Start (resume), middle = Pause (off), left = Reset
        startBtn.textContent    = t('sw_start');
        startBtn.className       = 'sw-modal-btn sw-btn-start';
        pauseBtn.disabled       = true;
        pauseBtn.textContent    = t('sw_pause');
        pauseBtn.className       = 'sw-modal-btn sw-btn-secondary sw-btn-disabled';
        lapResetBtn.disabled    = false;
        lapResetBtn.textContent = t('sw_reset');
        lapResetBtn.className    = 'sw-modal-btn sw-btn-secondary';
    } else {
        // Idle
        startBtn.textContent    = t('sw_start');
        startBtn.className       = 'sw-modal-btn sw-btn-start';
        pauseBtn.disabled       = true;
        pauseBtn.textContent    = t('sw_pause');
        pauseBtn.className       = 'sw-modal-btn sw-btn-secondary sw-btn-disabled';
        lapResetBtn.disabled    = true;
        lapResetBtn.textContent = t('sw_lap');
        lapResetBtn.className    = 'sw-modal-btn sw-btn-secondary sw-btn-disabled';
    }
}

function swRenderLaps() {
    const list = document.getElementById('swLapList');
    if (!list || !sw.laps.length) return;

    const minT = Math.min(...sw.laps);
    const maxT = Math.max(...sw.laps);
    const minI = sw.laps.indexOf(minT);
    const maxI = sw.laps.indexOf(maxT);
    let   html = '';

    // Current lap (top row) — shown while running or frozen while paused
    if ((sw.running || sw.paused) && sw.mode === 'lap') {
        html += `
        <div class="sw-lap-row sw-lap-current">
            <span>Lap ${sw.laps.length + 1}</span>
            <span id="swCurrentLapTime">${fmtSw(sw.elapsed - sw.lapStart)}</span>
        </div>`;
    }
    // Completed laps — newest first
    for (let i = sw.laps.length - 1; i >= 0; i--) {
        const cls = sw.laps.length > 1
            ? (i === minI ? 'sw-lap-fastest' : i === maxI ? 'sw-lap-slowest' : '')
            : '';
        html += `
        <div class="sw-lap-row ${cls}">
            <span>Lap ${i + 1}</span>
            <span class="sw-lap-right">
                <span>${fmtSw(sw.laps[i])}</span>
                <button type="button" class="sw-lap-del" data-action="sw-del-lap" data-arg="${i}"
                        aria-label="${t('sw_delete_lap')}" title="${t('sw_delete_lap')}">×</button>
            </span>
        </div>`;
    }
    list.innerHTML = html;
}

// Remove one completed lap. Available during running / paused / stopped.
// If the stats panel is already visible (post-Stop), recompute it.
export function swDeleteLap(idx) {
    if (idx < 0 || idx >= sw.laps.length) return;
    showConfirm(t('sw_delete_lap'), t('sw_delete_lap_confirm'), () => _swDeleteLapConfirmed(idx));
}

function _swDeleteLapConfirmed(idx) {
    if (idx < 0 || idx >= sw.laps.length) return;
    sw.laps.splice(idx, 1);
    swRenderLaps();

    const statsPanel = document.getElementById('swStatsPanel');
    const lapSection = document.getElementById('swLapSection');
    const statsVisible = statsPanel && statsPanel.style.display !== 'none' && statsPanel.style.display !== '';
    if (sw.laps.length === 0) {
        if (lapSection) lapSection.style.display = 'none';
        if (statsPanel) statsPanel.style.display = 'none';
        const savePanel = document.getElementById('swSavePanel');
        if (savePanel && !sw.running && !sw.paused) savePanel.style.display = 'none';
    } else if (statsVisible) {
        swShowStats();
    } else {
        tsRecalculate();
    }
    saveStopwatchState();
}

function _swNormalizeSingleRounds(value) {
    const parsed = parseNum(value);
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
}

function _swSummary() {
    return sw.mode === 'lap'
        ? summarizeTimingSamples(sw.laps)
        : summarizeTimedBatch(sw.elapsed, sw.singleRounds);
}

// The numpad and physical keyboard both emit `input`; keep the batch count in
// stopwatch state so the visible summary, PNG export, save-to-form bridge, and
// a restored session all agree on the same denominator.
export function swSetSingleRounds() {
    const input = document.getElementById('swRoundsInput');
    sw.singleRounds = _swNormalizeSingleRounds(input?.value);
    if (sw.mode === 'single' && sw.finalized) swShowStats();
    saveStopwatchState();
}

function swShowStats() {
    const summary = _swSummary();
    if (!summary || !(summary.total > 0)) return;

    // Start with all stat explanations collapsed
    document.querySelectorAll('.sw-stat-desc').forEach(d => d.classList.remove('sw-show'));
    document.querySelectorAll('.sw-stat-tappable').forEach(r => r.classList.remove('sw-open'));

    const { total, average, min, max, std } = summary;
    // Sample SD (n-1, Bessel's correction) — matches Time Study convention
    // and the t-distribution used in the sample-size calc below.

    const setEl = (id, ms) => {
        const el = document.getElementById(id);
        if (el) el.innerText = Number.isFinite(ms) ? fmtSw(ms) : '—';
    };
    setEl('swStatAvg', average); setEl('swStatMin', min);
    setEl('swStatMax', max);     setEl('swStatTotal', total);
    // Std Dev is a spread, not a clock time — display in seconds (statistical convention)
    const stdEl = document.getElementById('swStatStd');
    if (stdEl) stdEl.innerHTML = Number.isFinite(std)
        ? `${fmtSec4(std)}<span class="sw-stat-unit"> s</span>`
        : '—';

    const statsPanel  = document.getElementById('swStatsPanel');
    const lapSection  = document.getElementById('swLapSection');
    const savePanel   = document.getElementById('swSavePanel');
    const roundsRow   = document.getElementById('swRoundsRow');
    if (statsPanel) statsPanel.style.display = 'block';
    if (savePanel)  savePanel.style.display  = 'block';
    if (roundsRow)  roundsRow.style.display  = sw.mode === 'single' ? 'flex' : 'none';
    if (lapSection && sw.mode === 'lap' && sw.laps.length > 0)
        lapSection.style.display = 'block';

    // Time Study — recompute the "required N" row (only meaningful in lap mode with 2+ laps)
    tsRecalculate();

    // Re-render laps with highlights after stopping
    if (sw.mode === 'lap' && sw.laps.length) swRenderLaps();
}

// Close any open stat explanation (used by ESC, re-toggle, and fresh stats)
function swCloseStatInfo() {
    document.querySelectorAll('.sw-stat-desc.sw-show').forEach(d => d.classList.remove('sw-show'));
    document.querySelectorAll('.sw-stat-tappable.sw-open').forEach(r => r.classList.remove('sw-open'));
}

// Toggle the explanation panel under a tapped stat (accordion: one open at a time)
export function swToggleStatInfo(key) {
    const desc = document.getElementById('swInfo_' + key);
    if (!desc) return;
    const willOpen = !desc.classList.contains('sw-show');
    swCloseStatInfo();
    if (willOpen) {
        desc.classList.add('sw-show');
        const row = desc.previousElementSibling;
        if (row) row.classList.add('sw-open');
        gaTrack('view_stat_info', { stat: key });
    }
}

export function swSaveToForm() {
    gaTrack('save_stopwatch', { mode: sw.mode, laps: sw.laps.length });
    let totalMs, rounds;
    if (sw.mode === 'lap') {
        totalMs = sw.laps.reduce((a, b) => a + b, 0);
        rounds  = sw.laps.length;
    } else {
        totalMs = sw.elapsed;
        swSetSingleRounds();
        rounds  = sw.singleRounds;
    }
    // Carry the full measured precision into the form. The seconds field now
    // accepts decimals, so instead of flooring to whole seconds (which threw
    // away the stopwatch's carefully-snapped 10 ms resolution and biased every
    // saved time downward) we keep 2 decimals — the same resolution the laps
    // are stored and displayed at.
    const totalSec2 = Math.round(totalMs / 10) / 100;   // seconds @ 10 ms res, 2 dp
    const mins      = Math.floor(totalSec2 / 60);
    const secs      = Math.round((totalSec2 - mins * 60) * 100) / 100;
    const g = id => document.getElementById(id);
    if (g('totalMin'))   g('totalMin').value   = mins;
    if (g('totalTime'))  g('totalTime').value  = secs;
    if (g('totalCount')) g('totalCount').value = rounds;
    calculateAll();
    closeStopwatchModal();
}

// Export the current stopwatch summary + lap list as a PNG. Thin
// wrapper over the shared _renderSummaryPng helper (which also feeds
// the IE result panel's PNG export). Wired to the PNG button in the
// save panel that only reveals itself after swShowStats.
export function swExportPNG() {
    const data = sw.mode === 'lap' ? sw.laps : (sw.elapsed > 0 ? [sw.elapsed] : []);
    if (!data.length) return;
    gaTrack('sw_export_png', { mode: sw.mode, laps: data.length });
    const isLap = sw.mode === 'lap';
    _renderSummaryPng({
        title:      t('sw_summary'),
        modeLabel:  isLap
            ? `Lap · ${data.length} ${t('sw_laps_title')}`
            : `Single · ${fmtSw(sw.elapsed)}`,
        data,
        summary:    _swSummary(),
        rowLabel:   t('sw_laps_title'),
        showRows:   isLap,
        fileStem:   `stopwatch-${sw.mode}`,
    });
}

// Draws a stopwatch-style summary card (stats + optional per-row list
// + optional per-element table) to an off-screen canvas and triggers a
// PNG download. Shared by `swExportPNG` and `ieExportPNG` since both
// panels display the same 6-row stats shape over an array of ms values
// (laps for stopwatch, per-cycle totals for IE). The optional
// `elementTable` block renders above the stats — used by IE to include
// the per-Breakpoint × round grid the operator sees on screen. No
// external library — same hand-drawn canvas approach the tutorial
// certificate uses.
function _renderSummaryPng({ title, modeLabel, data, summary, rowLabel, showRows, fileStem, elementTable }) {
    // Stats — same math swShowStats / tsRecalculate run on screen.
    const stats = summary || summarizeTimingSamples(data);
    if (!stats) return;
    const { total, average: avg, min, max, std, hasIndividualTimes } = stats;
    const sumSq = data.reduce((s, v) => s + v * v, 0);
    const ss    = hasIndividualTimes && data.length >= 2
        ? computeSampleSize(data, _ts.confidence, _ts.error) : null;
    const nT    = ss ? ss.N : 0;
    const nMay  = hasIndividualTimes ? maytagN(total, sumSq, data.length, _ts.error) : 0;

    // Theme-aware — read the current CSS tokens so the exported PNG
    // matches the theme the user is viewing.
    const cs   = getComputedStyle(document.documentElement);
    const c = key => (cs.getPropertyValue(key).trim() || '#000');
    const bg     = c('--surface') || '#ffffff';
    const bg2    = c('--surface-2') || '#f6f7fb';
    const ink    = c('--text-1')  || '#14152a';
    const sub    = c('--text-2')  || '#5b5f76';
    const faint  = c('--text-3')  || '#9095ab';
    const border = c('--border')  || '#eef0f6';
    const accent = c('--accent-600') || '#4f46e5';
    const success= c('--success')    || '#16a34a';
    const danger = c('--danger')     || '#ef4444';

    const FONT = "'Inter','Noto Sans Thai','Segoe UI',sans-serif";
    const PAD = 40;
    // Element table layout — dynamic width so many rounds don't squash.
    // First column carries the Breakpoint name, remaining columns share
    // equal width. Canvas grows to accommodate a wide table.
    const TBL_NAME_COL = 140;
    const TBL_MIN_COL  = 60;
    const TBL_HEAD_H   = 42;
    const TBL_ROW_H    = 36;
    let W = 720;
    let TABLE_H = 0;
    if (elementTable && elementTable.rows.length) {
        const nCols = elementTable.headers.length;              // includes name col
        const wanted = PAD * 2 + TBL_NAME_COL + (nCols - 1) * TBL_MIN_COL;
        W = Math.max(W, wanted);
        TABLE_H = 22 + TBL_HEAD_H + elementTable.rows.length * TBL_ROW_H + 14;
    }
    const TITLE_H  = 80;
    const HEADER_H = 60;
    const STATS_H  = 7 * 50 + 20;
    const LIST_HEAD = showRows ? 40 : 0;
    const LIST_ROW_H = 32;
    const LIST_H = showRows ? Math.min(data.length, 40) * LIST_ROW_H : 0;
    const LIST_OVERFLOW = showRows && data.length > 40;
    const OVERFLOW_H = LIST_OVERFLOW ? 26 : 0;
    const FOOTER_H  = 44;
    const H = TITLE_H + HEADER_H + TABLE_H + STATS_H + LIST_HEAD + LIST_H + OVERFLOW_H + FOOTER_H + PAD * 2;
    const DPR = 2;

    const canvas = document.createElement('canvas');
    canvas.width  = W * DPR;
    canvas.height = H * DPR;
    const ctx = canvas.getContext('2d');
    ctx.scale(DPR, DPR);

    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = border; ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, W - 1, H - 1);

    let y = PAD;

    // Title + right-aligned timestamp
    ctx.fillStyle = accent;
    ctx.font = `700 26px ${FONT}`;
    ctx.textBaseline = 'top';
    ctx.fillText(title, PAD, y);
    ctx.fillStyle = faint;
    ctx.font = `500 13px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(new Date().toLocaleString(), W - PAD, y + 8);
    ctx.textAlign = 'left';
    y += TITLE_H - PAD;

    // Mode chip
    ctx.fillStyle = bg2;
    _roundRect(ctx, PAD, y, W - PAD * 2, 44, 10);
    ctx.fill();
    ctx.fillStyle = sub;
    ctx.font = `600 15px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.fillText(modeLabel, PAD + 16, y + 22);
    y += HEADER_H;

    // Optional element table (IE only) — Element | round 1..R | x̄ | SD
    // [| Rating | NT | ST for SAM]. First column is the Breakpoint name;
    // remaining columns share equal width.
    if (elementTable && elementTable.rows.length) {
        const headers = elementTable.headers;
        const rows    = elementTable.rows;
        const nCols   = headers.length;
        const tblX    = PAD;
        const tblW    = W - PAD * 2;
        const colW    = (tblW - TBL_NAME_COL) / (nCols - 1);
        // Header stripe
        const tblTop = y;
        ctx.fillStyle = c('--accent-50') || '#eef0ff';
        _roundRect(ctx, tblX, tblTop, tblW, TBL_HEAD_H, 8);
        ctx.fill();
        ctx.fillStyle = c('--accent-700') || '#4338ca';
        ctx.font = `700 13px ${FONT}`;
        ctx.textBaseline = 'middle';
        for (let ci = 0; ci < nCols; ci++) {
            const cx = ci === 0 ? tblX + 14 : tblX + TBL_NAME_COL + (ci - 1 + 1) * colW - 14;
            ctx.textAlign = ci === 0 ? 'left' : 'right';
            ctx.fillText(headers[ci], cx, tblTop + TBL_HEAD_H / 2);
        }
        // Body rows
        let ry = tblTop + TBL_HEAD_H;
        ctx.font = `500 13px ${FONT}`;
        for (let ri = 0; ri < rows.length; ri++) {
            const row = rows[ri];
            ctx.fillStyle = ink;
            ctx.font = `700 13px ${FONT}`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            // Ellipsize element name if too wide
            let name = row[0];
            const maxNameW = TBL_NAME_COL - 20;
            while (name.length && ctx.measureText(name).width > maxNameW) {
                name = name.slice(0, -1);
            }
            if (name !== row[0]) name = name.slice(0, -1) + '…';
            ctx.fillText(name, tblX + 14, ry + TBL_ROW_H / 2);
            ctx.font = `500 13px ${FONT}`;
            ctx.textAlign = 'right';
            ctx.fillStyle = sub;
            for (let ci = 1; ci < nCols; ci++) {
                const cx = tblX + TBL_NAME_COL + ci * colW - 14;
                ctx.fillText(row[ci] ?? '·', cx, ry + TBL_ROW_H / 2);
            }
            // Row separator (skip after last)
            if (ri < rows.length - 1) {
                ctx.strokeStyle = border; ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(tblX + 8,       ry + TBL_ROW_H);
                ctx.lineTo(tblX + tblW - 8, ry + TBL_ROW_H);
                ctx.stroke();
            }
            ry += TBL_ROW_H;
        }
        // Outer frame
        ctx.strokeStyle = border; ctx.lineWidth = 1;
        _roundRect(ctx, tblX + 0.5, tblTop + 0.5, tblW - 1, TABLE_H - 14 - 22 - 0.5, 8);
        ctx.stroke();
        y = tblTop + TABLE_H;
    }

    // Stats block bg
    const statsTop = y;
    ctx.fillStyle = bg2;
    _roundRect(ctx, PAD, statsTop, W - PAD * 2, STATS_H, 12);
    ctx.fill();
    y += 18;

    const drawRow = (label, value, valueColor, dotColor) => {
        ctx.fillStyle = sub;
        ctx.font = `500 15px ${FONT}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const lx = PAD + 20;
        ctx.fillText(label, lx, y + 22);
        if (dotColor) {
            const lw = ctx.measureText(label).width;
            ctx.fillStyle = dotColor;
            ctx.beginPath(); ctx.arc(lx + lw + 8, y + 22, 3.5, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = valueColor || ink;
        ctx.font = `700 17px ${FONT}`;
        ctx.textAlign = 'right';
        ctx.fillText(value, W - PAD - 20, y + 22);
        ctx.textAlign = 'left';
        ctx.strokeStyle = border; ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(PAD + 20, y + 44);
        ctx.lineTo(W - PAD - 20, y + 44);
        ctx.stroke();
        y += 50;
    };
    const fmtStatTime = ms => Number.isFinite(ms) ? fmtSw(ms) : '—';
    drawRow(t('sw_avg'),     fmtStatTime(avg));
    drawRow(t('sw_fastest'), fmtStatTime(min), Number.isFinite(min) ? success : undefined, Number.isFinite(min) ? success : undefined);
    drawRow(t('sw_slowest'), fmtStatTime(max), Number.isFinite(max) ? danger : undefined,  Number.isFinite(max) ? danger : undefined);
    drawRow(t('sw_total'),   fmtStatTime(total));
    drawRow(t('sw_std'),     Number.isFinite(std) ? `${fmtSec4(std)} s` : '—');
    drawRow(`${t('sw_required_n')} (t-test)`, ss ? String(nT) : '—', accent);
    drawRow(`${t('sw_required_n')} (Maytag)`, nMay > 0 ? String(nMay) : '—', accent);
    y = statsTop + STATS_H;

    if (showRows) {
        y += 6;
        ctx.fillStyle = sub;
        ctx.font = `600 13px ${FONT}`;
        ctx.textBaseline = 'top';
        ctx.fillText(rowLabel, PAD, y);
        y += 24;
        const maxRows = Math.min(data.length, 40);
        for (let i = 0; i < maxRows; i++) {
            const v = data[i];
            const isMin = v === min;
            const isMax = v === max;
            ctx.fillStyle = isMin ? success : isMax ? danger : sub;
            ctx.font = `500 14px ${FONT}`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(`#${i + 1}`, PAD + 4, y + 16);
            ctx.fillStyle = isMin ? success : isMax ? danger : ink;
            ctx.font = `600 14px ${FONT}`;
            ctx.textAlign = 'right';
            ctx.fillText(fmtSw(v), W - PAD - 4, y + 16);
            ctx.strokeStyle = border; ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(PAD, y + LIST_ROW_H);
            ctx.lineTo(W - PAD, y + LIST_ROW_H);
            ctx.stroke();
            y += LIST_ROW_H;
        }
        if (LIST_OVERFLOW) {
            ctx.fillStyle = faint;
            ctx.font = `500 12px ${FONT}`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            ctx.fillText(`… + ${data.length - 40} more`, W / 2, y + 6);
        }
    }

    // Footer — app identity + version.
    ctx.fillStyle = faint;
    ctx.font = `500 12px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Industrial Engineering Calculator', PAD, H - PAD + 20);
    ctx.textAlign = 'right';
    ctx.fillText(`v${APP_VERSION}`, W - PAD, H - PAD + 20);

    canvas.toBlob(blob => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const dt = new Date();
        const pad2 = n => String(n).padStart(2, '0');
        const stampFile = `${dt.getFullYear()}${pad2(dt.getMonth() + 1)}${pad2(dt.getDate())}-${pad2(dt.getHours())}${pad2(dt.getMinutes())}`;
        a.href = url;
        a.download = `${fileStem}-${stampFile}.png`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 0);
    }, 'image/png');
}

// IE-side PNG export — computes per-cycle totals from ie.readings and
// delegates to the shared drawer. Emits: header + mode chip + the
// per-Breakpoint × round table the operator sees on screen + the same
// stats summary the stopwatch PNG carries + per-cycle list + footer.
export function ieExportPNG() {
    const N = ie.elements.length;
    if (!N) return;
    const matrix = elementTimesFromReadings(ie.readings, N);
    const cycleTotals = matrix
        .filter(row => row.every(v => Number.isFinite(v)))
        .map(row => row.reduce((a, b) => a + b, 0));
    if (!cycleTotals.length) return;
    gaTrack('ie_export_png', { flow: ie.flow, cycles: cycleTotals.length, elements: N });
    const isCT = ie.flow === 'ct';

    // Element table: mirror the on-screen layout —
    //   Element | 1 … R | x̄ | SD  (SAM adds Rating | NT | ST).
    // Uses the same computeStudy output that drives the DOM table, so
    // values match the on-screen numbers to the last digit.
    const ranks = isCT
        ? ie.elements.map(_ => ({ ...IE_DEFAULT_RANK }))
        : ie.elements.map(e => (
            e.rated ? { ws: e.ws, we: e.we, wc: e.wc, wcon: e.wcon } : { ...IE_DEFAULT_RANK }
        ));
    const alw = isCT ? { personal: 0, fatigue: 0, delay: 0 } : ie.allowance;
    const study = computeStudy(matrix, ranks, alw, _ts.error);
    const headers = [t('ie_result_col_elem')];
    for (let c = 1; c <= ie.rounds; c++) headers.push(String(c));
    headers.push(t('ie_result_col_mean'), t('ie_result_col_sd'));
    if (!isCT) headers.push(t('ie_result_col_rf'), t('ie_result_col_nt'), t('ie_result_col_st'));
    const tableRows = study.rows.map((r, i) => {
        const elem = ie.elements[i];
        const row = [_ieElemLabel(elem, i + 1)];
        for (let c = 0; c < ie.rounds; c++) {
            const v = matrix[c]?.[i];
            row.push(Number.isFinite(v) ? fmtSec2(v) : '·');
        }
        row.push(fmtSec2(r.meanMs), fmtSec4(r.sdMs));
        if (!isCT) {
            row.push(elem?.rated ? `${(r.rf * 100).toFixed(0)}%` : '—');
            row.push(fmtSec2(r.ntMs));
            row.push(fmtSec2(r.stMs));
        }
        return row;
    });

    _renderSummaryPng({
        title:      t(isCT ? 'ie_result_title_ct' : 'ie_result_title'),
        modeLabel:  `${isCT ? 'Cycle Time' : 'Time Study'} · ${cycleTotals.length} cycles · ${N} breakpoints`,
        data:       cycleTotals,
        rowLabel:   'Cycles',
        showRows:   true,
        fileStem:   `ie-${isCT ? 'ct' : 'sam'}`,
        elementTable: { headers, rows: tableRows },
    });
}
// Rounded-rectangle path helper (canvas has no built-in). Same signature
// as the certificate helper in tutorial.js.
function _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y,     x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x,     y + h, r);
    ctx.arcTo(x,     y + h, x,     y,     r);
    ctx.arcTo(x,     y,     x + w, y,     r);
    ctx.closePath();
}

// ---- Time Study (Statistical Sample Size) ----
// T_TABLE, tsTValue, and computeSampleSize live in timeutil.js so they can
// be unit-tested from Node without a DOM. The runtime state here is only
// the current user-chosen confidence + acceptable-error inputs.
// Default = QCO preset (95% / ±10%) — matches the initial `.active` card in
// the config modal and the initial `value="10"` on tsErrorInput. Keep these
// three in lock-step: any change here needs the same change in index.html.
const _ts = { confidence: 95, error: 10 };

// Maytag formula display: k = 2 / (e/100) so the "40" in the textbook
// form follows the current error margin instead of staying glued to ±5%.
function _fmtMaytagK(k) {
    const r = Math.round(k);
    if (Math.abs(k - r) < 1e-6) return String(r);
    return k.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}
function _maytagFormulaHTML(errorPercent) {
    const kStr = _fmtMaytagK(maytagCoeff(errorPercent));
    return `
        <div class="mformula" aria-label="N prime equals open-paren ${kStr} times square-root of n Sigma x squared minus Sigma x squared over Sigma x close-paren squared">
            <span class="mvar">N′</span>
            <span class="meq">=</span>
            <span class="mparen">(</span>
            <span class="mfrac">
                <span class="mnum">${kStr} · √(<i>n</i>·Σ<i>x</i>² − (Σ<i>x</i>)²)</span>
                <span class="mden">Σ<i>x</i></span>
            </span>
            <span class="mparen">)</span>
            <span class="msup">2</span>
        </div>`;
}

export function tsSetConfidence(c) {
    _ts.confidence = c;
    document.querySelectorAll('.sw-ts-pill').forEach(p => {
        p.classList.toggle('active', parseInt(p.dataset.conf) === c);
    });
    renderTTable();
    _renderTsPresetActive();
    tsRecalculate();
    gaTrack('ts_change_confidence', { confidence: c });
}

// Common IE presets: `<confidence>:<error>` pairs.
// - 95/5  : classic Niebel/Barnes standard for line time-studies.
// - 95/10 : quick pilot / preliminary sample when SD isn't known yet.
// - 99/3  : high-precision (audit / certification / benchmark work).
// Preset button reflects whatever pair the current state matches; if the user
// then tweaks either pill or the error input away from a preset, no button is
// active (they're on a custom combo).
export function tsApplyPreset(arg) {
    const [c, e] = String(arg).split(':').map(n => parseInt(n, 10));
    if (!(c > 0) || !(e > 0)) return;
    _ts.confidence = c;
    document.querySelectorAll('.sw-ts-pill').forEach(p => {
        p.classList.toggle('active', parseInt(p.dataset.conf) === c);
    });
    renderTTable();
    const errorInput = document.getElementById('tsErrorInput');
    if (errorInput) errorInput.value = String(e);
    // tsRecalculate reads tsErrorInput + writes _ts.error, then we mark the
    // matching preset. Order matters: recalc first so _ts.error is fresh.
    tsRecalculate();
    _renderTsPresetActive();
    gaTrack('ts_apply_preset', { confidence: c, error: e });
}

function _renderTsPresetActive() {
    const grid = document.getElementById('tsPresetGrid');
    if (!grid) return;
    const key = `${_ts.confidence}:${_ts.error}`;
    grid.querySelectorAll('.ts-preset-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.arg === key);
    });
}

export function tsRecalculate() {
    const errorInput = document.getElementById('tsErrorInput');
    let e = parseNum(errorInput?.value);
    if (!isFinite(e) || e <= 0) e = 5;
    if (e > 50) e = 50;
    _ts.error = e;
    // Keep the preset row in sync with whatever the numpad / conf pill last did.
    // Cheap DOM toggle — safe to call every recalc.
    _renderTsPresetActive();

    // If the IE result panel is open, its summary reads _ts.confidence /
    // _ts.error too — repaint it BEFORE the Lap-specific early return
    // below so a config change made while in IE takes effect immediately.
    // (The earlier "add at end" attempt never fired here because the
    // early return triggers when sw.mode === 'ie' → Lap data is empty.)
    const ieResultPanel = document.getElementById('ieResultPanel');
    if (ieResultPanel && ieResultPanel.style.display !== 'none' && ie.finalized) {
        ieRenderResult();
    }

    const reqnVal    = document.getElementById('swStatReqN');
    const reqnInfo   = document.getElementById('swInfo_reqn');
    const reqnValM   = document.getElementById('swStatReqNMaytag');
    const reqnInfoM  = document.getElementById('swInfo_reqn_maytag');
    const reqnRow    = reqnVal ? reqnVal.parentElement  : null;
    const reqnRowM   = reqnValM ? reqnValM.parentElement : null;
    const contBtn    = document.getElementById('swContinueBtn');
    if (!reqnVal || !reqnInfo) return;

    // Clear any prior verdict classes on both rows so a repeat call from
    // a fresh state doesn't carry an old ok/warn tint.
    if (reqnRow)  reqnRow .classList.remove('sw-reqn-ok', 'sw-reqn-warn', 'sw-reqn-na');
    if (reqnRowM) reqnRowM.classList.remove('sw-reqn-ok', 'sw-reqn-warn', 'sw-reqn-na');
    if (contBtn) contBtn.style.display = 'none';

    // Only lap mode with 2+ laps has a distribution to work with
    const data = sw.mode === 'lap' ? sw.laps : [];
    const n = data.length;

    if (n < 2) {
        if (reqnRow)  reqnRow .classList.add('sw-reqn-na');
        if (reqnRowM) reqnRowM.classList.add('sw-reqn-na');
        const naVal   = '<span class="sw-reqn-na-text lang-text" data-key="ts_na">—</span>';
        const pilotMsg = `<span class="lang-text" data-key="ts_need_pilot">${t('ts_need_pilot')}</span>`;
        reqnVal.innerHTML  = naVal;
        reqnInfo.innerHTML = pilotMsg;
        if (reqnValM)  reqnValM.innerHTML  = naVal;
        if (reqnInfoM) reqnInfoM.innerHTML = pilotMsg;
        return;
    }

    const mean = data.reduce((a, b) => a + b, 0) / n;
    const variance = data.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / (n - 1);
    const sd = Math.sqrt(variance);

    const df = n - 1;
    const tVal = tsTValue(df, _ts.confidence);
    const eRatio = _ts.error / 100;

    // N = ( (t * s) / (e * mean) )²
    const N_raw = mean > 0 ? Math.pow((tVal * sd) / (eRatio * mean), 2) : 0;
    const N = Math.ceil(N_raw);

    const isSufficient = n >= N;
    const needMore = Math.max(0, N - n);

    // Row value — just the number, matching other rows' style
    if (reqnRow) reqnRow.classList.add(isSufficient ? 'sw-reqn-ok' : 'sw-reqn-warn');
    reqnVal.innerHTML = `<span class="sw-reqn-num">${N}</span>`;

    // Continue-timing CTA only when insufficient
    if (contBtn && !isSufficient) {
        contBtn.style.display = 'flex';
        const label = t('ts_continue_btn').replace('{more}', needMore);
        const labelEl = document.getElementById('swContinueBtnLabel');
        if (labelEl) labelEl.textContent = label;
    }

    // Expanded explanation (revealed on tap of the row)
    const dfNote = df > 30 ? ` <span class="sw-ts-note">(${t('ts_capped_df')})</span>` : '';
    const eStr = eRatio.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
    const summaryLine = isSufficient
        ? t('ts_have_ok').replace('{n}', n)
        : t('ts_have_short').replace('{n}', n).replace('{more}', needMore);

    // Pretty math notation: N = ((t·s) / (e·x̄))²
    const formulaHTML = `
        <div class="mformula" aria-label="N equals open-paren t times s over e times x-bar close-paren squared">
            <span class="mvar">N</span>
            <span class="meq">=</span>
            <span class="mparen">(</span>
            <span class="mfrac">
                <span class="mnum"><i>t</i> · <i>s</i></span>
                <span class="mden"><i>e</i> · <i>x̄</i></span>
            </span>
            <span class="mparen">)</span>
            <span class="msup">2</span>
        </div>`;

    reqnInfo.innerHTML = `
        <div class="sw-reqn-headline">
            ${t('ts_msg_prefix')
                .replace('{conf}', _ts.confidence)
                .replace('{N_raw}', N_raw.toFixed(2))
                .replace('{N}', N)}
        </div>
        <div class="sw-reqn-summary">${summaryLine}</div>
        <div class="sw-ts-metrics">
            <div class="sw-ts-metric"><span>n</span><span>${n}</span></div>
            <div class="sw-ts-metric"><span>df</span><span>${df}${dfNote}</span></div>
            <div class="sw-ts-metric"><span>t</span><span>${tVal.toFixed(4)}</span></div>
            <div class="sw-ts-metric"><span>x̄</span><span>${fmtSec2(mean)} s</span></div>
            <div class="sw-ts-metric"><span>s</span><span>${fmtSec4(sd)} s</span></div>
            <div class="sw-ts-metric"><span>e</span><span>${eStr} <span class="sw-ts-note">(${_ts.error}%)</span></span></div>
            <div class="sw-ts-metric sw-ts-metric-hero">
                <span>N</span>
                <span>${N_raw.toFixed(2)} → <strong>${N}</strong></span>
            </div>
        </div>
        ${formulaHTML}`;

    // ---- Maytag row — 95% (z ≈ 2) shortcut; error margin follows
    // `_ts.error` so k = 2 / e (textbook 40 at ±5%, 20 at ±10%).
    // Same lap distribution as the t-test row so operators can compare
    // the two conventions. Continue-timing CTA stays bound to t-test
    // (it's the method that also follows the confidence pill).
    if (reqnValM && reqnInfoM) {
        const sum   = data.reduce((a, b) => a + b, 0);
        const sumSq = data.reduce((a, b) => a + b * b, 0);
        const NM    = maytagN(sum, sumSq, n, _ts.error);
        if (!(NM > 0)) {
            if (reqnRowM) reqnRowM.classList.add('sw-reqn-na');
            reqnValM.innerHTML  = '<span class="sw-reqn-na-text">—</span>';
            reqnInfoM.innerHTML = `<span class="lang-text" data-key="ts_need_pilot">${t('ts_need_pilot')}</span>`;
        } else {
            const okM = n >= NM;
            if (reqnRowM) reqnRowM.classList.add(okM ? 'sw-reqn-ok' : 'sw-reqn-warn');
            reqnValM.innerHTML = `<span class="sw-reqn-num">${NM}</span>`;
            const summaryLineM = okM
                ? t('ts_have_ok').replace('{n}', n)
                : t('ts_have_short').replace('{n}', n).replace('{more}', NM - n);
            reqnInfoM.innerHTML = `
                <div class="sw-reqn-headline">Maytag (95% / ±${_ts.error}%): N′ = ${NM}</div>
                <div class="sw-reqn-summary">${summaryLineM}</div>
                <div class="sw-ts-metrics">
                    <div class="sw-ts-metric"><span>n</span><span>${n}</span></div>
                    <div class="sw-ts-metric"><span>Σx</span><span>${fmtSec2(sum)} s</span></div>
                    <div class="sw-ts-metric"><span>Σx²</span><span>${(sumSq / 1e6).toFixed(4)} s²</span></div>
                    <div class="sw-ts-metric"><span>k</span><span>${_fmtMaytagK(maytagCoeff(_ts.error))} <span class="sw-ts-note">(2 / ${_ts.error}%)</span></span></div>
                    <div class="sw-ts-metric sw-ts-metric-hero">
                        <span>N′</span>
                        <span><strong>${NM}</strong></span>
                    </div>
                </div>
                ${_maytagFormulaHTML(_ts.error)}`;
        }
    }
}

// Prepare stopwatch for more laps after Stop → preserves existing laps
// and elapsed time. Does NOT auto-start — the user presses Start themselves
// so they're ready when the clock begins.
export function swContinueTiming() {
    gaTrack('sw_continue_timing', { laps_so_far: sw.laps.length });
    // Hide summary + save panels; keep controls visible so Start is reachable
    const el = id => document.getElementById(id);
    if (el('swStatsPanel'))    el('swStatsPanel').style.display    = 'none';
    if (el('swSavePanel'))     el('swSavePanel').style.display     = 'none';
    if (el('swContinueBtn'))   el('swContinueBtn').style.display   = 'none';
    swCloseStatInfo();
    swUpdateUI();  // ensure Start button is in the correct resumable state
}

export function openTsConfigModal() {
    gaTrack('open_ts_config');
    renderTTable();
    const m = document.getElementById('tsConfigModal');
    if (m) m.style.display = 'flex';
}

export function closeTsConfigModal() {
    const m = document.getElementById('tsConfigModal');
    if (m) m.style.display = 'none';
}

function renderTTable() {
    const tbody = document.getElementById('tTableBody');
    if (!tbody) return;
    const activeDf = sw.mode === 'lap' && sw.laps.length >= 2 ? Math.min(sw.laps.length - 1, 30) : null;
    const activeCol = _ts.confidence === 90 ? 1 : (_ts.confidence === 99 ? 3 : 2);
    tbody.innerHTML = T_TABLE.map(row => {
        const [df, t90, t95, t99] = row;
        const isActive = df === activeDf;
        return `<tr class="${isActive ? 'sw-ts-row-active' : ''}">
            <td>${df}</td><td>${df + 1}</td>
            <td class="${activeCol === 1 ? 'sw-ts-col-active' : ''}">${t90}</td>
            <td class="${activeCol === 2 ? 'sw-ts-col-active' : ''}">${t95}</td>
            <td class="${activeCol === 3 ? 'sw-ts-col-active' : ''}">${t99}</td>
        </tr>`;
    }).join('');
}

// ============================================================
// IE — Time Study mode: Continuous Timing + Westinghouse rating +
// P/F/D allowances → per-element Standard Time → Total ST → SAM.
// Setup / capture / result each live in their own panel inside
// #swModal; _swSyncModePanels() decides which is visible.
// ============================================================
const STORAGE_KEY_IE = 'csa_ie_v1';
const IE_ELEM_MAX = 20;
const IE_ROUNDS_MAX = 200;
const IE_READINGS_MAX = IE_ELEM_MAX * IE_ROUNDS_MAX;
const IE_DEFAULT_RANK = { ws:'D', we:'D', wc:'D', wcon:'D' };
// Preset element names — the 4 garment-line staples for the shop-floor
// operator. `__custom__` reveals a text input for anything else. The
// preset key doubles as the translation-key suffix (`ie_preset_<key>`).
export const IE_PRESET_KEYS = ['pick', 'place', 'sew', 'inspect'];
export const IE_PRESET_CUSTOM = '__custom__';

// Each element carries `rated: false` by default — user has not opened the
// Rating picker yet, so we treat the observed time as Normal Time (RF = 1.00).
// The stored rank codes are only consumed when `rated === true`.
// `preset` is one of IE_PRESET_KEYS, IE_PRESET_CUSTOM, or null (not yet
// picked — the shape a fresh + Add element takes so the operator makes an
// explicit choice). When custom, `name` holds the user-typed label; when
// preset is a key, `name` is unused and the label is resolved through t()
// so it re-translates on language switch.
const _ieMakeElem = (preset = null, name = '') => ({
    preset, name, rated: false, ...IE_DEFAULT_RANK,
});

// Reverse-lookup: given a display string (from an old record that only
// stored `name`), return the matching preset key if any language's label
// matches, else null. Used only on restore to keep old data snapping to
// presets rather than falling through to custom.
function _ieMatchPreset(displayName) {
    const s = (displayName || '').trim();
    if (!s) return null;
    for (const key of IE_PRESET_KEYS) {
        for (const lang of Object.keys(translations)) {
            if (translations[lang]?.[`ie_preset_${key}`] === s) return key;
        }
    }
    return null;
}

// Resolve an element's display label — translated preset, or the user's
// custom text, or an "#N" fallback so the row is never nameless.
function _ieElemLabel(e, idx1based) {
    if (!e) return `#${idx1based}`;
    if (e.preset && e.preset !== IE_PRESET_CUSTOM && IE_PRESET_KEYS.includes(e.preset)) {
        return t(`ie_preset_${e.preset}`);
    }
    const custom = (e.name || '').trim();
    return custom || `#${idx1based}`;
}

const ie = {
    // flow: null (chooser) | 'sam' (Standard time) | 'ct' (Cycle Time observation)
    flow:      null,
    // setup
    setupDone: false,
    rounds:    10,
    elements:  IE_PRESET_KEYS.map(k => _ieMakeElem(k)),
    allowance: { personal: 5, fatigue: 5, delay: 5 },
    // capture
    running:   false,
    paused:    false,
    finalized: false,
    startTs:   null,
    elapsed:   0,
    readings:  [],   // cumulative ms per tap
};

// rAF ticker refs (separate from stopwatch's — the two clocks are mutually
// exclusive via mode, but keeping the refs apart avoids accidental cross-wire).
let _ieRafId = null;
let _ieRafLast = 0;
let _ieDispEl = null;

function saveIEState() {
    try {
        // Nothing meaningful to persist yet → clear so a stale entry can't
        // resurrect an empty chooser after reset. flow=null with default setup
        // is the "fresh" state.
        if (!ie.flow && !ie.setupDone && ie.readings.length === 0
            && !ie.elements.some(e => (e.name || '').trim() !== '')
            && ie.rounds === 10) {
            localStorage.removeItem(STORAGE_KEY_IE);
            return;
        }
        localStorage.setItem(STORAGE_KEY_IE, JSON.stringify({
            flow:      ie.flow,
            setupDone: !!ie.setupDone,
            rounds:    ie.rounds,
            elements:  ie.elements.slice(),
            allowance: { ...ie.allowance },
            finalized: !!ie.finalized,
            elapsed:   ie.elapsed,
            readings:  ie.readings.slice(),
        }));
    } catch (_) { /* private / quota — silent */ }
}

export function restoreIEState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_IE);
        if (!raw) return;
        const s = JSON.parse(raw);
        if (!s || typeof s !== 'object') return;
        ie.flow      = (s.flow === 'sam' || s.flow === 'ct') ? s.flow : null;
        ie.setupDone = !!s.setupDone;
        ie.rounds    = Number.isFinite(s.rounds) && s.rounds > 0
            ? Math.min(IE_ROUNDS_MAX, Math.floor(s.rounds)) : 10;
        ie.elements  = Array.isArray(s.elements) && s.elements.length
            ? s.elements.slice(0, IE_ELEM_MAX).map(e => {
                // Preset shape:
                //   • explicit null  → freshly added, awaiting user's pick
                //   • undefined      → legacy record with only `name`; try to
                //     match a preset translation, else custom
                //   • unknown string → treat as custom (defensive)
                let preset = e?.preset;
                if (preset === undefined) preset = _ieMatchPreset(e?.name) || IE_PRESET_CUSTOM;
                else if (preset !== null && preset !== IE_PRESET_CUSTOM && !IE_PRESET_KEYS.includes(preset)) {
                    preset = IE_PRESET_CUSTOM;
                }
                return {
                    preset,
                    name:  String(e?.name ?? ''),
                    rated: !!e?.rated,
                    ws:    String(e?.ws   ?? 'D'),
                    we:    String(e?.we   ?? 'D'),
                    wc:    String(e?.wc   ?? 'D'),
                    wcon:  String(e?.wcon ?? 'D'),
                };
              })
            : IE_PRESET_KEYS.map(k => _ieMakeElem(k));
        ie.allowance = {
            personal: Number(s.allowance?.personal) || 0,
            fatigue:  Number(s.allowance?.fatigue)  || 0,
            delay:    Number(s.allowance?.delay)    || 0,
        };
        ie.elapsed   = Number.isFinite(s.elapsed) ? s.elapsed : 0;
        ie.readings  = Array.isArray(s.readings)
            ? s.readings.filter(n => Number.isFinite(n)).slice(0, IE_READINGS_MAX)
            : [];
        ie.running   = false;
        ie.finalized = !!s.finalized;
        // Without a flow there's no meaningful setup — snap back to the chooser.
        if (!ie.flow) { ie.setupDone = false; ie.finalized = false; }
        ie.paused    = ie.setupDone && !ie.finalized && (ie.elapsed > 0 || ie.readings.length > 0);
    } catch (_) { /* corrupt — start fresh */ }
}

// Escape user-supplied element names before interpolation into innerHTML —
// avoids an XSS vector via a text input the operator could paste HTML into.
function _ieEsc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ---- IE: rAF ticker ----
function ieScheduleTick() {
    ieCancelTick();
    _ieDispEl = null;
    _ieRafLast = 0;
    _ieRafId = requestAnimationFrame(_ieRafLoop);
}
function ieCancelTick() {
    if (_ieRafId !== null) cancelAnimationFrame(_ieRafId);
    _ieRafId = null;
}
function _ieRafLoop(ts) {
    if (ts - _ieRafLast >= 33) {
        _ieRafLast = ts;
        ie.elapsed = performance.now() - ie.startTs;
        if (!_ieDispEl || !_ieDispEl.isConnected) _ieDispEl = document.getElementById('ieDisplay');
        if (_ieDispEl) _ieDispEl.textContent = fmtSw(ie.elapsed);
    }
    if (ie.running) _ieRafId = requestAnimationFrame(_ieRafLoop);
    else _ieRafId = null;
}

// ---- IE: setup panel ----
function _ieClampInt(raw, min, max) {
    const n = parseInt(String(raw ?? '').replace(',', '.'), 10);
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, n));
}
function _ieClampFloat(raw) {
    const n = parseFloat(String(raw ?? '').replace(',', '.'));
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(95, n);
}

function ieRenderSetup() {
    const g = id => document.getElementById(id);
    // Title + allowance visibility diverge by flow. CT observes an operator
    // against an existing SAM, so Rating (post-timing) and Allowance don't
    // apply — hiding the whole allowance group avoids adding noise the
    // observer would just ignore.
    const isCT = ie.flow === 'ct';
    const titleEl = g('ieSetupTitle');
    if (titleEl) titleEl.textContent = t(isCT ? 'ie_setup_title_ct' : 'ie_setup_title');
    const alwGroup = g('ieAllowanceGroup');
    if (alwGroup) alwGroup.style.display = isCT ? 'none' : '';
    // Values → inputs (only when they differ, so focus + numpad don't fight it)
    const rIn = g('ieRoundsInput');    if (rIn && rIn.value !== String(ie.rounds))            rIn.value = String(ie.rounds);
    const cIn = g('ieElemCountInput'); if (cIn && cIn.value !== String(ie.elements.length))   cIn.value = String(ie.elements.length);
    const setAlw = (id, v) => { const el = g(id); if (el && el.value !== String(v)) el.value = String(v); };
    setAlw('ieAlwPersonal', ie.allowance.personal);
    setAlw('ieAlwFatigue',  ie.allowance.fatigue);
    setAlw('ieAlwDelay',    ie.allowance.delay);
    const alwTot = ie.allowance.personal + ie.allowance.fatigue + ie.allowance.delay;
    const alwTotEl = g('ieAlwTotal');
    if (alwTotEl) alwTotEl.textContent = `${alwTot.toFixed(alwTot % 1 === 0 ? 0 : 1)}%`;
    // Element list — preset dropdown + optional custom text. Performance
    // Rating is captured AFTER timing (in the result panel), so setup stays
    // quick to fill on the shop floor.
    const list = g('ieElemList');
    if (!list) return;
    // A leading blank option lets a freshly + Added element show "no pick yet"
    // instead of defaulting to Custom — the operator has to make an explicit
    // choice. Marked disabled so once past it the user can't fall back to blank
    // via the dropdown UI (they'd have to delete the row).
    const presetOpts = `<option value="" disabled>${_ieEsc(t('ie_preset_placeholder'))}</option>`
        + IE_PRESET_KEYS
            .map(k => `<option value="${k}">${_ieEsc(t(`ie_preset_${k}`))}</option>`)
            .join('')
        + `<option value="${IE_PRESET_CUSTOM}">${_ieEsc(t('ie_preset_custom'))}</option>`;
    list.innerHTML = ie.elements.map((e, i) => {
        const isCustom = e.preset === IE_PRESET_CUSTOM;
        return `
        <div class="ie-elem-row" data-idx="${i}">
            <div class="ie-elem-row-head">
                <span class="ie-elem-badge">${i + 1}</span>
                <select class="ie-elem-preset" data-ie-preset="${i}">${presetOpts}</select>
                <button type="button" class="ie-elem-del" data-action="ie-elem-del" data-arg="${i}"
                        aria-label="${_ieEsc(t('ie_del_elem'))}" title="${_ieEsc(t('ie_del_elem'))}">×</button>
            </div>
            <input type="text" class="ie-elem-name-custom" data-ie-name="${i}"
                   value="${_ieEsc(e.name || '')}"
                   style="display:${isCustom ? 'block' : 'none'};">
        </div>
        `;
    }).join('');
    // Restore each select's active option (innerHTML dropped the "selected" state).
    // A null preset resolves to '' → the blank/disabled placeholder row.
    list.querySelectorAll('select[data-ie-preset]').forEach(sel => {
        const i = Number(sel.dataset.iePreset);
        if (ie.elements[i]) sel.value = ie.elements[i].preset ?? '';
    });
    // Clear any prior error
    const err = g('ieSetupError'); if (err) { err.style.display = 'none'; err.textContent = ''; }
}

// Delegated listeners for the setup form (bound once — see IIFE at bottom).
function _ieOnSetupInput(e) {
    const t = e.target;
    if (!t) return;
    if (t.id === 'ieRoundsInput') {
        ie.rounds = _ieClampInt(t.value, 1, IE_ROUNDS_MAX);
        saveIEState();
        return;
    }
    if (t.id === 'ieElemCountInput') {
        const next = _ieClampInt(t.value, 1, IE_ELEM_MAX);
        ieSetElemCount(next);
        return;
    }
    if (t.id === 'ieAlwPersonal') { ie.allowance.personal = _ieClampFloat(t.value); _ieRefreshAlwTotal(); saveIEState(); return; }
    if (t.id === 'ieAlwFatigue')  { ie.allowance.fatigue  = _ieClampFloat(t.value); _ieRefreshAlwTotal(); saveIEState(); return; }
    if (t.id === 'ieAlwDelay')    { ie.allowance.delay    = _ieClampFloat(t.value); _ieRefreshAlwTotal(); saveIEState(); return; }
    if (t.dataset.ieName !== undefined) {
        const i = Number(t.dataset.ieName);
        if (ie.elements[i]) { ie.elements[i].name = t.value; saveIEState(); }
        return;
    }
}
// Preset dropdown change → swap preset and toggle the custom text input.
function _ieOnSetupChange(e) {
    const el = e.target;
    if (!el || el.dataset.iePreset === undefined) return;
    const i = Number(el.dataset.iePreset);
    if (!ie.elements[i]) return;
    // Blank/disabled placeholder shouldn't be selectable via keyboard, but if
    // it slips through map it back to null. Everything else must be a known
    // preset or Custom, else force Custom (defensive).
    const next = el.value === '' ? null
        : (el.value === IE_PRESET_CUSTOM || IE_PRESET_KEYS.includes(el.value))
            ? el.value : IE_PRESET_CUSTOM;
    ie.elements[i].preset = next;
    // Reveal / hide the sibling custom text input without re-rendering the
    // whole list (avoids collapsing an active numpad or losing focus).
    const row = el.closest('.ie-elem-row');
    const custom = row?.querySelector('.ie-elem-name-custom');
    if (custom) custom.style.display = next === IE_PRESET_CUSTOM ? 'block' : 'none';
    saveIEState();
}
function _ieRefreshAlwTotal() {
    const el = document.getElementById('ieAlwTotal');
    if (!el) return;
    const tot = ie.allowance.personal + ie.allowance.fatigue + ie.allowance.delay;
    el.textContent = `${tot.toFixed(tot % 1 === 0 ? 0 : 1)}%`;
}

function ieSetElemCount(n) {
    n = Math.max(1, Math.min(IE_ELEM_MAX, n));
    if (n === ie.elements.length) return;
    if (n > ie.elements.length) {
        while (ie.elements.length < n) ie.elements.push(_ieMakeElem());
    } else {
        ie.elements.length = n;
    }
    ieRenderSetup();
    saveIEState();
}

// Stepper (± buttons) next to a numeric IE input — spec is "<inputId>:<delta>".
// Handles both integer fields (Rounds, Breakpoint count) and the three
// float allowance percentages. Reads the field, adds delta, clamps to the
// same range the input's own handler enforces, writes back, then dispatches
// a native `input` event so `_ieOnSetupInput` persists (and for elem count,
// re-renders the list).
const IE_ALW_IDS = ['ieAlwPersonal', 'ieAlwFatigue', 'ieAlwDelay'];
export function ieNudge(spec) {
    if (!spec) return;
    const [id, deltaStr] = spec.split(':');
    const el = document.getElementById(id);
    if (!el) return;
    const delta = Number(deltaStr) || 0;
    const isAlw = IE_ALW_IDS.includes(id);
    const raw = String(el.value ?? '').replace(',', '.');
    const cur = isAlw ? parseFloat(raw) : parseInt(raw, 10);
    const base = Number.isFinite(cur) ? cur : 0;
    let next;
    if (isAlw) {
        // Match _ieClampFloat's 0..95 range; round to 1 decimal so a 0.5 step
        // doesn't drift into float-representation noise.
        next = Math.max(0, Math.min(95, Math.round((base + delta) * 10) / 10));
    } else {
        const max = id === 'ieRoundsInput' ? IE_ROUNDS_MAX : IE_ELEM_MAX;
        next = Math.max(1, Math.min(max, base + delta));
    }
    if (next === base) return;
    el.value = String(next);
    el.dispatchEvent(new Event('input', { bubbles: true }));
}

export function ieElemAdd() {
    if (ie.elements.length >= IE_ELEM_MAX) return;
    ie.elements.push(_ieMakeElem());
    const cIn = document.getElementById('ieElemCountInput');
    if (cIn) cIn.value = String(ie.elements.length);
    ieRenderSetup();
    saveIEState();
}
export function ieElemDel(idx) {
    if (ie.elements.length <= 1) return;
    if (idx < 0 || idx >= ie.elements.length) return;
    ie.elements.splice(idx, 1);
    const cIn = document.getElementById('ieElemCountInput');
    if (cIn) cIn.value = String(ie.elements.length);
    ieRenderSetup();
    saveIEState();
}

// ---- IE: transitions ----
// Chooser → Setup. Setting the flow reveals the setup panel; CT hides the
// Allowance group inside it. Called from the `ie-flow` action.
export function ieSetFlow(flow) {
    const next = (flow === 'sam' || flow === 'ct') ? flow : null;
    if (!next) return;
    ie.flow      = next;
    ie.setupDone = false;
    ie.finalized = false;
    gaTrack('ie_pick_flow', { flow: next });
    _swSyncModePanels();
    saveIEState();
}

// Setup/Result → Chooser. If they've captured readings, confirm — same policy
// as ieBackToSetup, since going back to the chooser also throws away data.
export function ieBackToChooser() {
    const doReset = () => {
        ieCancelTick();
        ie.flow      = null;
        ie.setupDone = false;
        ie.finalized = false;
        ie.running   = false;
        ie.paused    = false;
        ie.startTs   = null;
        ie.elapsed   = 0;
        ie.readings  = [];
        _swSyncModePanels();
        saveIEState();
    };
    const hasData = ie.readings.length > 0 || ie.elapsed > 0;
    if (hasData) showConfirm(t('ie_back_to_chooser'), t('ie_reset_confirm'), doReset);
    else doReset();
}

export function ieStart() {
    // Validate: rounds ≥ 1 and every element has a name.
    if (!(ie.rounds >= 1)) {
        _ieShowSetupError(t('ie_setup_error_rounds')); return;
    }
    if (!ie.elements.length
        || ie.elements.some(e => !e.preset
            || (e.preset === IE_PRESET_CUSTOM && (e.name || '').trim() === ''))) {
        _ieShowSetupError(t('ie_setup_error_elem')); return;
    }
    ie.setupDone = true;
    ie.finalized = false;
    ie.readings  = [];
    ie.elapsed   = 0;
    ie.running   = false;
    ie.paused    = false;
    gaTrack('ie_start_capture', { cycles: ie.rounds, elements: ie.elements.length });
    _swSyncModePanels();
    saveIEState();
}

function _ieShowSetupError(msg) {
    const err = document.getElementById('ieSetupError');
    if (!err) return;
    err.textContent = msg;
    err.style.display = 'block';
}

export function ieBackToSetup() {
    // If the user goes back with readings recorded, confirm — otherwise the
    // continuous timing series they collected is thrown away.
    const hasData = ie.readings.length > 0 || ie.elapsed > 0;
    const doReset = () => {
        ieCancelTick();
        ie.setupDone = false;
        ie.finalized = false;
        ie.running   = false;
        ie.paused    = false;
        ie.startTs   = null;
        ie.elapsed   = 0;
        ie.readings  = [];
        _swSyncModePanels();
        saveIEState();
    };
    if (hasData) showConfirm(t('ie_back_to_setup'), t('ie_reset_confirm'), doReset);
    else doReset();
}

// Start / Resume — from a fresh state, or from a pause (elapsed carried over).
// Auto-finalize still happens inside `ieTap` when the last breakpoint is
// captured; there is no manual "finish" — the tap sequence ends the study.
export function ieStartTimer() {
    if (ie.running || ie.finalized) return;
    ie.running = true;
    ie.paused  = false;
    ie.startTs = performance.now() - ie.elapsed;
    ieScheduleTick();
    gaTrack('ie_startstop', { action: 'start', taps: ie.readings.length });
    _ieUpdateCaptureControls();
    saveIEState();
}
// Pause — freeze the timer without finalizing. Readings stay put and the
// operator can resume from the same elapsed value.
export function iePauseTimer() {
    if (!ie.running) return;
    ieCancelTick();
    ie.elapsed = performance.now() - ie.startTs;
    ie.running = false;
    ie.paused  = true;
    gaTrack('ie_startstop', { action: 'pause', taps: ie.readings.length });
    _ieUpdateCaptureControls();
    saveIEState();
}
// Reset — wipe the timer + all captured readings so the operator can retry.
// Confirms first if any data would be discarded; falls through cleanly on a
// fresh panel.
export function ieResetTimer() {
    const hasData = ie.readings.length > 0 || ie.elapsed > 0;
    const doReset = () => {
        ieCancelTick();
        ie.running  = false;
        ie.paused   = false;
        ie.finalized = false;
        ie.startTs  = null;
        ie.elapsed  = 0;
        ie.readings = [];
        gaTrack('ie_startstop', { action: 'reset' });
        ieRenderCapture();
        saveIEState();
    };
    if (hasData) showConfirm(t('ie_reset_btn'), t('ie_reset_confirm'), doReset);
    else doReset();
}

export function ieTap() {
    if (!ie.running) return;
    const total = ie.rounds * ie.elements.length;
    if (ie.readings.length >= total) return;   // already full — Stop is next
    // Snap to 10 ms so stored value == displayed value.
    const snapped = snapLapMs(performance.now() - ie.startTs);
    ie.readings.push(snapped);
    // Auto-finalize on the last tap so the operator doesn't hunt for Stop.
    if (ie.readings.length >= total) {
        ieCancelTick();
        ie.elapsed = performance.now() - ie.startTs;
        ie.running = false;
        ieFinalize();
    }
    ieRenderCapture();
    saveIEState();
}

function ieFinalize() {
    ie.finalized = true;
    _swSyncModePanels();
}

// ---- IE: capture rendering ----
function _ieCurrentPosition() {
    const total = ie.rounds * ie.elements.length;
    const nElems = ie.elements.length;
    const done = ie.readings.length;
    if (done >= total) return { cycle: ie.rounds, elemIdx: nElems, complete: true, total, done };
    const cycle = Math.floor(done / nElems) + 1;
    const elemIdx = (done % nElems) + 1;
    return { cycle, elemIdx, complete: false, total, done };
}

function ieRenderCapture() {
    const g = id => document.getElementById(id);
    const dispEl = g('ieDisplay');
    if (dispEl) dispEl.textContent = fmtSw(ie.elapsed);
    const pos = _ieCurrentPosition();
    const headerEl = g('ieCaptureHeader');
    if (headerEl) {
        if (pos.complete) {
            headerEl.textContent = t('ie_capture_done');
        } else {
            const name = _ieElemLabel(ie.elements[pos.elemIdx - 1], pos.elemIdx);
            headerEl.textContent = t('ie_capture_header')
                .replace('{cur}', pos.cycle).replace('{tot}', ie.rounds)
                .replace('{name}', name)
                .replace('{e}', pos.elemIdx).replace('{n}', ie.elements.length);
        }
    }
    const progEl = g('ieProgressLabel');
    if (progEl) progEl.textContent = t('ie_progress_label')
        .replace('{done}', pos.done).replace('{total}', pos.total);
    _ieUpdateCaptureControls();
    _ieRenderLiveTable();
}

function _ieUpdateCaptureControls() {
    const g = id => document.getElementById(id);
    const startBtn = g('ieStartBtn');
    const pauseBtn = g('iePauseBtn');
    const resetBtn = g('ieResetBtn');
    const tapBtn   = g('ieTapBtn');
    const pos = _ieCurrentPosition();
    const hasData = ie.readings.length > 0 || ie.elapsed > 0;
    // Start / Resume — available whenever the timer is not running and the
    // study isn't already finalized. Label stays "เริ่ม" per the requested
    // three-button spec (no separate "ต่อ" text), the same button acts as
    // resume from a pause.
    if (startBtn) {
        const disabled = ie.running || ie.finalized;
        startBtn.disabled = disabled;
        startBtn.classList.toggle('sw-btn-disabled', disabled);
    }
    // Pause — only while running. Preserves elapsed + readings.
    if (pauseBtn) {
        const disabled = !ie.running;
        pauseBtn.disabled = disabled;
        pauseBtn.classList.toggle('sw-btn-disabled', disabled);
    }
    // Reset — only meaningful when there's data (or a finalized study) to
    // discard; on a fresh panel it stays greyed to avoid the confirm prompt
    // firing on an empty state.
    if (resetBtn) {
        const disabled = !hasData && !ie.finalized;
        resetBtn.disabled = disabled;
        resetBtn.classList.toggle('sw-btn-disabled', disabled);
    }
    // Breakpoint tap — only while running, until the last breakpoint is
    // captured (which auto-finalizes into the result panel).
    if (tapBtn) {
        const disabled = !ie.running || pos.complete;
        tapBtn.disabled = disabled;
        tapBtn.classList.toggle('sw-btn-disabled', disabled);
    }
}

function _ieRenderLiveTable() {
    const tbl = document.getElementById('ieLiveTable');
    if (!tbl) return;
    const N = ie.elements.length;
    if (N === 0) { tbl.innerHTML = ''; return; }
    // Fill cell-by-cell from the raw readings so the CURRENT in-progress
    // cycle also lights up as each tap lands. `elementTimesFromReadings`
    // truncates to whole cycles (right for stats, wrong for the live view).
    const timeAt = Array.from({ length: ie.rounds }, () => new Array(N).fill(null));
    for (let i = 0; i < ie.readings.length; i++) {
        const c = Math.floor(i / N);
        if (c >= ie.rounds) break;
        const e = i % N;
        const prev = i === 0 ? 0 : ie.readings[i - 1];
        timeAt[c][e] = ie.readings[i] - prev;
    }
    // Header — first column labels the Breakpoint rows, following columns
    // are the round numbers.
    let html = '<thead><tr><th>Breakpoint</th>';
    for (let c = 1; c <= ie.rounds; c++) html += `<th>${c}</th>`;
    html += '</tr></thead><tbody>';
    for (let e = 0; e < N; e++) {
        const label = _ieEsc(_ieElemLabel(ie.elements[e], e + 1));
        html += `<tr><th title="${label}">${label}</th>`;
        for (let c = 0; c < ie.rounds; c++) {
            const v = timeAt[c][e];
            html += `<td>${Number.isFinite(v) ? fmtSec2(v) : '·'}</td>`;
        }
        html += '</tr>';
    }
    html += '</tbody>';
    tbl.innerHTML = html;
    // Balance: fixed layout + label-column width means the round columns
    // auto-share whatever's left of the container. Min-width scales with
    // round count so many rounds trigger the wrap's overflow-x scroll
    // instead of squashing the cells unreadable.
    tbl.style.tableLayout = 'fixed';
    tbl.style.width       = '100%';
    tbl.style.minWidth    = `calc(6.5em + ${ie.rounds} * 3.2em)`;
}

// ---- IE: result rendering ----
let _ieLastStudy = null;

function ieRenderResult() {
    const isCT = ie.flow === 'ct';
    const N = ie.elements.length;
    const matrix = elementTimesFromReadings(ie.readings, N);
    // Elements that haven't been rated yet are treated as Normal Pace
    // (RF = 1.00) — the picker records the user's choice on top afterwards.
    // For CT we force RF=1 and zero allowances so mean == NT == ST and the
    // totals reflect the raw observed cycle time.
    const ranks = isCT
        ? ie.elements.map(_ => ({ ...IE_DEFAULT_RANK }))
        : ie.elements.map(e => (
            e.rated ? { ws: e.ws, we: e.we, wc: e.wc, wcon: e.wcon } : { ...IE_DEFAULT_RANK }
        ));
    const alw = isCT ? { personal: 0, fatigue: 0, delay: 0 } : ie.allowance;
    const study = computeStudy(matrix, ranks, alw, _ts.error);
    _ieLastStudy = study;

    // Panel title + Save-button label are flow-driven.
    const titleEl = document.getElementById('ieResultTitle');
    if (titleEl) titleEl.textContent = t(isCT ? 'ie_result_title_ct' : 'ie_result_title');
    const saveLbl = document.getElementById('ieSaveBtnLabel');
    if (saveLbl) saveLbl.textContent = t(isCT ? 'ie_save_ct_btn' : 'ie_save_sam_btn');

    const tbl = document.getElementById('ieResultTable');
    if (tbl) {
        // Header: Element | round 1 … R | x̄ | SD  (SAM adds Rating | NT | ST)
        // Per-round columns show the raw observed time each Breakpoint took
        // in that cycle — same data the live capture table showed. x̄ + SD
        // sit at the right as the per-element summary; N (t-test / Maytag)
        // moved out of this table into the sw-stats-panel summary below.
        let html = '<thead><tr>'
            + `<th>${_ieEsc(t('ie_result_col_elem'))}</th>`;
        for (let c = 1; c <= ie.rounds; c++) html += `<th>${c}</th>`;
        html += `<th>${_ieEsc(t('ie_result_col_mean'))}</th>`
            +  `<th>${_ieEsc(t('ie_result_col_sd'))}</th>`;
        if (!isCT) {
            html += `<th>${_ieEsc(t('ie_result_col_rf'))}</th>`
                +  `<th>${_ieEsc(t('ie_result_col_nt'))}</th>`
                +  `<th>${_ieEsc(t('ie_result_col_st'))}</th>`;
        }
        html += '</tr></thead><tbody>';
        study.rows.forEach((r, i) => {
            const elem = ie.elements[i];
            const name = _ieEsc(_ieElemLabel(elem, i + 1));
            html += '<tr>'
                + `<td class="ie-r-name">${name}</td>`;
            for (let c = 0; c < ie.rounds; c++) {
                const v = matrix[c]?.[i];
                html += `<td>${Number.isFinite(v) ? fmtSec2(v) : '·'}</td>`;
            }
            html += `<td>${fmtSec2(r.meanMs)}</td>`
                +  `<td>${fmtSec4(r.sdMs)}</td>`;
            if (!isCT) {
                const btnLabel = elem?.rated
                    ? `${(r.rf * 100).toFixed(0)}%`
                    : _ieEsc(t('ie_rating_btn_unrated'));
                const btnCls = 'ie-rating-btn' + (elem?.rated ? ' ie-rating-btn-set' : '');
                html += `<td><button type="button" class="${btnCls}" data-action="ie-rating-open" data-arg="${i}">${btnLabel}</button></td>`
                    +  `<td>${fmtSec2(r.ntMs)}</td>`
                    +  `<td class="ie-r-st">${fmtSec2(r.stMs)}</td>`;
            }
            html += '</tr>';
        });
        html += '</tbody>';
        tbl.innerHTML = html;
        // Many rounds → let the wrap scroll instead of squashing. The label
        // column stays wide enough for the Breakpoint name; every other
        // column shares the remaining space evenly.
        tbl.style.minWidth = `calc(7em + ${ie.rounds} * 3.2em${isCT ? ' + 2 * 4em' : ' + 5 * 4em'})`;
    }
    // Totals — mirror the Lap-mode summary the operator already knows.
    // Each fully-captured cycle's total observed time is one "lap": we
    // compute Mean / Fastest / Slowest / Total / SD across those cycle
    // totals, and the required-N row uses the same Time Study config
    // (_ts.confidence, _ts.error) the Lap panel reads. The per-element
    // detail table above still carries the RF / NT / ST breakdown for
    // the SAM save path.
    const totEl = document.getElementById('ieResultTotals');
    if (totEl) {
        // Sum breakpoints per fully-captured cycle → one number per cycle.
        const cycleTotals = matrix
            .filter(row => row.every(v => Number.isFinite(v)))
            .map(row => row.reduce((a, b) => a + b, 0));
        const n = cycleTotals.length;
        // Tappable row + its description sibling. `key` is the `data-arg`
        // the delegated 'sw-stat' action passes to swToggleStatInfo, which
        // toggles `#swInfo_<key>`. IE uses an `ie_` prefix so its rows
        // don't collide with the Lap panel's static rows.
        const stat = (key, label, value, cls, descHTML) =>
            `<div class="sw-stat sw-stat-tappable ${cls || ''}" data-action="sw-stat" data-arg="${key}">`
            + `<span>${label}</span><span>${value}</span></div>`
            + `<div class="sw-stat-desc" id="swInfo_${key}">${descHTML || ''}</div>`;
        const reqStat = (key, method, N, descHTML) => {
            const label = `${t('sw_required_n')} (${method})`;
            let cls = 'sw-stat-reqn';
            let val;
            if (!(N > 0)) { cls += ' sw-reqn-na'; val = '—'; }
            else {
                cls += n >= N ? ' sw-reqn-ok' : ' sw-reqn-warn';
                val = `<span class="sw-reqn-num">${N}</span>`;
            }
            return stat(key, label, val, cls, descHTML);
        };
        // Descriptions reuse the Lap panel's `sw_info_*` translations so
        // wording stays in lockstep across TH/EN/VN/LA. The two required-N
        // rows carry their own formula + metrics block (built below).
        const dAvg   = `<span class="lang-text" data-key="sw_info_avg">${t('sw_info_avg')}</span>`;
        const dMin   = `<span class="lang-text" data-key="sw_info_min">${t('sw_info_min')}</span>`;
        const dMax   = `<span class="lang-text" data-key="sw_info_max">${t('sw_info_max')}</span>`;
        const dTot   = `<span class="lang-text" data-key="sw_info_total">${t('sw_info_total')}</span>`;
        const dStd   = `<span class="lang-text" data-key="sw_info_std">${t('sw_info_std')}</span>`;
        const pilot  = `<span class="lang-text" data-key="ts_need_pilot">${t('ts_need_pilot')}</span>`;
        let rows = '';
        if (n === 0) {
            rows =
                stat('ie_avg',     t('sw_avg'),     '—', '', dAvg)
              + stat('ie_min',     t('sw_fastest'), '—', 'sw-stat-fastest', dMin)
              + stat('ie_max',     t('sw_slowest'), '—', 'sw-stat-slowest', dMax)
              + stat('ie_total',   t('sw_total'),   '—', '', dTot)
              + stat('ie_std',     t('sw_std'),     '—', '', dStd)
              + reqStat('ie_reqn_t', 't-test', 0, pilot)
              + reqStat('ie_reqn_m', 'Maytag', 0, pilot);
        } else {
            const total = cycleTotals.reduce((a, b) => a + b, 0);
            const avg   = total / n;
            const min   = Math.min(...cycleTotals);
            const max   = Math.max(...cycleTotals);
            const sumSq = cycleTotals.reduce((s, v) => s + v * v, 0);
            const sd    = n > 1
                ? Math.sqrt(cycleTotals.reduce((s, v) => s + (v - avg) * (v - avg), 0) / (n - 1))
                : 0;
            // t-test uses the shared Time Study config (_ts.confidence /
            // _ts.error); Maytag stays at 95% (z ≈ 2) but follows `_ts.error`.
            const ss   = computeSampleSize(cycleTotals, _ts.confidence, _ts.error);
            const nT   = ss ? ss.N : 0;
            const nMay = maytagN(total, sumSq, n, _ts.error);
            // Rich info panel for the t-test row — same shape as tsRecalculate's
            // Lap-panel block, with cycle-totals as the data. Only meaningful
            // when we have a real distribution (n ≥ 2).
            let tDescHTML = pilot;
            if (ss) {
                const df = ss.df;
                const eRatio = _ts.error / 100;
                const eStr = eRatio.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
                const dfNote = df > 30 ? ` <span class="sw-ts-note">(${t('ts_capped_df')})</span>` : '';
                const okT = n >= ss.N;
                const summaryLine = okT
                    ? t('ts_have_ok').replace('{n}', n)
                    : t('ts_have_short').replace('{n}', n).replace('{more}', ss.N - n);
                const formulaHTML = `
                    <div class="mformula" aria-label="N equals open-paren t times s over e times x-bar close-paren squared">
                        <span class="mvar">N</span>
                        <span class="meq">=</span>
                        <span class="mparen">(</span>
                        <span class="mfrac">
                            <span class="mnum"><i>t</i> · <i>s</i></span>
                            <span class="mden"><i>e</i> · <i>x̄</i></span>
                        </span>
                        <span class="mparen">)</span>
                        <span class="msup">2</span>
                    </div>`;
                tDescHTML = `
                    <div class="sw-reqn-headline">
                        ${t('ts_msg_prefix')
                            .replace('{conf}', _ts.confidence)
                            .replace('{N_raw}', ss.N_raw.toFixed(2))
                            .replace('{N}', ss.N)}
                    </div>
                    <div class="sw-reqn-summary">${summaryLine}</div>
                    <div class="sw-ts-metrics">
                        <div class="sw-ts-metric"><span>n</span><span>${n}</span></div>
                        <div class="sw-ts-metric"><span>df</span><span>${df}${dfNote}</span></div>
                        <div class="sw-ts-metric"><span>t</span><span>${ss.tVal.toFixed(4)}</span></div>
                        <div class="sw-ts-metric"><span>x̄</span><span>${fmtSec2(ss.mean)} s</span></div>
                        <div class="sw-ts-metric"><span>s</span><span>${fmtSec4(ss.sd)} s</span></div>
                        <div class="sw-ts-metric"><span>e</span><span>${eStr} <span class="sw-ts-note">(${_ts.error}%)</span></span></div>
                        <div class="sw-ts-metric sw-ts-metric-hero">
                            <span>N</span>
                            <span>${ss.N_raw.toFixed(2)} → <strong>${ss.N}</strong></span>
                        </div>
                    </div>
                    ${formulaHTML}`;
            }
            // Rich info panel for the Maytag row.
            let mDescHTML = pilot;
            if (nMay > 0) {
                const okM = n >= nMay;
                const summaryLineM = okM
                    ? t('ts_have_ok').replace('{n}', n)
                    : t('ts_have_short').replace('{n}', n).replace('{more}', nMay - n);
                mDescHTML = `
                    <div class="sw-reqn-headline">Maytag (95% / ±${_ts.error}%): N′ = ${nMay}</div>
                    <div class="sw-reqn-summary">${summaryLineM}</div>
                    <div class="sw-ts-metrics">
                        <div class="sw-ts-metric"><span>n</span><span>${n}</span></div>
                        <div class="sw-ts-metric"><span>Σx</span><span>${fmtSec2(total)} s</span></div>
                        <div class="sw-ts-metric"><span>Σx²</span><span>${(sumSq / 1e6).toFixed(4)} s²</span></div>
                        <div class="sw-ts-metric"><span>k</span><span>${_fmtMaytagK(maytagCoeff(_ts.error))} <span class="sw-ts-note">(2 / ${_ts.error}%)</span></span></div>
                        <div class="sw-ts-metric sw-ts-metric-hero">
                            <span>N′</span>
                            <span><strong>${nMay}</strong></span>
                        </div>
                    </div>
                    ${_maytagFormulaHTML(_ts.error)}`;
            }
            rows =
                stat('ie_avg',     t('sw_avg'),     fmtSw(avg),                                          '',                dAvg)
              + stat('ie_min',     t('sw_fastest'), fmtSw(min),                                          'sw-stat-fastest', dMin)
              + stat('ie_max',     t('sw_slowest'), fmtSw(max),                                          'sw-stat-slowest', dMax)
              + stat('ie_total',   t('sw_total'),   fmtSw(total),                                        '',                dTot)
              + stat('ie_std',     t('sw_std'),     `${fmtSec4(sd)}<span class="sw-stat-unit"> s</span>`, '',                dStd)
              + reqStat('ie_reqn_t', 't-test', nT,   tDescHTML)
              + reqStat('ie_reqn_m', 'Maytag', nMay, mDescHTML);
        }
        totEl.innerHTML = `
            <div class="sw-stats-panel">
                <div class="sw-stats-header">
                    <div class="sw-stats-title">${t('sw_summary')}</div>
                </div>
                <div class="sw-stats-grid">${rows}</div>
            </div>`;
    }
}

// ---- IE: save to main form ----
export function ieSaveToForm() {
    if (!_ieLastStudy) return;
    const totalStandardMs = _ieLastStudy.totalStandardMs;
    if (!(totalStandardMs > 0)) return;

    if (ie.flow === 'ct') {
        // Cycle Time observation → totalMin + totalTime + totalCount so the
        // main form recomputes Actual Efficiency against whichever SAM is
        // already in samInput. `totalStandardMs` here equals sum-of-means
        // per piece (RF=1, allowance=0 in CT), so total observed time = that
        // × pieces observed.
        const pieces = Math.max(1, ie.rounds);
        const totalMs = totalStandardMs * pieces;
        const totalSec2 = Math.round(totalMs / 10) / 100;
        const mins = Math.floor(totalSec2 / 60);
        const secs = Math.round((totalSec2 - mins * 60) * 100) / 100;
        const g = id => document.getElementById(id);
        if (g('totalMin'))   g('totalMin').value   = mins;
        if (g('totalTime'))  g('totalTime').value  = secs;
        if (g('totalCount')) g('totalCount').value = pieces;
        calculateAll();
        gaTrack('ie_save_ct', {
            total_ct_min: +(totalMs / 60000).toFixed(4),
            pieces,
            elements:    ie.elements.length,
        });
        closeStopwatchModal();
        return;
    }

    // SAM flow (default): write per-piece standard time to samInput.
    const totalStMin = totalStandardMs / 60000;
    // Route: SAM must be in minutes (Standard Time is a per-piece minute value).
    // Switch unit to 'min' first (no conversion) so the field's meaning is
    // clear, then write the value and trigger the full recalc pipeline.
    setSamUnit('min', false);
    const samEl = document.getElementById('samInput');
    if (samEl) {
        samEl.value = trimNum(totalStMin);
        samEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    gaTrack('ie_save_sam', {
        total_st_min: +totalStMin.toFixed(4),
        elements:     ie.elements.length,
        cycles:       ie.rounds,
        allowance:    _ieLastStudy.totalAllowancePct,
    });
    closeStopwatchModal();
}

// ---- IE: Rating picker modal ----
let _ieRatingElemIdx = null;
let _ieSamHelpReturnFocus = null;
let _ieCtHelpReturnFocus = null;

export function openIeSamHelp() {
    const modal = document.getElementById('ieSamHelpModal');
    if (!modal) return;
    _ieSamHelpReturnFocus = document.activeElement;
    modal.style.display = 'flex';
    modal.querySelector('[data-action="ie-sam-help-close"]')?.focus({ preventScroll: true });
}

export function closeIeSamHelp() {
    const modal = document.getElementById('ieSamHelpModal');
    if (modal) modal.style.display = 'none';
    if (_ieSamHelpReturnFocus instanceof HTMLElement && _ieSamHelpReturnFocus.isConnected) {
        _ieSamHelpReturnFocus.focus({ preventScroll: true });
    }
    _ieSamHelpReturnFocus = null;
}

export function openIeCtHelp() {
    const modal = document.getElementById('ieCtHelpModal');
    if (!modal) return;
    _ieCtHelpReturnFocus = document.activeElement;
    modal.style.display = 'flex';
    modal.querySelector('[data-action="ie-ct-help-close"]')?.focus({ preventScroll: true });
}

export function closeIeCtHelp() {
    const modal = document.getElementById('ieCtHelpModal');
    if (modal) modal.style.display = 'none';
    if (_ieCtHelpReturnFocus instanceof HTMLElement && _ieCtHelpReturnFocus.isConnected) {
        _ieCtHelpReturnFocus.focus({ preventScroll: true });
    }
    _ieCtHelpReturnFocus = null;
}

// Which Westinghouse field goes with which element key + code universe.
const _IE_RATING_FIELDS = [
    { key: 'ws',   table: 'skill',       codes: Object.keys(WESTINGHOUSE.skill) },
    { key: 'we',   table: 'effort',      codes: Object.keys(WESTINGHOUSE.effort) },
    { key: 'wc',   table: 'conditions',  codes: Object.keys(WESTINGHOUSE.conditions) },
    { key: 'wcon', table: 'consistency', codes: Object.keys(WESTINGHOUSE.consistency) },
];

export function openIeRatingModal(idx) {
    idx = Number(idx);
    if (!Number.isFinite(idx) || idx < 0 || idx >= ie.elements.length) return;
    _ieRatingElemIdx = idx;
    const elem = ie.elements[idx];
    const modal = document.getElementById('ieRatingModal');
    if (!modal) return;
    const titleEl = document.getElementById('ieRatingTitle');
    const rawName = _ieElemLabel(elem, idx + 1);
    const elementTitle = titleEl?.querySelector('.ie-rating-heading-element');
    if (elementTitle) elementTitle.textContent = rawName;
    _ieRenderRatingLists();
    _ieRefreshRatingSummary();
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    gaTrack('ie_open_rating', { element: idx, was_rated: !!elem.rated });
}

export function closeIeRatingModal() {
    const modal = document.getElementById('ieRatingModal');
    if (modal) modal.style.display = 'none';
    document.body.style.overflow = 'hidden';   // sw modal is still open
    _ieRatingElemIdx = null;
    // Result table + totals must reflect any rating change the user made.
    if (ie.finalized) ieRenderResult();
}

// Render the 4 code lists inside the picker. Each button carries data-ie-rp
// with the field key + code so the delegated click handler can route it.
function _ieRenderRatingLists() {
    const elem = ie.elements[_ieRatingElemIdx];
    if (!elem) return;
    const noneBtn = document.querySelector('.ie-rating-none-btn');
    if (noneBtn) noneBtn.classList.toggle('ie-rating-none-active', !elem.rated);

    _IE_RATING_FIELDS.forEach(({ key, table, codes }) => {
        const list = document.getElementById(`ieRatingList_${key}`);
        if (!list) return;
        const active = elem[key];
        list.innerHTML = codes.map(code => {
            const val = WESTINGHOUSE[table][code];
            const sign = val > 0 ? '+' : (val < 0 ? '' : ' ');   // + for positive, blank for zero
            const slug = WESTINGHOUSE_LABELS[table][code];
            const label = _ieEsc(t(`ie_rating_lbl_${slug}`));
            const isActive = elem.rated && active === code;
            return `<button type="button" class="ie-rating-cell${isActive ? ' active' : ''}"
                data-ie-rp="${key}" data-ie-rp-code="${code}">
                <span class="ie-rating-val">${sign}${val.toFixed(2)}</span>
                <span class="ie-rating-code">${code}</span>
                <span class="ie-rating-lbl">${label}</span>
            </button>`;
        }).join('');
    });
}

function _ieRefreshRatingSummary() {
    const elem = ie.elements[_ieRatingElemIdx];
    if (!elem) return;
    const rf = elem.rated ? ratingFactor(elem) : 1;
    const el = document.getElementById('ieRatingSummary');
    if (el) el.textContent = elem.rated ? `${(rf * 100).toFixed(0)}%` : t('ie_rating_btn_unrated');
}

// User tapped a code cell — record it, mark rated, refresh visuals.
export function ieRatingPick(field, code) {
    if (_ieRatingElemIdx === null) return;
    const elem = ie.elements[_ieRatingElemIdx];
    if (!elem || !field || !code) return;
    if (!_IE_RATING_FIELDS.some(f => f.key === field)) return;
    elem[field] = code;
    elem.rated = true;
    _ieRenderRatingLists();
    _ieRefreshRatingSummary();
    saveIEState();
    gaTrack('ie_pick_rating', { element: _ieRatingElemIdx, field, code });
}

// "ไม่ระบุ Rating" — reset to Normal Pace (RF=1.00).
export function ieRatingNone() {
    if (_ieRatingElemIdx === null) return;
    const elem = ie.elements[_ieRatingElemIdx];
    if (!elem) return;
    elem.rated = false;
    // Keep the codes as D/D/D/D so if the user re-rates later they see a sane
    // starting point. `rated:false` is what tells the compute layer to use 1.00.
    elem.ws = 'D'; elem.we = 'D'; elem.wc = 'D'; elem.wcon = 'D';
    _ieRenderRatingLists();
    _ieRefreshRatingSummary();
    saveIEState();
    gaTrack('ie_pick_rating', { element: _ieRatingElemIdx, field: 'none', code: 'none' });
}

// Delegated click for the rating cell buttons + backdrop dismiss.
document.getElementById('ieRatingModal')?.addEventListener('click', e => {
    if (e.target.id === 'ieRatingModal') { closeIeRatingModal(); return; }
    const btn = e.target.closest('[data-ie-rp]');
    if (!btn) return;
    ieRatingPick(btn.dataset.ieRp, btn.dataset.ieRpCode);
});

// Bind the setup panel's inputs + preset selects (delegated so re-rendered
// rows keep working).
document.getElementById('ieSetupPanel')?.addEventListener('input', _ieOnSetupInput);
document.getElementById('ieSetupPanel')?.addEventListener('change', _ieOnSetupChange);

// ---- Export / Print ----
export function printReport() {
    gaTrack('print_report');

    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const dateStr = `${pad(now.getDate())}-${pad(now.getMonth() + 1)}-${now.getFullYear()}`;
    const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const display = `${dateStr} ${timeStr}`;
    
    // ตั้งชื่อไฟล์ (ระวังการใช้อักขระพิเศษในชื่อไฟล์ OS อาจจะไม่ยอมรับ)
    const filename = `CSA Evaluation - ${dateStr} ${timeStr.replace(':', '-')}`;

    const dateEl = document.getElementById('printDate');
    if (dateEl) dateEl.textContent = `CSA Evaluation · ${display}`;

    // 1. เก็บชื่อเดิม และตั้งชื่อใหม่
    const originalTitle = document.title;
    document.title = filename;

    // 2. สร้างฟังก์ชันทำความสะอาด (Cleanup Function)
    const restoreTitle = () => {
        document.title = originalTitle;
        // ทำลาย Event ทิ้งเมื่อใช้งานเสร็จ เพื่อป้องกัน Memory Leak
        window.removeEventListener('afterprint', restoreTitle); 
    };

    // 3. ผูก Event เข้ากับเบราว์เซอร์
    window.addEventListener('afterprint', restoreTitle);
    
    // 4. สั่ง Print
    window.print();
}

// Export current evaluation as bilingual CSV (TH + EN column headers).
// Opens in Excel with Thai characters intact (UTF-8 BOM is prepended by csvBuild).
export function exportCSV() {
    gaTrack('export_csv');

    const g   = id => document.getElementById(id);
    const val = id => (g(id)?.value ?? g(id)?.textContent ?? '').trim();
    const num = id => {
        // Strip trailing unit text (e.g. "89 %", "7 ชิ้น/ชม.") — keep the number.
        const raw = val(id);
        const m = raw.match(/^-?[0-9]+(?:[.,][0-9]+)?/);
        return m ? m[0] : raw;
    };

    const now  = new Date();
    const pad  = n => String(n).padStart(2, '0');
    const ts   = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())} `
               + `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const fileTs = ts.replace(/[: ]/g, '-');

    // Rows — [Field (TH), Field (EN), Value, Unit]
    const rows = [
        ['ฟิลด์', 'Field', 'ค่า / Value', 'หน่วย / Unit'],
        ['วันที่-เวลา', 'Timestamp', ts, ''],
        ['เวอร์ชันแอป', 'App version', 'v' + APP_VERSION, ''],
        [],
        ['— ตั้งเป้าหมาย', '— Set Target', '', ''],
        ['ค่า SAM', 'SAM Value', val('samInput'), samUnit === 'sec' ? 'วินาที / sec' : 'นาที / min'],
        ['เป้าหมายประสิทธิภาพ', 'Target Efficiency', val('effTargetInput'), '%'],
        ['เป้าหมายชิ้นงาน', 'Target Output', num('targetDisplay'), 'ชิ้น/ชม. / pcs/hr'],
        ['ค่า Cycle Time ใหม่', 'New Cycle Time', num('newSamDisplay'), samUnit === 'sec' ? 'วินาที / sec' : 'นาที / min'],
        [],
        ['— บันทึกผลงานจริง', '— Record Actual Results', '', ''],
        ['เวลารวม (นาที)', 'Total Time (Min)', val('totalMin'), 'นาที / min'],
        ['เวลารวม (วินาที)', 'Total Time (Sec)', val('totalTime'), 'วินาที / sec'],
        ['จำนวน (รอบ)', 'Count (Rounds)', val('totalCount'), 'รอบ / rounds'],
        ['เวลาต่อรอบ (วินาที)', 'Cycle Time (Sec)', num('avgTimeSec'), 'วินาที / sec'],
        ['เวลาต่อรอบ (นาที)', 'Cycle Time (Min)', num('avgTimeMin'), 'นาที / min'],
        ['ประสิทธิภาพจริง', 'Actual Efficiency', num('actualEffPerc'), '%'],
        ['ประสิทธิภาพจริง (ชิ้น/ชม.)', 'Actual Output', num('actualPcs'), 'ชิ้น/ชม. / pcs/hr'],
        [],
        ['— คุณภาพ', '— Quality', '', ''],
        ['จำนวนที่ผ่าน', 'Passed Qty', val('passQty'), 'ชิ้น / pcs'],
        ['จำนวนที่ไม่ผ่าน', 'Failed Qty', val('failQty'), 'ชิ้น / pcs'],
        ['อัตราการผ่าน', 'Pass Rate', num('passRate'), '%'],
        [],
        ['— วางแผนการฝึก', '— Training Plan', '', ''],
        ['ระยะเวลาการฝึก', 'Training Duration', val('duration'), 'วัน-ชม. / days-hrs'],
    ];

    const csv  = csvBuild(rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `CSA-Evaluation-${fileTs}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Revoke on the next tick — the browser has already started the download.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    showToast(currentLang === 'th' ? '📄 ดาวน์โหลด CSV แล้ว' : '📄 CSV downloaded');
}

// --- 3. Translations ---
// The `translations` object lives in translations.js (loaded before this
// file in index.html) so it can be lookup / fallback tested from Node
// and so this file stays focused on behaviour, not data.

// Inline SVG flags render identically on every platform — Chrome on Windows
// falls back to text pairs (TH / US / VN / LA) for the regional-indicator
// emojis because the system emoji font lacks flag glyphs.
export const FLAG_SVG = {
    th: '<svg viewBox="0 0 60 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect fill="#A51931" width="60" height="6.7"/><rect fill="#F4F5F8" y="6.7" width="60" height="6.6"/><rect fill="#2D2A4A" y="13.3" width="60" height="13.4"/><rect fill="#F4F5F8" y="26.7" width="60" height="6.6"/><rect fill="#A51931" y="33.3" width="60" height="6.7"/></svg>',
    en: '<svg viewBox="0 0 60 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect fill="#B22234" width="60" height="40"/><g fill="#fff"><rect y="3.08" width="60" height="3.08"/><rect y="9.23" width="60" height="3.08"/><rect y="15.38" width="60" height="3.08"/><rect y="21.54" width="60" height="3.08"/><rect y="27.69" width="60" height="3.08"/><rect y="33.85" width="60" height="3.08"/></g><rect fill="#3C3B6E" width="24" height="21.54"/></svg>',
    vn: '<svg viewBox="0 0 60 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect fill="#DA251D" width="60" height="40"/><polygon fill="#FF0" points="30,10 33.53,20.85 44.94,20.85 35.71,27.55 39.24,38.4 30,31.7 20.76,38.4 24.29,27.55 15.06,20.85 26.47,20.85"/></svg>',
    la: '<svg viewBox="0 0 60 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect fill="#CE1126" width="60" height="40"/><rect fill="#002868" y="10" width="60" height="20"/><circle fill="#fff" cx="30" cy="20" r="6.7"/></svg>',
};

const LANG_META = {
    th: { flag: FLAG_SVG.th, name: 'ไทย' },
    en: { flag: FLAG_SVG.en, name: 'English' },
    vn: { flag: FLAG_SVG.vn, name: 'Tiếng Việt' },
    la: { flag: FLAG_SVG.la, name: 'ລາວ' },
};

// pcsPerHr + t() live in state.js so chart.js / history.js / tutorial.js can
// import them without a circular dependency on this file.

// Chart state + renderer live in chart.js — see that file for _chartCache,
// _chartAnimated, chartMode, setChartMode, renderChartFromCache, renderSVGChart.

function setResultUnit(id, value, unit) {
    const el = document.getElementById(id);
    el.dataset.csvValue = String(value);
    el.textContent = '';
    el.append(formatResultNumber(value));
    const u = document.createElement('span');
    u.className = 'result-unit';
    u.textContent = unit;
    el.append(u);
}

function clearResult(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = '';
    delete el.dataset.csvValue;
}

export function formatResultNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return String(value);
    if (resultPrecision === 'up') return String(Math.ceil(number));
    if (resultPrecision === 'down') return String(Math.floor(number));
    return number.toFixed(Number(resultPrecision));
}

export function setResultPrecision(preset) {
    if (!RESULT_PRECISION_PRESETS.has(preset) || preset === resultPrecision) return;
    resultPrecision = preset;
    try { localStorage.setItem(STORAGE_KEY_RESULT_PRECISION, preset); } catch {}
    calculateAll();
    _flushHeavyUpdate();
}

function renderResultPrecisionDetails(preset) {
    const isIntegerMode = preset === 'up' || preset === 'down';
    const mode = isIntegerMode ? preset : 'digits';
    const desc = document.getElementById('precisionModalDesc');
    const formula = document.getElementById('precisionModalFormula');
    if (desc) {
        desc.textContent = t(`precision_desc_${mode}`).replaceAll('{d}', String(preset));
    }
    if (formula) {
        formula.textContent = t(`precision_formula_${mode}`).replaceAll('{d}', isIntegerMode ? '' : String(preset));
    }
}

export function openResultPrecisionModal() {
    const modal = document.getElementById('resultPrecisionModal');
    const select = document.getElementById('precisionModalSelect');
    if (!modal || !select) return;
    select.value = resultPrecision;
    renderResultPrecisionDetails(select.value);
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
}

export function closeResultPrecisionModal() {
    const modal = document.getElementById('resultPrecisionModal');
    if (!modal) return;
    modal.style.display = 'none';
    document.body.style.overflow = '';
}

function confirmResultPrecision() {
    const select = document.getElementById('precisionModalSelect');
    if (select) setResultPrecision(select.value);
    closeResultPrecisionModal();
}

document.getElementById('precisionModalSelect')?.addEventListener('change', event => {
    renderResultPrecisionDetails(event.target.value);
});
document.getElementById('resultPrecisionCloseBtn')?.addEventListener('click', closeResultPrecisionModal);
document.getElementById('resultPrecisionCancelBtn')?.addEventListener('click', closeResultPrecisionModal);
document.getElementById('resultPrecisionApplyBtn')?.addEventListener('click', confirmResultPrecision);
document.getElementById('resultPrecisionModal')?.addEventListener('click', event => {
    if (event.target.id === 'resultPrecisionModal') closeResultPrecisionModal();
});

// --- 4. Training Grid: generated dynamically inside calculateAll() ---

// --- 5. Language ---
export function changeLanguage(lang) {
    if (!translations[lang]) return;
    gaTrack('change_language', { language: lang });
    setCurrentLang(lang);
    try { localStorage.setItem('csa_lang', lang); } catch {}
    document.documentElement.lang = lang;

    // body content
    document.querySelectorAll('.lang-text').forEach(el => {
        const key = el.getAttribute('data-key');
        if (translations[lang][key]) el.innerText = translations[lang][key];
    });

    document.querySelectorAll('#precisionModalSelect option[data-i18n-option]').forEach(option => {
        const key = option.dataset.i18nOption;
        if (translations[lang][key]) option.textContent = translations[lang][key];
    });
    if (document.getElementById('resultPrecisionModal')?.style.display === 'flex') {
        renderResultPrecisionDetails(document.getElementById('precisionModalSelect').value);
    }

    // placeholder attributes
    document.querySelectorAll('[data-key-placeholder]').forEach(el => {
        const key = el.getAttribute('data-key-placeholder');
        if (translations[lang][key]) el.placeholder = translations[lang][key];
    });

    document.querySelectorAll('[data-key-aria-label]').forEach(el => {
        const key = el.getAttribute('data-key-aria-label');
        if (translations[lang][key]) el.setAttribute('aria-label', translations[lang][key]);
    });
    document.querySelectorAll('[data-key-title]').forEach(el => {
        const key = el.getAttribute('data-key-title');
        if (translations[lang][key]) el.setAttribute('title', translations[lang][key]);
    });

    // Recovery values include translated time units and a translated verdict.
    calculateDailyCapacityUI();
    if (document.getElementById('restTimePanel')?.style.display !== 'none') calculateRestTimeUI();

    // training day labels (generated dynamically)
    document.querySelectorAll('.day-label').forEach((el, idx) => {
        el.innerText = `${t('day_unit')} ${idx + 1}`;
    });

    // Trigger flag (inline SVG from FLAG_SVG — constant we author, XSS-safe)
    const flagEl = document.getElementById('currentFlag');
    if (flagEl) flagEl.innerHTML = FLAG_SVG[lang];
    // Screen readers announce the current language via the trigger's aria-label
    document.getElementById('actionsTrigger')?.setAttribute('aria-label', `Menu — ${LANG_META[lang].name}`);
    // Active state on the language pills inside the actions menu
    document.querySelectorAll('.lang-option').forEach(opt => {
        opt.classList.toggle('active', opt.dataset.lang === lang);
    });

    calculateAll(); // refresh pcs unit
    _flushHeavyUpdate(); // re-render training grid now so units match the new language
    swUpdateUI();
    // Re-render Time Study readouts (their text is built from t() at render time)
    if (document.getElementById('swStatsPanel')?.style.display === 'block') tsRecalculate();
    if (document.getElementById('tsConfigModal')?.style.display === 'flex') renderTTable();
    // IE mode UI is JS-rendered via t() at render time — re-render the visible panel.
    if (sw.mode === 'ie' && document.getElementById('swModal')?.style.display === 'flex') {
        if (!ie.setupDone) ieRenderSetup();
        else if (ie.finalized) ieRenderResult();
        else ieRenderCapture();
    }
    if (document.getElementById('ieRatingModal')?.style.display === 'flex' && _ieRatingElemIdx !== null) {
        // Reopen to refresh title + qualitative labels — same element index.
        openIeRatingModal(_ieRatingElemIdx);
    }
    // Tutorial content is rendered from JS (L() picks the language) — re-render if open.
    tutorialOnLangChange();
}

// ---- Actions overflow menu ----
// One trigger button collapses every header action (language / export /
// history / install / theme / reset). Opens on tap, closes on outside tap
// or Escape. Language pills stay OPEN after switching (so the user can see
// which flag became active); everything else auto-closes on selection.
export function toggleActionsMenu() {
    const m = document.getElementById('actionsMenu');
    const open = m.classList.toggle('open');
    document.getElementById('actionsTrigger')?.setAttribute('aria-expanded', open);
}
export function closeActionsMenu() {
    const m = document.getElementById('actionsMenu');
    m?.classList.remove('open');
    document.getElementById('actionsTrigger')?.setAttribute('aria-expanded', 'false');
}

export function resetForm() {
    ['samInput','passQty','failQty','duration'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = "";
    });
    const effEl = document.getElementById('effTargetInput');
    if (effEl) effEl.value = '60';
    setSamUnit('min', false);   // back to the default unit (no value conversion)
    resetTimer();               // restores totals + runs calculateAll()/save
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// --- 5b. Form Auto-save / Restore ---
function saveFormState() {
    try {
        const state = {};
        FORM_FIELD_IDS.forEach(id => {
            const el = document.getElementById(id);
            if (el) state[id] = el.value;
        });
        state.__samUnit = samUnit;
        localStorage.setItem(STORAGE_KEY_FORM, JSON.stringify(state));
    } catch (_) { /* private browsing / quota exceeded — skip silently */ }
}

export function restoreFormState() {
    const effEl = document.getElementById('effTargetInput');
    try {
        const raw = localStorage.getItem(STORAGE_KEY_FORM);
        if (!raw) {
            if (effEl) effEl.value = '60';
            return;
        }
        const state = JSON.parse(raw);
        FORM_FIELD_IDS.forEach(id => {
            const el = document.getElementById(id);
            if (el && state[id] !== undefined) el.value = state[id];
        });
        if (effEl && (state.effTargetInput === undefined || state.effTargetInput === '')) {
            effEl.value = '60';
        }
        if (state.__samUnit === 'min' || state.__samUnit === 'sec') {
            samUnit = state.__samUnit;
        }
        updateSamUnitUI();
    } catch (_) { /* corrupt/unavailable storage — start fresh */
        if (effEl) effEl.value = '60';
    }
    // Reflect the persisted train-curve pick in the pill toggle. Cheap to call
    // regardless of whether the storage read above succeeded.
    renderTrainCurveToggle();
}

// --- 5c. History Storage moved to history.js ---

// --- 5d. SAM Unit (min / sec) ---
// Format a number for display: trim trailing zeros, cap at 4 decimals.
function trimNum(n) {
    return parseFloat(n.toFixed(4)).toString();
}

// SAM value in minutes, regardless of the unit the user is typing in.
export function getSamMinutes() {
    const raw = parseNum(document.getElementById('samInput').value) || 0;
    return samUnit === 'sec' ? raw / 60 : raw;
}

// Switch the SAM input between minutes and seconds. When `convert` is true
// (a user click) the typed value is converted so the underlying SAM is
// unchanged; on restore we pass false to keep the already-stored value.
export function setSamUnit(unit, convert = true) {
    if (unit !== 'min' && unit !== 'sec') return;
    if (convert && unit !== samUnit) {
        const el  = document.getElementById('samInput');
        const raw = parseNum(el.value);
        if (!isNaN(raw)) {
            el.value = trimNum(unit === 'sec' ? raw * 60 : raw / 60);
        }
    }
    samUnit = unit;
    updateSamUnitUI();
    if (convert) calculateAll();
}

function updateSamUnitUI() {
    const isSec = samUnit === 'sec';
    document.getElementById('samUnitBtnMin')?.classList.toggle('active', !isSec);
    document.getElementById('samUnitBtnSec')?.classList.toggle('active', isSec);
}

// --- 6. Core Calculation ---
export function calculateAll() {
    const getValue = id => parseNum(document.getElementById(id).value) || 0;

    const sam        = getSamMinutes();
    const effTarget  = getValue('effTargetInput');
    const totalMin   = getValue('totalMin');
    const totalTime  = getValue('totalTime');
    const totalCount = getValue('totalCount');
    const passQty    = getValue('passQty');
    const failQty    = getValue('failQty');
    const duration   = getValue('duration');

    // 1. Target
    const targetDisplay = document.getElementById('targetDisplay');
    const targetPcsVal  = pcsFromEff(sam, effTarget);
    if (targetPcsVal > 0) {
        setResultUnit('targetDisplay', targetPcsVal, pcsPerHr[currentLang] || 'pcs/hr');
    } else {
        targetDisplay.textContent = '';
    }

    // 1b. New SAM — target cycle time to reach the target efficiency,
    //     shown in whichever unit the SAM input is currently in.
    const newSamDisplay = document.getElementById('newSamDisplay');
    if (newSamDisplay) {
        const newSamMin = newSamFromEff(sam, effTarget);
        newSamDisplay.textContent = '';
        if (newSamMin !== null) {
            const val  = samUnit === 'sec' ? newSamMin * 60 : newSamMin;
            setResultUnit('newSamDisplay', val.toFixed(2), t(samUnit === 'sec' ? 'unit_sec' : 'unit_min'));
        }
    }

    // 2. Actual
    let currentActualEff = 0;
    const avgMin = calcAvgMin(totalMin, totalTime, totalCount);
    if (avgMin !== null) {
        // Show the exact cycle time (2 decimals) — efficiency + pcs below are
        // computed from the same unrounded avgMin, so the displayed seconds now
        // reconcile with them instead of being ceil'd up out of agreement.
        setResultUnit('avgTimeSec', (avgMin * 60).toFixed(2), t('unit_sec'));
        setResultUnit('avgTimeMin', avgMin.toFixed(2), t('unit_min'));
        const eff = calcActualEff(sam, avgMin);
        if (eff !== null) {
            currentActualEff = eff;
            document.getElementById('actualEffPerc').value = `${formatResultNumber(currentActualEff)} %`;
            setResultUnit('actualPcs', calcActualPcsPerHr(avgMin), pcsPerHr[currentLang] || 'pcs/hr');
            // Ambient status tint — how does actual compare to target?
            const effStatus = statusForEfficiency(currentActualEff, effTarget);
            setStatus('actualEffPerc', effStatus);
            setStatus('actualPcs',     effStatus);
        } else {
            document.getElementById('actualEffPerc').value = '';
            document.getElementById('actualPcs').textContent = '';
            setStatus('actualEffPerc', null);
            setStatus('actualPcs', null);
        }
    } else {
        document.getElementById('actualEffPerc').value = '';
        ['avgTimeSec','avgTimeMin','actualPcs'].forEach(id => {
            document.getElementById(id).textContent = '';
        });
        setStatus('actualEffPerc', null);
        setStatus('actualPcs', null);
    }

    // 3. Quality
    const totalQty  = passQty + failQty;
    const passRate  = calcPassRate(passQty, failQty);
    document.getElementById('passRate').value = passRate !== null ? `${passRate} %` : "";
    setStatus('passRate', passRate !== null ? statusForPassRate(passRate) : null);
    if (!_tracked.quality && totalQty > 0) {
        _tracked.quality = true;
        gaTrack('use_quality_section');
    }

    // 4. Training Plan + form auto-save — the expensive DOM work (rebuilding
    //    up to 18 training cards + the SVG chart + a synchronous localStorage
    //    write) is debounced so a burst of keystrokes on a low-end Android
    //    doesn't rebuild the DOM on every character. Sections 1–3 above are
    //    just a handful of text writes and stay immediate.
    _scheduleHeavyUpdate({ sam, effTarget, currentActualEff, duration });
}

let _heavyTimer = null;
let _heavyPending = null;

function _scheduleHeavyUpdate(args) {
    _heavyPending = args;
    if (_heavyTimer) clearTimeout(_heavyTimer);
    _heavyTimer = setTimeout(_runHeavyUpdate, 150);
}

// Flush immediately — used at init/language-change (so the page paints complete)
// and on page-hide (so the last keystroke is never lost to the debounce).
export function _flushHeavyUpdate() {
    if (_heavyTimer) { clearTimeout(_heavyTimer); _heavyTimer = null; }
    if (_heavyPending) _runHeavyUpdate();
}

function _runHeavyUpdate() {
    _heavyTimer = null;
    if (!_heavyPending) return;
    const { sam, effTarget, currentActualEff, duration } = _heavyPending;

    const gap    = effTarget - currentActualEff;
    const tGrid  = document.getElementById('trainingGrid');
    const tChart = document.getElementById('learningChart');

    if (tGrid) {
        if (sam > 0 && currentActualEff > 0 && duration > 0 && gap > 0) {
            if (!_tracked.training) {
                _tracked.training = true;
                gaTrack('use_training_plan', { days: Math.min(duration, MAX_TRAINING_DAYS)|0 });
            }
            const days      = Math.min(duration, MAX_TRAINING_DAYS);
            const chartData = [];
            let   cardsHtml = '';

            for (let i = 1; i <= days; i++) {
                const { eff: dayEff, pcs: dayPcs } = calcTrainingDay(currentActualEff, gap, duration, i, sam, trainCurve);
                chartData.push({ day: i, eff: dayEff, pcs: dayPcs });
                cardsHtml += `
                <div class="day-card filled">
                    <label class="day-label">${t('day_unit')} ${i}</label>
                    <div class="day-card-body">
                        <span class="day-eff">${formatResultNumber(dayEff)}%</span>
                        <span class="day-pcs">${formatResultNumber(dayPcs)} ${pcsPerHr[currentLang] || 'pcs/hr'}</span>
                    </div>
                </div>`;
            }

            tGrid.innerHTML = cardsHtml;

            setChartCache({
                data:       chartData,
                targetPcs:  pcsFromEff(sam, effTarget),
                effTarget,
                currentEff: currentActualEff,
                currentPcs: pcsFromEff(sam, currentActualEff),
            });
            renderChartFromCache();
        } else {
            const showDesktopPreview = window.matchMedia('(min-width: 1024px)').matches;
            tGrid.innerHTML = showDesktopPreview
                ? Array.from({ length: 12 }, () => `
                    <div class="day-card day-card-placeholder" aria-hidden="true">
                        <span class="day-placeholder-line day-placeholder-label"></span>
                        <div class="day-card-body">
                            <span class="day-placeholder-line day-placeholder-eff"></span>
                            <span class="day-placeholder-line day-placeholder-pcs"></span>
                        </div>
                    </div>`).join('')
                : '';
            setChartCache({ data: [], targetPcs: 0, effTarget: 0 });
            resetChartAnimation();  // arm the draw-in animation for the next time
            if (tChart) renderChartFromCache();
        }
    }

    saveFormState();
}

// --- 7. Learning Curve Chart moved to chart.js ---

// --- 8. Google Forms Integration ---
// Google Forms only accepts mode:'no-cors' so we can NEVER verify server-side
// success from the browser — every fetch() resolves opaquely. The real fix is
// a Cloudflare Worker / Supabase Edge Function that proxies + rate-limits +
// returns real ACKs. Until that ships, the best we can do is detect *network
// unavailability* and queue for the next `online` event so factory users
// who fill in feedback offline don't silently lose it.
async function sendToGoogleForms(rating, message, email) {
    const body = new URLSearchParams({
        [GFORM.entry.rating]:  String(rating || '-'),
        [GFORM.entry.message]: message,
        [GFORM.entry.email]:   email || '-',
    });
    await fetch(GFORM.url, { method: 'POST', mode: 'no-cors', body });
}

// ---- Feedback offline queue ----
const FEEDBACK_QUEUE_KEY = 'csa_feedback_queue_v1';
const FEEDBACK_QUEUE_MAX = 20;

function loadFeedbackQueue() {
    try {
        const raw = localStorage.getItem(FEEDBACK_QUEUE_KEY);
        const q = raw ? JSON.parse(raw) : [];
        return Array.isArray(q) ? q : [];
    } catch { return []; }
}
function saveFeedbackQueue(q) {
    try { localStorage.setItem(FEEDBACK_QUEUE_KEY, JSON.stringify(q)); } catch {}
}
function queueFeedback(entry) {
    const q = loadFeedbackQueue();
    q.push({ ...entry, queuedAt: Date.now(), id: `f_${Date.now()}_${Math.random().toString(36).slice(2)}` });
    // Cap oldest-first to keep localStorage bounded
    if (q.length > FEEDBACK_QUEUE_MAX) q.splice(0, q.length - FEEDBACK_QUEUE_MAX);
    saveFeedbackQueue(q);
    gaTrack('feedback_queued');
}
let _feedbackDrainPromise = null;
export function drainFeedbackQueue() {
    if (_feedbackDrainPromise) return _feedbackDrainPromise;
    if (!navigator.onLine) return Promise.resolve();
    _feedbackDrainPromise = (async () => {
        const batch = loadFeedbackQueue();
        if (!batch.length) return;
        const remaining = [];
        for (const entry of batch) {
            try { await sendToGoogleForms(entry.rating, entry.message, entry.email); }
            catch (_) { remaining.push(entry); }
        }
        // A new submission may have joined the queue while these requests
        // were in flight. Preserve it when writing the drain result.
        const key = entry => entry.id || JSON.stringify(entry);
        const attempted = new Set(batch.map(key));
        const added = loadFeedbackQueue().filter(entry => !attempted.has(key(entry)));
        saveFeedbackQueue([...remaining, ...added].slice(-FEEDBACK_QUEUE_MAX));
        const sent = batch.length - remaining.length;
        if (sent > 0) gaTrack('feedback_queue_drained', { sent });
    })().finally(() => { _feedbackDrainPromise = null; });
    return _feedbackDrainPromise;
}

// Drain whenever the browser reports connectivity restored.
window.addEventListener('online', drainFeedbackQueue);

// ---- PWA install ----
// Chrome/Edge/Android fire `beforeinstallprompt`. We stash the event, then
// reveal the header install chip once the user has opened the app more than
// once (avoids nagging on the first visit). Fully silent on iOS Safari and
// on browsers that never send the event.
let _pwaPrompt = null;
const SESSION_COUNT_KEY = 'csa_session_count';

export function _bumpSessionCount() {
    try {
        const n = (parseInt(localStorage.getItem(SESSION_COUNT_KEY)) || 0) + 1;
        localStorage.setItem(SESSION_COUNT_KEY, String(n));
        return n;
    } catch { return 1; }
}
function _shouldOfferInstall() {
    // Already installed as a standalone PWA? Never re-offer.
    if (window.matchMedia('(display-mode: standalone)').matches) return false;
    if (window.navigator.standalone === true) return false;   // iOS PWA
    const n = parseInt(localStorage.getItem(SESSION_COUNT_KEY)) || 0;
    return n >= 2;
}

window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    _pwaPrompt = e;
    const btn = document.getElementById('installMenuItem');
    if (btn && _shouldOfferInstall()) btn.style.display = '';
});

window.addEventListener('appinstalled', () => {
    gaTrack('pwa_installed');
    _pwaPrompt = null;
    const btn = document.getElementById('installMenuItem');
    if (btn) btn.style.display = 'none';
});

export async function pwaInstall() {
    if (!_pwaPrompt) return;
    gaTrack('pwa_install_click');
    _pwaPrompt.prompt();
    const { outcome } = await _pwaPrompt.userChoice;
    gaTrack('pwa_install_choice', { outcome });
    _pwaPrompt = null;
    const btn = document.getElementById('installMenuItem');
    if (btn) btn.style.display = 'none';
}

// ---- First-run onboarding tour ----
const ONBOARDED_KEY = 'csa_onboarded_v1';
let _onboardStep = 0;

export function showOnboardingIfNeeded() {
    try { if (localStorage.getItem(ONBOARDED_KEY)) return; } catch { return; }
    const ov = document.getElementById('onboardingOverlay');
    if (!ov) return;
    _onboardStep = 0;
    _renderOnboardStep();
    ov.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    gaTrack('onboarding_shown');
}
function _renderOnboardStep() {
    const screens = document.querySelectorAll('.onboard-screen');
    const dots    = document.querySelectorAll('.onboard-dot');
    screens.forEach((s, i) => { s.hidden = i !== _onboardStep; });
    dots.forEach   ((d, i) => d.classList.toggle('active', i === _onboardStep));
    const nextBtn = document.getElementById('onboardNextBtn');
    if (!nextBtn) return;
    const label = nextBtn.querySelector('.lang-text');
    const isLast = _onboardStep === screens.length - 1;
    const key = isLast ? 'ob_start' : 'ob_next';
    label.setAttribute('data-key', key);
    label.textContent = t(key);
}
export function onboardNext() {
    const screens = document.querySelectorAll('.onboard-screen');
    if (_onboardStep >= screens.length - 1) { finishOnboarding(); return; }
    _onboardStep++;
    _renderOnboardStep();
    gaTrack('onboarding_next', { step: _onboardStep });
}
export function finishOnboarding() {
    try { localStorage.setItem(ONBOARDED_KEY, '1'); } catch {}
    const ov = document.getElementById('onboardingOverlay');
    if (ov) ov.style.display = 'none';
    document.body.style.overflow = '';
    gaTrack('onboarding_done', { step: _onboardStep });
}

function showToast(message) {
    const toast = document.createElement('div');
    toast.className = 'toast-notification';
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('toast-show'));
    setTimeout(() => {
        toast.classList.remove('toast-show');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// --- 8. Feedback Modal ---
const feedbackModal     = document.getElementById('feedbackModal');
const closeModalBtn     = document.getElementById('closeModalBtn');
const cancelFeedbackBtn = document.getElementById('cancelFeedbackBtn');
const submitFeedbackBtn = document.getElementById('submitFeedbackBtn');

let currentRating = 0;
const stars = document.querySelectorAll('.star');

stars.forEach(star => {
    star.addEventListener('click', () => {
        currentRating = parseInt(star.dataset.rating);
        document.getElementById('ratingValue').value = currentRating;
        stars.forEach((s, i) => s.classList.toggle('active', i < currentRating));
    });
});

// ---- Confirm modal (custom confirm() replacement) ----
// Reused by any destructive action that needs "are you sure?" — currently
// swDeleteLap. Callback runs only on OK; Cancel/backdrop/ESC dismiss silently.
let _confirmCallback = null;
function showConfirm(title, message, onOk, opts) {
    const modal = document.getElementById('confirmModal');
    if (!modal) { if (onOk) onOk(); return; }
    document.getElementById('confirmTitle').textContent   = title || '';
    document.getElementById('confirmMessage').textContent = message || '';
    const okLabel = document.getElementById('confirmOkLabel');
    if (okLabel) okLabel.textContent = (opts && opts.okLabel) || t('delete');
    _confirmCallback = typeof onOk === 'function' ? onOk : null;
    modal.style.display = 'flex';
}
function hideConfirm() {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.style.display = 'none';
    _confirmCallback = null;
}

export function openFeedbackModal() {
    feedbackModal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
}
export function closeFeedbackModal() {
    feedbackModal.style.display = 'none';
    document.body.style.overflow = '';
    resetFormFeedback();
}
function resetFormFeedback() {
    currentRating = 0;
    stars.forEach(s => s.classList.remove('active'));
    document.getElementById('ratingValue').value  = '';
    document.getElementById('feedbackMessage').value = '';
    document.getElementById('feedbackEmail').value   = '';
}

async function submitFeedback() {
    const rating  = document.getElementById('ratingValue').value;
    const message = document.getElementById('feedbackMessage').value.trim();
    const email   = document.getElementById('feedbackEmail').value.trim();

    if (!message) { alert(t('feedback_required')); return; }

    submitFeedbackBtn.disabled = true;
    submitFeedbackBtn.style.opacity = '0.6';
    const sendLabel = submitFeedbackBtn.querySelector('.lang-text');
    const originalText = sendLabel.innerText;
    sendLabel.innerText = '...';

    let queued = false;
    if (GFORM_ENABLED) {
        if (!navigator.onLine) {
            // Offline right now → queue for the next `online` event
            queueFeedback({ rating, message, email });
            queued = true;
        } else {
            try { await sendToGoogleForms(rating, message, email); }
            catch (_) { queueFeedback({ rating, message, email }); queued = true; }
        }
    }

    closeFeedbackModal();
    showToast(queued
        ? (currentLang === 'th' ? '📨 บันทึกแล้ว จะส่งเมื่อออนไลน์' : '📨 Saved — will send when back online')
        : t('feedback_thanks'));

    submitFeedbackBtn.disabled = false;
    submitFeedbackBtn.style.opacity = '';
    sendLabel.innerText = originalText;
}

// --- 8a2. Formula Modal — show the "how it's calculated" for computed fields.
//     Every entry has titleKey (reuses the field label key) + formula/desc
//     translation keys, and a compute() that reads current inputs to build
//     the "your values" substituted line + the numeric result. compute()
//     returns null when required inputs are missing → we show fx_no_data. ---
const FORMULA_DEFS = {
    target_pcs: {
        titleKey:   'qty_label',
        formulaKey: 'fx_formula_target_pcs',
        descKey:    'fx_desc_target_pcs',
        compute() {
            const sam = getSamMinutes();
            const eff = parseNum(document.getElementById('effTargetInput').value) || 0;
            if (!(sam > 0) || !(eff > 0)) return null;
            const pcs = pcsFromEff(sam, eff);
            return {
                substituted: `(60 ÷ ${trimNum(sam)}) × (${eff} ÷ 100) = ${pcs}`,
                result: `${pcs} ${pcsPerHr[currentLang] || 'pcs/hr'}`,
            };
        },
    },
    new_sam: {
        titleKey:   'new_sam_label',
        formulaKey: 'fx_formula_new_sam',
        descKey:    'fx_desc_new_sam',
        compute() {
            const sam = getSamMinutes();
            const eff = parseNum(document.getElementById('effTargetInput').value) || 0;
            const newSamMin = newSamFromEff(sam, eff);
            if (newSamMin === null) return null;
            const val  = samUnit === 'sec' ? newSamMin * 60 : newSamMin;
            const unit = t(samUnit === 'sec' ? 'unit_sec' : 'unit_min');
            return {
                substituted: `${trimNum(sam)} ÷ (${eff} ÷ 100) = ${newSamMin.toFixed(3)} ${t('unit_min')}`,
                result: `${val.toFixed(2)} ${unit}`,
            };
        },
    },
    avg_sec: {
        titleKey:   'avg_timesec',
        formulaKey: 'fx_formula_avg_sec',
        descKey:    'fx_desc_avg_sec',
        compute() {
            const m = parseNum(document.getElementById('totalMin').value) || 0;
            const s = parseNum(document.getElementById('totalTime').value) || 0;
            const c = parseNum(document.getElementById('totalCount').value) || 0;
            if (!(c > 0) || !(m > 0 || s > 0)) return null;
            const totalSec = m * 60 + s;
            const avgSec   = totalSec / c;
            return {
                substituted: `((${m} × 60) + ${s}) ÷ ${c} = ${avgSec.toFixed(2)}`,
                result: `${avgSec.toFixed(2)} ${t('unit_sec')}`,
            };
        },
    },
    avg_min: {
        titleKey:   'avg_timemin',
        formulaKey: 'fx_formula_avg_min',
        descKey:    'fx_desc_avg_min',
        compute() {
            const m = parseNum(document.getElementById('totalMin').value) || 0;
            const s = parseNum(document.getElementById('totalTime').value) || 0;
            const c = parseNum(document.getElementById('totalCount').value) || 0;
            const avg = calcAvgMin(m, s, c);
            if (avg === null) return null;
            return {
                substituted: `((${m} × 60) + ${s}) ÷ ${c} ÷ 60 = ${avg.toFixed(4)}`,
                result: `${avg.toFixed(2)} ${t('unit_min')}`,
            };
        },
    },
    actual_eff: {
        titleKey:   'actual_eff',
        formulaKey: 'fx_formula_actual_eff',
        descKey:    'fx_desc_actual_eff',
        compute() {
            const sam = getSamMinutes();
            const m = parseNum(document.getElementById('totalMin').value) || 0;
            const s = parseNum(document.getElementById('totalTime').value) || 0;
            const c = parseNum(document.getElementById('totalCount').value) || 0;
            const avg = calcAvgMin(m, s, c);
            const eff = calcActualEff(sam, avg);
            if (eff === null) return null;
            return {
                substituted: `(${trimNum(sam)} ÷ ${avg.toFixed(4)}) × 100 = ${formatResultNumber(eff)}`,
                result: `${formatResultNumber(eff)} %`,
            };
        },
    },
    actual_pcs: {
        titleKey:   'actual_pcs',
        formulaKey: 'fx_formula_actual_pcs',
        descKey:    'fx_desc_actual_pcs',
        compute() {
            const m = parseNum(document.getElementById('totalMin').value) || 0;
            const s = parseNum(document.getElementById('totalTime').value) || 0;
            const c = parseNum(document.getElementById('totalCount').value) || 0;
            const avg = calcAvgMin(m, s, c);
            const pcs = calcActualPcsPerHr(avg);
            if (pcs === null) return null;
            return {
                substituted: `60 ÷ ${avg.toFixed(4)} = ${formatResultNumber(pcs)}`,
                result: `${formatResultNumber(pcs)} ${pcsPerHr[currentLang] || 'pcs/hr'}`,
            };
        },
    },
    pass_rate: {
        titleKey:   'pass_rate',
        formulaKey: 'fx_formula_pass_rate',
        descKey:    'fx_desc_pass_rate',
        compute() {
            const p = parseNum(document.getElementById('passQty').value) || 0;
            const f = parseNum(document.getElementById('failQty').value) || 0;
            const rate = calcPassRate(p, f);
            if (rate === null) return null;
            return {
                substituted: `(${p} ÷ (${p} + ${f})) × 100 = ${rate}`,
                result: `${rate} %`,
            };
        },
    },
};

export function openFormulaModal(key) {
    const def = FORMULA_DEFS[key];
    if (!def) return;
    const modal = document.getElementById('formulaModal');
    if (!modal) return;

    document.getElementById('formulaTitle').textContent = t(def.titleKey);
    document.getElementById('formulaExpr').textContent  = t(def.formulaKey);
    document.getElementById('formulaDesc').textContent  = t(def.descKey);

    const subBlock  = document.getElementById('formulaSubBlock');
    const emptyMsg  = document.getElementById('formulaEmpty');
    const computed  = def.compute();
    if (computed) {
        subBlock.style.display = '';
        emptyMsg.style.display = 'none';
        document.getElementById('formulaSubstituted').textContent = computed.substituted;
        document.getElementById('formulaResult').textContent      = computed.result;
    } else {
        subBlock.style.display = 'none';
        emptyMsg.style.display = '';
    }

    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    gaTrack('open_formula', { key });
}

export function closeFormulaModal() {
    const modal = document.getElementById('formulaModal');
    if (!modal) return;
    modal.style.display = 'none';
    document.body.style.overflow = '';
}

// --- 8b. History / Compare Modal moved to history.js ---

// --- 8c. Theme Toggle ---
function getEffectiveTheme() {
    const explicit = document.documentElement.dataset.theme;
    if (explicit) return explicit;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function updateThemeIcon() {
    const isDark = getEffectiveTheme() === 'dark';
    const moon = document.getElementById('themeIconMoon');
    const sun  = document.getElementById('themeIconSun');
    if (moon) moon.style.display = isDark ? 'none'  : 'block';
    if (sun)  sun.style.display  = isDark ? 'block' : 'none';
}

function applyTheme(theme) {
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    updateThemeIcon();
}

export function toggleTheme() {
    const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(STORAGE_KEY_THEME, next); } catch (_) { /* skip silently */ }
    applyTheme(next);
    gaTrack('toggle_theme', { theme: next });
}

export function initTheme() {
    let stored = null;
    try { stored = localStorage.getItem(STORAGE_KEY_THEME); } catch (_) { /* skip silently */ }
    // Light is the locked default for the app; only the user toggling to
    // dark (persisted in localStorage) opts in. We ignore the OS
    // prefers-color-scheme signal on purpose so a dark-mode phone doesn't
    // silently flip the shop-floor UI. The CSS `@media (prefers-color-scheme:
    // dark) :root:not([data-theme="light"])` gate means setting
    // data-theme="light" here also locks light on cold start.
    applyTheme(stored === 'dark' ? 'dark' : 'light');
}

// --- 8d. In-app Numpad ---------------------------------------------------
// Every editable numeric field carries inputmode="none" (so the mobile OS
// keyboard never opens) plus data-numpad ("int" | "decimal") and
// data-numpad-label (a translation key for the sheet header). Tapping a field
// opens this keypad; each key rewrites the field's value and re-fires its
// native `input` event, so the existing per-field handlers (calculateAll /
// tsRecalculate) run untouched — one seam, no recompute logic duplicated here.
// Physical keyboards still type normally (inputmode only suppresses the
// on-screen one), so desktop entry is unaffected.
const _numpad = { field: null, buffer: '', decimal: false };

export function openNumpad(field) {
    const modal = document.getElementById('numpadModal');
    if (!field || !modal) return;
    _numpad.field   = field;
    // Normalize a legacy comma value to a dot so the pad edits it consistently.
    _numpad.buffer  = String(field.value || '').replace(',', '.');
    _numpad.decimal = field.dataset.numpad === 'decimal';

    const dotKey = document.getElementById('numpadDotKey');
    if (dotKey) dotKey.style.visibility = _numpad.decimal ? '' : 'hidden';

    const labelEl = document.getElementById('numpadFieldLabel');
    if (labelEl) labelEl.textContent = field.dataset.numpadLabel ? t(field.dataset.numpadLabel) : '';

    _renderNumpad();
    modal.style.display = 'flex';
    gaTrack('open_numpad', { field: field.id || '' });
}

export function closeNumpad() {
    const modal = document.getElementById('numpadModal');
    if (!modal) return;
    // Drop a dangling trailing dot on commit so "5." is stored as "5".
    if (_numpad.field && /\.$/.test(_numpad.buffer)) {
        _numpad.buffer = _numpad.buffer.slice(0, -1);
        _commitNumpad();
    }
    modal.style.display = 'none';
    _numpad.field = null;
    _numpad.buffer = '';
}

function _renderNumpad() {
    const disp = document.getElementById('numpadValue');
    if (disp) disp.textContent = _numpad.buffer === '' ? '0' : _numpad.buffer;
}

// Write the buffer back to the field and re-fire its input handler so the whole
// calc pipeline reacts live, exactly as if the user had typed the character.
export function _commitNumpad() {
    if (!_numpad.field) return;
    _numpad.field.value = _numpad.buffer;
    _numpad.field.dispatchEvent(new Event('input', { bubbles: true }));
}

export function numpadPress(key) {
    if (!_numpad.field) return;
    if (key === 'back') {
        _numpad.buffer = _numpad.buffer.slice(0, -1);
    } else if (key === '.') {
        if (!_numpad.decimal || _numpad.buffer.includes('.')) return;
        _numpad.buffer = _numpad.buffer === '' ? '0.' : _numpad.buffer + '.';
    } else {
        // Replace a lone leading zero so "0" then "5" is "5", never "05".
        _numpad.buffer = _numpad.buffer === '0' ? key : _numpad.buffer + key;
    }
    _renderNumpad();
    _commitNumpad();
}

export function numpadClear() {
    if (!_numpad.field) return;
    _numpad.buffer = '';
    _renderNumpad();
    _commitNumpad();
}

let _efficiencySliderField = null;

export function openEfficiencySlider(field) {
    const modal = document.getElementById('restEfficiencySliderModal');
    const slider = document.getElementById('restEfficiencySlider');
    if (!field || !modal || !slider) return;

    _efficiencySliderField = field;
    const title = document.getElementById('restEfficiencySliderTitle');
    const labelKey = field.dataset.efficiencySliderLabel;
    if (title && labelKey) {
        title.dataset.key = labelKey;
        title.textContent = t(labelKey);
    }
    const parsedValue = Number.parseFloat(field.value);
    const value = Number.isFinite(parsedValue) ? Math.min(100, Math.max(0, parsedValue)) : 80;
    slider.value = String(value);
    _syncRestEfficiencySliderValue();
    field.blur();
    modal.style.display = 'flex';
    slider.focus({ preventScroll: true });
}

function _syncRestEfficiencySliderValue() {
    const slider = document.getElementById('restEfficiencySlider');
    const output = document.getElementById('restEfficiencySliderValue');
    if (slider && output) output.textContent = `${slider.value}%`;
}

function closeRestEfficiencySlider() {
    const modal = document.getElementById('restEfficiencySliderModal');
    document.getElementById('restEfficiencySlider')?.blur();
    if (modal) modal.style.display = 'none';
    _efficiencySliderField = null;
}

document.getElementById('restEfficiencySlider')?.addEventListener('input', event => {
    const slider = event.currentTarget;
    _syncRestEfficiencySliderValue();
    if (!_efficiencySliderField) return;
    _efficiencySliderField.value = slider.value;
    _efficiencySliderField.dispatchEvent(new Event('input', { bubbles: true }));
});
document.getElementById('restEfficiencySliderDoneBtn')?.addEventListener('click', closeRestEfficiencySlider);
document.getElementById('restEfficiencySliderModal')?.addEventListener('click', event => {
    if (event.target.id === 'restEfficiencySliderModal') closeRestEfficiencySlider();
});
document.getElementById('restEfficiencySliderModal')?.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRestEfficiencySlider();
    }
});

// Open on click of any numpad field (delegated so it also covers the two
// fields living inside the stopwatch / Time-Study modals).
document.addEventListener('click', e => {
    const efficiencyField = e.target.closest('input[data-efficiency-slider]');
    if (efficiencyField) {
        openEfficiencySlider(efficiencyField);
        return;
    }
    const field = e.target.closest('input[data-numpad]');
    if (field) openNumpad(field);
});
document.querySelectorAll('#numpadModal [data-numkey]').forEach(btn => {
    btn.addEventListener('click', () => numpadPress(btn.dataset.numkey));
});
document.getElementById('numpadDoneBtn')?.addEventListener('click', closeNumpad);
document.getElementById('numpadCloseBtn')?.addEventListener('click', closeNumpad);
document.getElementById('numpadClearBtn')?.addEventListener('click', numpadClear);
document.getElementById('numpadModal')?.addEventListener('click', e => {
    if (e.target.id === 'numpadModal') closeNumpad();
});

// --- 8e. Settings modal ---------------------------------------------------
// Hosts the tutorial launcher only (labelled "ระบบฝึกสอนการใช้งาน"). Theme +
// language live back in the header overflow menu, so this sheet is purely the
// entry point into the learning centre.
export function openSettingsModal() {
    const m = document.getElementById('settingsModal');
    if (!m) return;
    updateTutProgressBadge();
    m.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    gaTrack('open_settings');
}
export function closeSettingsModal() {
    const m = document.getElementById('settingsModal');
    if (!m) return;
    m.style.display = 'none';
    document.body.style.overflow = '';
}
document.getElementById('settingsCloseBtn')?.addEventListener('click', closeSettingsModal);
document.getElementById('settingsModal')?.addEventListener('click', e => {
    if (e.target.id === 'settingsModal') closeSettingsModal();
});

// Tutorial modal chrome (open/close/back live in tutorial.js).
document.getElementById('tutCloseBtn')?.addEventListener('click', closeTutorial);
document.getElementById('tutBackBtn')?.addEventListener('click', tutBack);
document.getElementById('tutorialModal')?.addEventListener('click', e => {
    if (e.target.id === 'tutorialModal') closeTutorial();
});

// --- 9. Event Wiring ---
// Feedback button moved into the actions menu (data-action="feedback") —
// wired via src/wiring.js delegation; no direct button reference here.
closeModalBtn?.addEventListener('click', closeFeedbackModal);
cancelFeedbackBtn?.addEventListener('click', closeFeedbackModal);
submitFeedbackBtn?.addEventListener('click', submitFeedback);

feedbackModal?.addEventListener('click', e => {
    if (e.target === feedbackModal) closeFeedbackModal();
});

// Confirm modal wiring
const _confirmModalEl  = document.getElementById('confirmModal');
const _confirmOkBtnEl  = document.getElementById('confirmOkBtn');
const _confirmCancelEl = document.getElementById('confirmCancelBtn');
_confirmOkBtnEl?.addEventListener('click', () => {
    const cb = _confirmCallback;
    hideConfirm();
    if (cb) cb();
});
_confirmCancelEl?.addEventListener('click', hideConfirm);
_confirmModalEl?.addEventListener('click', e => {
    if (e.target === _confirmModalEl) hideConfirm();
});
document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && _confirmModalEl?.style.display === 'flex') {
        e.preventDefault();
        e.stopImmediatePropagation();
        hideConfirm();
    }
});

// Back-to-Top FAB — appears once the user has scrolled past a screen-ish of content.
export function scrollToTop() {
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

const _backToTopBtn = document.getElementById('backToTopBtn');
if (_backToTopBtn) {
    const SCROLL_THRESHOLD = 320;
    let _ticking = false;
    const updateBackToTop = () => {
        _ticking = false;
        _backToTopBtn.classList.toggle('visible', window.scrollY > SCROLL_THRESHOLD);
    };
    window.addEventListener('scroll', () => {
        if (!_ticking) {
            requestAnimationFrame(updateBackToTop);
            _ticking = true;
        }
    }, { passive: true });
    _backToTopBtn.addEventListener('click', scrollToTop);
    updateBackToTop();  // set correct initial state (in case page loads scrolled)
}

// History-modal wiring moved into history.js (it owns those DOM refs).

// Formula modal — event delegation on labels with data-fx
document.addEventListener('click', e => {
    const trigger = e.target.closest('[data-fx]');
    if (trigger) {
        e.preventDefault();
        openFormulaModal(trigger.dataset.fx);
    }
});
document.getElementById('closeFormulaBtn')?.addEventListener('click', closeFormulaModal);
document.getElementById('closeFormulaOkBtn')?.addEventListener('click', closeFormulaModal);
document.getElementById('formulaModal')?.addEventListener('click', e => {
    if (e.target.id === 'formulaModal') closeFormulaModal();
});
document.getElementById('ieSamHelpModal')?.addEventListener('click', e => {
    if (e.target.id === 'ieSamHelpModal') closeIeSamHelp();
});
document.getElementById('ieCtHelpModal')?.addEventListener('click', e => {
    if (e.target.id === 'ieCtHelpModal') closeIeCtHelp();
});
document.getElementById('actionsTrigger')?.addEventListener('click', e => {
    e.stopPropagation();
    toggleActionsMenu();
});
document.querySelectorAll('.lang-option').forEach(opt => {
    // Language pills swap language but leave the menu open so the user sees
    // which flag became active. Menu closes via outside-click / Escape.
    opt.addEventListener('click', () => changeLanguage(opt.dataset.lang));
});
document.addEventListener('click', e => {
    if (!e.target.closest('#actionsMenu')) closeActionsMenu();
});

document.addEventListener('keydown', e => {
    // The shared numpad can be opened from the main form or another modal.
    const numpadOpen = document.getElementById('numpadModal')?.style.display === 'flex';
    if (numpadOpen) {
        if (/^\d$/.test(e.key)) {
            e.preventDefault();
            numpadPress(e.key);
            return;
        }
        if (e.key === 'Backspace') {
            e.preventDefault();
            numpadPress('back');
            return;
        }
        if (e.key === '.' || e.key === ',') {
            e.preventDefault();
            numpadPress('.');
            return;
        }
    }
    // Treat Enter exactly like its Done button before an underlying form can
    // receive a submit/activation event.
    if (e.key === 'Enter' && numpadOpen) {
        e.preventDefault();
        closeNumpad();
        return;
    }
    if (e.key === 'Escape') {
        // Numpad sits above every other modal, so it swallows ESC first.
        if (numpadOpen) { closeNumpad(); return; }
        const capacityDeleteMenu = document.getElementById('capacityActualDeleteMenu');
        if (capacityDeleteMenu?.open) {
            capacityDeleteMenu.open = false;
            capacityDeleteMenu.querySelector('summary')?.focus({ preventScroll: true });
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (document.getElementById('dailyCapacityRandomModal')?.style.display === 'flex') {
            closeDailyCapacityRandomModal();
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (document.getElementById('resultPrecisionModal')?.style.display === 'flex') {
            closeResultPrecisionModal();
            return;
        }
        if (document.getElementById('restTimeConfig')?.style.display === 'flex') {
            closeRestTimeConfig();
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (document.getElementById('gsdElementDetailModal')?.style.display === 'flex') {
            closeGsdElementDetail();
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        if (document.getElementById('toolsModal')?.style.display === 'flex') { toolsBack(); return; }
        if (document.getElementById('ieCtHelpModal')?.style.display === 'flex') { closeIeCtHelp(); return; }
        if (document.getElementById('ieSamHelpModal')?.style.display === 'flex') { closeIeSamHelp(); return; }
        // Rating picker sits above the stopwatch modal — swallow ESC before it.
        if (document.getElementById('ieRatingModal')?.style.display === 'flex') { closeIeRatingModal(); return; }
        if (document.getElementById('tutorialModal')?.style.display === 'flex') { tutBack(); return; }
        if (document.getElementById('settingsModal')?.style.display === 'flex') { closeSettingsModal(); return; }
        if (feedbackModal?.style.display === 'flex') closeFeedbackModal();
        if (historyModal?.style.display === 'flex') closeHistoryModal();
        const formulaModal = document.getElementById('formulaModal');
        if (formulaModal?.style.display === 'flex') { closeFormulaModal(); return; }
        const tsConfigModal = document.getElementById('tsConfigModal');
        if (tsConfigModal?.style.display === 'flex') { closeTsConfigModal(); closeActionsMenu(); return; }
        const swModal = document.getElementById('swModal');
        if (swModal?.style.display === 'flex') {
            const hasOpenInfo = document.querySelector('.sw-stat-desc.sw-show');
            if (hasOpenInfo) swCloseStatInfo();
            else {
                const returnToTools = _swReturnToTools;
                closeStopwatchModal();
                if (returnToTools) openToolsModal();
            }
        } else {
            swCloseStatInfo();
        }
        closeActionsMenu();
    }
});

// --- 10. Google Analytics 4 (gaTrack lives in state.js so all modules share
// one dispatcher; only the lazy loader stays here.) ---
export function initGA4() {
    if (!GA4_ENABLED || !GA4_MEASUREMENT_ID || GA4_MEASUREMENT_ID === 'G-XXXXXXXXXX') return;

    // Inject GA4 script dynamically (non-blocking)
    const s = document.createElement('script');
    s.async = true;
    s.src   = `https://www.googletagmanager.com/gtag/js?id=${GA4_MEASUREMENT_ID}`;
    document.head.appendChild(s);

    // Init dataLayer
    window.dataLayer = window.dataLayer || [];
    window.gtag      = function(){ window.dataLayer.push(arguments); };
    gtag('js', new Date());
    gtag('config', GA4_MEASUREMENT_ID, { send_page_view: true });
}

// --- 11. Async Web Fonts (non-blocking; system font shows instantly) ---
export function loadWebFonts() {
    const href = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800'
               + '&family=Noto+Sans+Thai:wght@400;500;600;700;800'
               + '&family=Noto+Sans+Lao:wght@400;500;600;700&display=swap';
    if (document.querySelector(`link[href="${href}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
}

// --- 11. Init moved to main.js (entry point). This file exports the
// functions main.js and inline handlers still need — no side effects at
// import time (aside from the top-level DOM ref caches, which are safe
// because <script type="module"> defers until after DOM parse).
