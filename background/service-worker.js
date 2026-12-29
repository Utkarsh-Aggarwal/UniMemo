// ============================================================
// UniMemo — Background Service Worker
// Orchestrates context capture, Full/CSGC storage, tunable
// CSGC budget, direct DOM injection, Open & Paste, keyboard
// shortcuts, toolbar badge, and transfer count.
//
// Algorithm: CSGC (Context-Salience Greedy Compression)
// Reference: Aggarwal 2026 — DOI: 10.5281/zenodo.21227878
// ============================================================

import { csgcCompress, csgcDecompress, deflateMessages } from '../utils/compression.js';
import { formatContext } from '../utils/context-formatter.js';

const MAX_MESSAGES      = 200;
const STORAGE_KEY       = 'unimemo_context';
const STORAGE_KEY_META  = 'unimemo_compression_meta';
const STORAGE_KEY_BUDGET= 'unimemo_budget';      // 0.2 .. 1.0 (1.0 = Full)
const STORAGE_KEY_INSTR = 'unimemo_instruction'; // 'continue' | 'summarize' | 'code' | 'review'
const STORAGE_KEY_XFER  = 'unimemo_transfer_count';
const STORAGE_KEY_REV_D = 'unimemo_review_dismissed';

const TARGET_URLS = {
  claude:     { url: 'https://claude.ai/new',        display: 'Claude'     },
  chatgpt:    { url: 'https://chatgpt.com/',         display: 'ChatGPT'    },
  gemini:     { url: 'https://gemini.google.com/app',display: 'Gemini'     },
  perplexity: { url: 'https://www.perplexity.ai/',   display: 'Perplexity' },
  deepseek:   { url: 'https://chat.deepseek.com/',   display: 'DeepSeek'   },
  grok:       { url: 'https://grok.com/',            display: 'Grok'       },
};

// ── Lifecycle: Restore badge from storage ─────────────────────

chrome.runtime.onStartup.addListener(() => { restoreBadge(); });
chrome.runtime.onInstalled.addListener(() => { restoreBadge(); });

// ── Keyboard shortcut ─────────────────────────────────────────

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'capture-conversation') return;
  const result = await triggerCaptureOnActiveTab();
  if (result.ok) {
    await setBadge(String(result.count), '#22c55e');
    setTimeout(() => { restoreBadge(); }, 1500);
  } else {
    await setBadge('!', '#ef4444');
    setTimeout(() => { restoreBadge(); }, 2000);
  }
});

