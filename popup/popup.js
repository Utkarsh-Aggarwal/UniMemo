// ============================================================
// UniMemo — Popup Script
// Wires up UI to background service worker via messaging
// ============================================================

// ── DOM refs ─────────────────────────────────────────
const step1El            = document.getElementById('step1');
const step2El            = document.getElementById('step2');
const statusDot          = document.getElementById('status-dot');
const statusText         = document.getElementById('status-text');

const emptyState         = document.getElementById('empty-state');
const contextCard        = document.getElementById('context-card');
const platformBadge      = document.getElementById('platform-badge');
const platformEmoji      = document.getElementById('platform-emoji');
const platformName       = document.getElementById('platform-name');
const tokenCount         = document.getElementById('token-count');
const msgCount           = document.getElementById('msg-count');
const capturedTime       = document.getElementById('captured-time');
const messagePreview     = document.getElementById('message-preview');

const sizeSlider         = document.getElementById('size-slider');
const sizeValue          = document.getElementById('size-value');
const presetBtns         = Array.from(document.querySelectorAll('.preset-btn'));
const openChips          = Array.from(document.querySelectorAll('.open-chip'));

const panelStep1         = document.getElementById('panel-step1');
const panelStep2         = document.getElementById('panel-step2');

const compressionBar     = document.getElementById('compression-bar');
const compressSavings    = document.getElementById('compress-savings');
const compressObsolete   = document.getElementById('compress-obsolete');
const compressCorrection = document.getElementById('compress-correction');

const reviewNudge        = document.getElementById('review-nudge');
const reviewDismiss      = document.getElementById('review-dismiss');

const btnCapture         = document.getElementById('btn-capture');
const btnRecapture       = document.getElementById('btn-recapture');
const btnInject          = document.getElementById('btn-inject');
const btnCopy            = document.getElementById('btn-copy');
const btnClear           = document.getElementById('btn-clear');
const toast              = document.getElementById('toast');

// ── Metadata ──────────────────────────────────────────────────
const PLATFORM_META = {
  Claude:     { emoji: '🟠' },
  ChatGPT:    { emoji: '🟢' },
  Gemini:     { emoji: '🔵' },
  Perplexity: { emoji: '🟣' },
  DeepSeek:   { emoji: '🐋' },
  Grok:       { emoji: '⚫' },
};

const INSTRUCTION_PRESETS = {
  continue: (platform) =>
    `The above is my conversation history from ${platform}. Please read it and continue helping me from where we left off.`,
  summarize: (platform) =>
    `The above is my conversation history from ${platform}. Summarize the key decisions, facts, and open questions first, then ask how I want to proceed.`,
  code: (platform) =>
    `The above is my coding conversation from ${platform}. Keep the same tech stack and decisions, and continue implementing from the last step.`,
  review: (platform) =>
    `The above is my conversation history from ${platform}. Critically review the latest approach, spot flaws or edge cases, and suggest improvements.`,
};

let currentBudget      = 1.0;
let currentInstruction = 'continue';
let transferCount      = 0;
let reviewDismissed    = false;

// ── Initialise ────────────────────────────────────────────────
(async function init() {
  setStatus('loading', 'Loading context…');
  const [ctxRes, settings] = await Promise.all([
    bgMessage({ type: 'GET_CONTEXT' }),
    bgMessage({ type: 'GET_SETTINGS' }),
  ]);

  if (settings?.ok) {
    currentBudget      = settings.budget ?? 1.0;
    currentInstruction = settings.instruction ?? 'continue';
    transferCount      = settings.transferCount ?? 0;
    reviewDismissed    = Boolean(settings.reviewDismissed);
  }

  updateSliderUI(currentBudget);
  updatePresetButtons(currentInstruction);
  updateReviewNudge();
  await renderContext(ctxRes?.context ?? null);
})();

// ── Size slider (choose BEFORE or AFTER capture) ──────────────

function updateSliderUI(budget) {
  const pct = Math.round(budget * 100);
  sizeSlider.value = String(pct);
  sizeValue.textContent = pct >= 100 ? '100% (Full)' : `${pct}%`;
  sizeValue.classList.toggle('compact', pct < 100);
}

sizeSlider.addEventListener('input', () => {
  const pct = Number(sizeSlider.value);
  updateSliderUI(pct / 100);
});

sizeSlider.addEventListener('change', async () => {
  const budget = Number(sizeSlider.value) / 100;
  currentBudget = budget;
  updateSliderUI(budget);

  const res = await bgMessage({ type: 'SET_BUDGET', budget });
  if (res?.ok) {
    await renderContext(res.context ?? null);
  }
});

// ── Instruction preset chips ──────────────────────────────────

function updatePresetButtons(preset) {
  presetBtns.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.preset === preset);
  });
}

presetBtns.forEach(btn => {
  btn.addEventListener('click', async () => {
    const instruction = btn.dataset.preset;
    currentInstruction = instruction;
    updatePresetButtons(instruction);
    await bgMessage({ type: 'SET_INSTRUCTION', instruction });
  });
});

