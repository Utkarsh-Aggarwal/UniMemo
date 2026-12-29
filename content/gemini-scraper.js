// ============================================================
// UniMemo — Gemini Conversation Scraper (v3)
// Extracts user/model turns from gemini.google.com without
// duplicating nested containers, and reports capture status.
// ============================================================

(function () {
  'use strict';

  if (window.__unimemoGemini) return;
  window.__unimemoGemini = true;

  const NOISE_SELECTOR = [
    'button',
    'svg',
    'mat-icon',
    '[class*="actions"]',
    '[class*="toolbar"]',
    '[class*="avatar"]',
    '[class*="timestamp"]',
    '[class*="thoughts-header"]',
    '[class*="model-thoughts"]',
    '[class*="source-chip"]',
    '[aria-hidden="true"]',
    '.cdk-visually-hidden',
    'script',
    'style',
  ].join(', ');

  // ── Helpers ──────────────────────────────────────────────────

  function cleanText(node) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    clone.querySelectorAll(NOISE_SELECTOR).forEach(el => el.remove());
    return (clone.innerText ?? clone.textContent ?? '')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/\t/g, ' ')
      .trim();
  }

  function dedupeNested(elements) {
    const arr = Array.from(elements);
    return arr.filter(el => !arr.some(other => other !== el && other.contains(el)));
  }

  function isExcludedChrome(el) {
    return Boolean(el.closest('nav, aside, header, footer, bard-sidenav, [role="navigation"], form, [contenteditable="true"]'));
  }

  // ── Strategy 1: Semantic Gemini custom elements (no double-counting) ──

  function strategyCustomElements() {
    const raw = document.querySelectorAll('user-query, model-response');
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const turn of nodes) {
      const isUser = turn.tagName?.toLowerCase() === 'user-query';
      const inner = isUser
        ? (turn.querySelector('.query-text, .query-content, [class*="query-text"], [role="heading"]') ?? turn)
        : (turn.querySelector('message-content, .model-response-text, .markdown, [class*="response-content"]') ?? turn);
      const content = cleanText(inner);
      if (content) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Strategy 2: Turn containers ──────────────────────────────

  function strategyContainers() {
    const raw = document.querySelectorAll(
      '.query-container, .response-container, [data-test-id*="user-query"], [data-test-id*="model-response"]'
    );
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const el of nodes) {
      const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
      const testId = (el.getAttribute('data-test-id') ?? '').toLowerCase();
      const isUser = cls.includes('query') || testId.includes('user');
      const content = cleanText(el);
      if (content) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Strategy 3: message-content / markdown blocks ────────────

  function strategyMessageContent() {
    const root = document.querySelector('chat-window, infinite-scroller, main') ?? document.body;
    const raw = root.querySelectorAll(
      'message-content, .query-text, [class*="query-text"], [class*="response-text"], [class*="markdown-main-panel"], [class*="chat-turn"]'
    );
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const el of nodes) {
      const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
      const isUser = cls.includes('query') || Boolean(el.closest('user-query'));
      const content = cleanText(el);
      if (content) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Main scraper ──────────────────────────────────────────────

  function scrapeConversation() {
    const strategies = [strategyCustomElements, strategyContainers, strategyMessageContent];

    for (const fn of strategies) {
      try {
        const msgs = fn();
        if (msgs.length > 0) {
          console.log(`[UniMemo Gemini] Strategy "${fn.name}" found ${msgs.length} messages`);
          return { messages: msgs, strategy: fn.name };
        }
      } catch (e) {
        console.warn(`[UniMemo Gemini] Strategy "${fn.name}" error:`, e.message);
      }
    }

    console.warn('[UniMemo Gemini] All strategies found 0 messages');
    return { messages: [], strategy: null };
  }

  // ── Manual capture (no destructive auto-overwrite on tab switch) ──

  async function capture() {
    const { messages, strategy } = scrapeConversation();
    if (!messages.length) {
      return {
        ok: false,
        count: 0,
        error: 'No messages found on this Gemini page. Open a conversation and wait for it to finish loading.',
      };
    }

    const res = await new Promise(resolve => {
      chrome.runtime.sendMessage(
        { type: 'SAVE_CONTEXT', payload: { messages, platform: 'Gemini' } },
        response => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response ?? { ok: false, error: 'No response from background worker.' });
          }
        }
      );
    });

    if (!res.ok) {
      return { ok: false, count: messages.length, error: res.error ?? 'Failed to save context.' };
    }

    return { ok: true, count: messages.length, strategy };
  }

  // ── CAPTURE_NOW listener ──────────────────────────────────────

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'CAPTURE_NOW') {
      capture()
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, count: 0, error: err.message }));
      return true; // keep channel open for async response
    }
  });

  console.log('[UniMemo] Gemini scraper v3 ready');
})();