// ── Message Router ───────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message.type) {

        case 'SAVE_CONTEXT': {
          const { messages, platform } = message.payload;
          await saveContext(messages, platform);
          sendResponse({ ok: true });
          break;
        }

        case 'GET_CONTEXT': {
          const ctx = await getContext();
          sendResponse({ ok: true, context: ctx });
          break;
        }

        case 'GET_COMPRESSION_META': {
          const result = await chrome.storage.local.get(STORAGE_KEY_META);
          sendResponse({ ok: true, meta: result[STORAGE_KEY_META] ?? null });
          break;
        }

        case 'GET_SETTINGS': {
          const data = await chrome.storage.local.get([
            STORAGE_KEY_BUDGET,
            STORAGE_KEY_INSTR,
            STORAGE_KEY_XFER,
            STORAGE_KEY_REV_D,
          ]);
          const budget = normalizeBudget(data[STORAGE_KEY_BUDGET]);
          sendResponse({
            ok: true,
            budget,
            instruction: data[STORAGE_KEY_INSTR] ?? 'continue',
            transferCount: data[STORAGE_KEY_XFER] ?? 0,
            reviewDismissed: Boolean(data[STORAGE_KEY_REV_D]),
          });
          break;
        }

        case 'SET_BUDGET': {
          const budget = normalizeBudget(message.budget);
          await chrome.storage.local.set({ [STORAGE_KEY_BUDGET]: budget });
          if (budget < 1.0) {
            await recompressStoredContext(budget);
          }
          await restoreBadge();
          const [ctx, metaRes] = await Promise.all([
            getContext(),
            chrome.storage.local.get(STORAGE_KEY_META),
          ]);
          sendResponse({ ok: true, budget, context: ctx, meta: metaRes[STORAGE_KEY_META] ?? null });
          break;
        }

        case 'SET_INSTRUCTION': {
          const instruction = message.instruction ?? 'continue';
          await chrome.storage.local.set({ [STORAGE_KEY_INSTR]: instruction });
          sendResponse({ ok: true, instruction });
          break;
        }

        case 'INCREMENT_TRANSFER': {
          const count = await incrementTransferCount();
          sendResponse({ ok: true, transferCount: count });
          break;
        }

        case 'DISMISS_REVIEW': {
          await chrome.storage.local.set({ [STORAGE_KEY_REV_D]: true });
          sendResponse({ ok: true });
          break;
        }

        case 'CLEAR_CONTEXT': {
          await clearContext();
          sendResponse({ ok: true });
          break;
        }

        case 'TRIGGER_CAPTURE': {
          const res = await triggerCaptureOnActiveTab();
          sendResponse(res);
          break;
        }

        case 'INJECT_CONTEXT': {
          const res = await injectContextIntoActiveTab();
          sendResponse(res);
          break;
        }

        case 'OPEN_AND_PASTE': {
          const res = await openAndPasteTarget(message.target);
          sendResponse(res);
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      console.error('[UniMemo SW] Error:', err.message, err.stack);
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true;
});

// ── Capture helper ────────────────────────────────────────────

async function triggerCaptureOnActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return { ok: false, error: 'No active tab found.' };

  const platformInfo = detectPlatform(tab.url);
  if (!platformInfo) {
    return {
      ok: false,
      error: 'Open a chat on Claude, ChatGPT, Gemini, Perplexity, DeepSeek, or Grok first.'
    };
  }

  let captureRes;
  try {
    captureRes = await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_NOW' });
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content/universal-scraper.js']
      });
      await new Promise(r => setTimeout(r, 200));
      captureRes = await chrome.tabs.sendMessage(tab.id, { type: 'CAPTURE_NOW' });
    } catch (_) {
      return {
        ok: false,
        error: `Could not connect to ${platformInfo.display}. Refresh the tab and try again.`
      };
    }
  }

  if (!captureRes?.ok) {
    return {
      ok: false,
      count: captureRes?.count ?? 0,
      platform: platformInfo.display,
      error: captureRes?.error ?? `No messages found on ${platformInfo.display}.`
    };
  }

  await restoreBadge();
  return {
    ok: true,
    count: captureRes.count,
    platform: platformInfo.display,
    strategy: captureRes.strategy
  };
}

// ── Inject context into a specific tab ────────────────────────