// ── Review nudge ──────────────────────────────────────────────

function updateReviewNudge() {
  reviewNudge.hidden = reviewDismissed || transferCount < 3;
}

reviewDismiss.addEventListener('click', async () => {
  reviewDismissed = true;
  updateReviewNudge();
  await bgMessage({ type: 'DISMISS_REVIEW' });
});

// ── Capture handler ───────────────────────────────────────────

async function runCapture(triggerBtn) {
  const iconEl = triggerBtn.querySelector('.btn-icon') ?? triggerBtn.querySelector('span');
  const prevIcon = iconEl?.textContent;
  triggerBtn.classList.add('loading');
  if (iconEl) iconEl.textContent = '⏳';
  triggerBtn.disabled = true;
  setStatus('loading', 'Capturing conversation…');

  const res = await bgMessage({ type: 'TRIGGER_CAPTURE' });

  triggerBtn.classList.remove('loading');
  if (iconEl && prevIcon) iconEl.textContent = prevIcon;
  triggerBtn.disabled = false;

  if (res?.ok) {
    const ctx = await bgMessage({ type: 'GET_CONTEXT' });
    await renderContext(ctx?.context ?? null);
    if (ctx?.context?.messages?.length) {
      const total = ctx.context.totalMessageCount ?? ctx.context.messages.length;
      const pct = Math.round(currentBudget * 100);
      showToast(
        pct >= 100
          ? `Captured ${total} msg${total !== 1 ? 's' : ''} (Full)!`
          : `Captured ${ctx.context.messages.length}/${total} msgs (${pct}%)!`,
        'success'
      );
    } else {
      setStatus('error', 'No messages saved');
      showToast('Captured, but no messages remained.', 'error');
    }
  } else {
    const msg = res?.error ?? 'Capture failed — open a supported AI chat.';
    showToast(msg, 'error');
    setStatus('error', res?.count === 0 ? 'No messages found' : 'Capture failed');
  }
}

btnCapture.addEventListener('click', () => runCapture(btnCapture));
btnRecapture?.addEventListener('click', () => runCapture(btnRecapture));

// ── Direct inject ("Paste Here") ──────────────────────────────

btnInject.addEventListener('click', async () => {
  const iconEl = btnInject.querySelector('.btn-icon');
  const prevIcon = iconEl?.textContent;
  btnInject.disabled = true;
  if (iconEl) iconEl.textContent = '⏳';

  const res = await bgMessage({ type: 'INJECT_CONTEXT' });

  btnInject.disabled = false;
  if (iconEl && prevIcon) iconEl.textContent = prevIcon;

  if (res?.ok) {
    transferCount = res.transferCount ?? (transferCount + 1);
    updateReviewNudge();
    showToast(`Pasted into ${res.platform} chat box!`, 'success');
  } else {
    showToast(res?.error ?? 'Could not paste here — use Copy or Open & Paste.', 'error');
  }
});

// ── Open & Paste chips ────────────────────────────────────────

openChips.forEach(chip => {
  chip.addEventListener('click', async () => {
    const target = chip.dataset.target;
    openChips.forEach(c => { c.disabled = true; });
    showToast(`Opening ${chip.textContent.trim()} & pasting…`, '');

    const res = await bgMessage({ type: 'OPEN_AND_PASTE', target });

    openChips.forEach(c => { c.disabled = false; });

    if (res?.ok) {
      transferCount = res.transferCount ?? (transferCount + 1);
      updateReviewNudge();
    } else {
      showToast(res?.error ?? 'Opened tab — click Paste Here once loaded.', 'error');
    }
  });
});

// ── Copy to clipboard ─────────────────────────────────────────

btnCopy.addEventListener('click', async () => {
  const ctx = await bgMessage({ type: 'GET_CONTEXT' });
  if (!ctx?.context) { showToast('Nothing to copy', 'error'); return; }

  const text = formatContext(ctx.context, currentInstruction);
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }

  const xfer = await bgMessage({ type: 'INCREMENT_TRANSFER' });
  if (xfer?.ok) {
    transferCount = xfer.transferCount;
    updateReviewNudge();
  }
  showToast('Context copied! Paste it in your target AI chat.', 'success');
});

// ── Clear context ─────────────────────────────────────────────

btnClear.addEventListener('click', async () => {
  const res = await bgMessage({ type: 'CLEAR_CONTEXT' });
  if (res?.ok) {
    await renderContext(null);
    showToast('Context cleared — ready to capture a new one', '');
  }
});

// ── Render ─────────────────────────────────────────────────────

async function renderContext(ctx) {
  if (!ctx || !ctx.messages?.length) {
    emptyState.hidden  = false;
    contextCard.hidden = true;
    panelStep1.hidden  = false;
    panelStep2.hidden  = true;

    step1El.dataset.active = 'true';
    delete step1El.dataset.done;
    delete step2El.dataset.active;
    delete step2El.dataset.done;
    step1El.querySelector('.step-num').textContent = '1';
    setStatus('idle', 'Ready to capture');
    return;
  }

  emptyState.hidden  = true;
  contextCard.hidden = false;
  panelStep1.hidden  = true;
  panelStep2.hidden  = false;

  delete step1El.dataset.active;
  step1El.dataset.done   = 'true';
  step2El.dataset.active = 'true';
  step1El.querySelector('.step-num').textContent = '✓';

  const budget = ctx.budget ?? currentBudget;
  const pct = Math.round(budget * 100);
  const isCompact = pct < 100;
  currentBudget = budget;
  updateSliderUI(budget);

  const meta = PLATFORM_META[ctx.platform] ?? { emoji: '🤖' };
  platformEmoji.textContent      = meta.emoji;
  platformName.textContent       = ctx.platform;
  platformBadge.dataset.platform = ctx.platform;
  contextCard.dataset.platform   = ctx.platform;

  const shownCount = ctx.messages.length;
  const totalCount = ctx.totalMessageCount ?? shownCount;
  msgCount.textContent = isCompact && shownCount !== totalCount
    ? `${shownCount}/${totalCount} msgs`
    : `${shownCount} msg${shownCount !== 1 ? 's' : ''}`;

  const totalChars = ctx.messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  tokenCount.textContent = formatTokens(Math.round(totalChars / 4));
  capturedTime.textContent = relativeTime(ctx.capturedAt);

  setStatus('active', isCompact ? `${ctx.platform} (${pct}%)` : `${ctx.platform} (Full)`);

  const metaRes = await bgMessage({ type: 'GET_COMPRESSION_META' });
  if (isCompact && metaRes?.meta) {
    const m = metaRes.meta;
    const savedPct = Math.round(m.overallRatio * 100);
    compressSavings.textContent    = `${savedPct}% saved`;
    compressObsolete.textContent   = `⬇${m.obsoleteCount ?? 0} obs`;
    compressCorrection.textContent = `⬆${m.correctionCount ?? 0} corr`;
    compressObsolete.style.opacity   = m.obsoleteCount   > 0 ? '1' : '0.45';
    compressCorrection.style.opacity = m.correctionCount > 0 ? '1' : '0.45';
    compressionBar.hidden = false;
  } else {
    compressionBar.hidden = true;
  }

  const preview = ctx.messages.slice(-3);
  messagePreview.innerHTML = '';
  preview.forEach((msg, i) => {
    const bubble = document.createElement('div');
    bubble.className = `message-bubble ${msg.role}`;
    bubble.style.animationDelay = `${i * 50}ms`;

    const roleLabel = document.createElement('div');
    roleLabel.className = 'bubble-role';
    roleLabel.textContent = msg.role === 'user' ? '👤 You' : `🤖 ${ctx.platform}`;

    const content = document.createElement('div');
    content.className = 'bubble-content';
    content.textContent = msg.content;

    bubble.appendChild(roleLabel);
    bubble.appendChild(content);
    messagePreview.appendChild(bubble);
  });
}

// ── Helpers ────────────────────────────────────────────────────

function formatTokens(n) {
  if (n >= 1000) return `~${(n / 1000).toFixed(1)}k tok`;
  return `~${n} tok`;
}

function setStatus(state, text) {
  statusDot.className = `status-dot ${state === 'idle' ? '' : state}`;
  statusText.textContent = text;
}

function bgMessage(payload) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage(payload, response => {
      if (chrome.runtime.lastError) {
        console.warn('[UniMemo popup]', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(response);
      }
    });
  });
}

let toastTimer = null;
function showToast(msg, type = '') {
  clearTimeout(toastTimer);
  toast.textContent = msg;
  toast.className   = `toast ${type} show`;
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, 2800);
}

function formatContext(ctx, instructionKey = 'continue') {
  if (!ctx?.messages?.length) return '';
  const date = new Date(ctx.capturedAt).toLocaleString();
  const buildInstr = INSTRUCTION_PRESETS[instructionKey] ?? INSTRUCTION_PRESETS.continue;
  const lines = [
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    `${(PLATFORM_META[ctx.platform] ?? { emoji: '🤖' }).emoji} CONTEXT FROM ${ctx.platform.toUpperCase()}`,
    `Captured: ${date}  |  ${ctx.messages.length} messages`,
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '',
  ];
  for (const msg of ctx.messages) {
    const label = msg.role === 'user' ? '👤 USER' : `🤖 ${ctx.platform.toUpperCase()}`;
    lines.push(`[${label}]`, msg.content, '');
  }
  lines.push(
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
    '📌 CONTINUE FROM HERE:',
    buildInstr(ctx.platform),
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
  );
  return lines.join('\n');
}

function relativeTime(ts) {
  if (!ts) return '';
  const d = Date.now() - ts;
  const m = Math.floor(d / 60000);
  const h = Math.floor(d / 3600000);
  if (d < 60000) return 'just now';
  if (m < 60)    return `${m}m ago`;
  if (h < 24)    return `${h}h ago`;
  return `${Math.floor(d / 86400000)}d ago`;
}