async function injectIntoTab(tabId, displayLabel, waitForInputMs = 0) {
  const [ctx, settings] = await Promise.all([
    getContext(),
    chrome.storage.local.get(STORAGE_KEY_INSTR),
  ]);
  if (!ctx?.messages?.length) {
    return { ok: false, error: 'No captured context to paste.' };
  }

  const text = formatContext(ctx, settings[STORAGE_KEY_INSTR] ?? 'continue');
  if (!text) return { ok: false, error: 'Nothing to paste.' };

  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [text, waitForInputMs],
      func: async (payloadText, maxWaitMs) => {
        const selectors = [
          'div.ProseMirror[contenteditable="true"]',
          '#prompt-textarea',
          'rich-textarea [contenteditable="true"]',
          '[contenteditable="true"][role="textbox"]',
          'textarea[placeholder*="Ask" i]',
          'textarea[placeholder*="Message" i]',
          'textarea[placeholder*="Reply" i]',
          'textarea',
          'div[contenteditable="true"]',
        ];

        function findInput() {
          for (const sel of selectors) {
            const candidates = document.querySelectorAll(sel);
            for (const candidate of candidates) {
              const rect = candidate.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) return candidate;
            }
          }
          return null;
        }

        let el = findInput();
        const deadline = Date.now() + maxWaitMs;
        while (!el && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 300));
          el = findInput();
        }

        if (!el) return { ok: false, error: 'Could not find the chat input box on this page.' };

        el.focus();

        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (nativeSetter) {
            nativeSetter.call(el, payloadText);
          } else {
            el.value = payloadText;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true };
        }

        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection.removeAllRanges();
        selection.addRange(range);

        let inserted = false;
        try {
          inserted = document.execCommand('insertText', false, payloadText);
        } catch (_) {
          inserted = false;
        }

        if (!inserted) {
          el.textContent = payloadText;
          el.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            inputType: 'insertText',
            data: payloadText,
          }));
        }

        return { ok: true };
      }
    });

    if (result?.result?.ok) {
      const transferCount = await incrementTransferCount();
      return { ok: true, platform: displayLabel, transferCount };
    }
    return {
      ok: false,
      error: result?.result?.error ?? `Could not paste into ${displayLabel}.`
    };
  } catch (_) {
    return {
      ok: false,
      error: `Could not inject into ${displayLabel}. Try Copy instead.`
    };
  }
}

async function injectContextIntoActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return { ok: false, error: 'No active tab found.' };

  const platformInfo = detectPlatform(tab.url);
  if (!platformInfo) {
    return {
      ok: false,
      error: 'Switch to a supported AI chat tab, or use an Open button below.'
    };
  }
  return injectIntoTab(tab.id, platformInfo.display, 0);
}

// ── Open target AI in a new tab & auto-paste ──────────────────

async function openAndPasteTarget(targetKey) {
  const target = TARGET_URLS[targetKey];
  if (!target) return { ok: false, error: 'Unknown target platform.' };

  const ctx = await getContext();
  if (!ctx?.messages?.length) {
    return { ok: false, error: 'No captured context to paste.' };
  }

  const newTab = await chrome.tabs.create({ url: target.url, active: true });
  if (!newTab?.id) return { ok: false, error: 'Could not open new tab.' };

  // Wait for initial load, then poll up to 12s for SPA input box to mount
  await waitForTabComplete(newTab.id, 15000);
  return injectIntoTab(newTab.id, target.display, 12000);
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
  });
}

// ── Storage ───────────────────────────────────────────────────

function normalizeBudget(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 1.0;
  const clamped = Math.min(1.0, Math.max(0.2, num));
  return Math.round(clamped * 10) / 10; // snap to 10% increments (0.2..1.0)
}

async function getBudget() {
  const result = await chrome.storage.local.get(STORAGE_KEY_BUDGET);
  return normalizeBudget(result[STORAGE_KEY_BUDGET]);
}

async function incrementTransferCount() {
  const res = await chrome.storage.local.get(STORAGE_KEY_XFER);
  const next = (res[STORAGE_KEY_XFER] ?? 0) + 1;
  await chrome.storage.local.set({ [STORAGE_KEY_XFER]: next });
  return next;
}

async function saveContext(messages, platform) {
  const capped = messages.slice(-MAX_MESSAGES);
  const capturedAt = Date.now();
  const budget = await getBudget();

  try {
    const fullCompressed = await deflateMessages(capped);
    let csgcCompressed = '';
    let meta = null;

    if (budget < 1.0) {
      const csgcResult = await csgcCompress(capped, budget);
      csgcCompressed = csgcResult.compressed;
      meta = csgcResult.meta;
    }

    if (meta) {
      await chrome.storage.local.set({ [STORAGE_KEY_META]: meta });
    } else {
      await chrome.storage.local.remove(STORAGE_KEY_META);
    }

    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        fullCompressed,
        compressed: csgcCompressed,
        platform,
        capturedAt,
        messageCount: capped.length,
        isCompressed: true,
      }
    });
  } catch (err) {
    console.warn('[UniMemo] Compression failed, storing raw:', err.message);
    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        messages: capped,
        platform,
        capturedAt,
        messageCount: capped.length,
        isCompressed: false,
      }
    });
  }

  await restoreBadge();
}

async function recompressStoredContext(budget) {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const ctx = res[STORAGE_KEY];
  if (!ctx) return;

  let fullMessages = null;
  if (ctx.isCompressed && ctx.fullCompressed) {
    fullMessages = await csgcDecompress(ctx.fullCompressed);
  } else if (Array.isArray(ctx.messages)) {
    fullMessages = ctx.messages;
  }

  if (!fullMessages?.length) return;

  const csgcResult = await csgcCompress(fullMessages, budget);
  await chrome.storage.local.set({
    [STORAGE_KEY_META]: csgcResult.meta,
    [STORAGE_KEY]: {
      ...ctx,
      compressed: csgcResult.compressed,
      isCompressed: true,
    }
  });
}

async function getContext() {
  const [storeResult, budget] = await Promise.all([
    chrome.storage.local.get(STORAGE_KEY),
    getBudget(),
  ]);
  const ctx = storeResult[STORAGE_KEY];
  if (!ctx) return null;

  if (ctx.isCompressed) {
    try {
      const useCompact = budget < 1.0 && Boolean(ctx.compressed);
      const payload = useCompact ? ctx.compressed : (ctx.fullCompressed || ctx.compressed);
      const messages = await csgcDecompress(payload);
      return {
        messages,
        platform: ctx.platform,
        capturedAt: ctx.capturedAt,
        messageCount: messages.length,
        totalMessageCount: ctx.messageCount ?? messages.length,
        budget,
      };
    } catch (err) {
      console.error('[UniMemo] Decompress failed:', err.message);
      return null;
    }
  }

  return {
    ...ctx,
    totalMessageCount: ctx.messageCount ?? ctx.messages?.length ?? 0,
    budget,
  };
}

async function clearContext() {
  await chrome.storage.local.remove([STORAGE_KEY, STORAGE_KEY_META]);
  await setBadge('', '#7c6fe0');
}

// ── Badge helpers ─────────────────────────────────────────────

async function setBadge(text, color = '#7c6fe0') {
  try {
    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color });
    }
  } catch (_) {
    // Ignore if badge API unavailable
  }
}

async function restoreBadge() {
  const result = await chrome.storage.local.get([STORAGE_KEY, STORAGE_KEY_META, STORAGE_KEY_BUDGET]);
  const ctx = result[STORAGE_KEY];
  if (!ctx) {
    await setBadge('');
    return;
  }
  const budget = normalizeBudget(result[STORAGE_KEY_BUDGET]);
  const meta = result[STORAGE_KEY_META];
  const isCompact = budget < 1.0;
  const count = isCompact && meta?.messagesAfter != null
    ? meta.messagesAfter
    : (ctx.messageCount ?? ctx.messages?.length ?? 0);
  await setBadge(count > 0 ? String(count) : '', isCompact ? '#22c55e' : '#7c6fe0');
}

// ── Platform detection ────────────────────────────────────────

function detectPlatform(url = '') {
  if (url.includes('claude.ai'))          return { key: 'claude',     display: 'Claude'     };
  if (url.includes('chatgpt.com'))        return { key: 'chatgpt',    display: 'ChatGPT'    };
  if (url.includes('gemini.google.com'))  return { key: 'gemini',     display: 'Gemini'     };
  if (url.includes('perplexity.ai'))      return { key: 'perplexity', display: 'Perplexity' };
  if (url.includes('chat.deepseek.com'))  return { key: 'deepseek',   display: 'DeepSeek'   };
  if (url.includes('grok.com'))           return { key: 'grok',       display: 'Grok'       };
  return null;
}
