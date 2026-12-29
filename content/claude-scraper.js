// ============================================================
// UniMemo — Claude.ai Conversation Scraper (v3)
// Supports current & legacy Claude DOMs, deduplicates nested
// matches, and returns accurate capture results to popup.
// ============================================================

(function () {
  'use strict';

  if (window.__unimemoClaude) return;
  window.__unimemoClaude = true;

  const NOISE_SELECTOR = [
    'button',
    'svg',
    '[aria-hidden="true"]',
    'script',
    'style',
    '.sr-only',
    '[data-testid*="action"]',
    '[class*="action-bar"]',
    '[role="toolbar"]',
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
    return Boolean(el.closest('nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]'));
  }

  // ── Strategy 1: Modern Claude selectors (user-message + font-claude-*) ──

  function strategyModernClaude() {
    const raw = document.querySelectorAll(
      '[data-testid="user-message"], .font-claude-response, .font-claude-message, [data-testid="assistant-message"]'
    );
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const el of nodes) {
      const isUser = el.matches('[data-testid="user-message"]') ||
                     Boolean(el.querySelector('[data-testid="user-message"]'));
      const content = cleanText(el);
      if (content) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Strategy 2: Turn-level data-testid selectors ─────────────

  function strategyTestId() {
    const raw = document.querySelectorAll(
      '[data-testid="human-turn"], [data-testid="assistant-turn"], [data-testid^="conversation-turn-"]'
    );
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const turn of nodes) {
      const testid = (turn.dataset.testid ?? '').toLowerCase();
      const isUser = testid.includes('human') ||
                     testid.includes('user') ||
                     Boolean(turn.querySelector('[data-testid="user-message"]'));
      const isAssistant = testid.includes('assistant') ||
                          Boolean(turn.querySelector('.font-claude-response, .font-claude-message, [data-is-streaming]'));
      const role = isUser ? 'user' : isAssistant ? 'assistant' : (msgs.length % 2 === 0 ? 'user' : 'assistant');
      const content = cleanText(turn);
      if (content) msgs.push({ role, content });
    }
    return msgs;
  }

  // ── Strategy 3: Streaming / markdown response blocks ─────────

  function strategyStreamingAndMarkdown() {
    const root = document.querySelector('main') ?? document.body;
    const raw = root.querySelectorAll(
      '[data-is-streaming], .standard-markdown, .progressive-markdown, [class*="user-message"]'
    );
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const el of nodes) {
      const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
      const isUser = cls.includes('user') || cls.includes('human') || el.matches('[data-testid*="user"]');
      const content = cleanText(el);
      if (content) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Strategy 4: Class name heuristics (strictly scoped) ──────

  function strategyClassName() {
    const root = document.querySelector('main') ?? document.body;
    const raw = root.querySelectorAll(
      '[class*="HumanTurn"], [class*="AssistantTurn"], [class*="human-turn"], [class*="assistant-turn"], [class*="human-message"], [class*="assistant-message"]'
    );
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];

    for (const el of nodes) {
      const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
      const isUser = cls.includes('human') || cls.includes('user');
      const content = cleanText(el);
      if (content.length > 0) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Strategy 5: Scoped prose/message fallback inside <main> ──

  function strategyProseFallback() {
    const main = document.querySelector('main');
    if (!main) return [];

    const raw = main.querySelectorAll('[class*="prose"], [class*="message-content"], article, [role="article"]');
    if (!raw.length) return [];

    const nodes = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    return nodes
      .map((el, i) => ({
        role: el.querySelector('[data-testid="user-message"]') ? 'user' : (i % 2 === 0 ? 'user' : 'assistant'),
        content: cleanText(el),
      }))
      .filter(m => m.content.length > 10);
  }

  // ── Main scraper ──────────────────────────────────────────────

  function scrapeConversation() {
    const strategies = [
      strategyModernClaude,
      strategyTestId,
      strategyStreamingAndMarkdown,
      strategyClassName,
      strategyProseFallback,
    ];

    for (const fn of strategies) {
      try {
        const msgs = fn();
        if (msgs.length > 0) {
          console.log(`[UniMemo Claude] Strategy "${fn.name}" found ${msgs.length} messages`);
          return { messages: msgs, strategy: fn.name };
        }
      } catch (e) {
        console.warn(`[UniMemo Claude] Strategy "${fn.name}" error:`, e.message);
      }
    }

    console.warn('[UniMemo Claude] All strategies found 0 messages');
    return { messages: [], strategy: null };
  }

  // ── Manual capture (no destructive auto-overwrite on tab switch) ──

  async function capture() {
    const { messages, strategy } = scrapeConversation();
    if (!messages.length) {
      return {
        ok: false,
        count: 0,
        error: 'No messages found on this Claude page. Open a conversation and wait for it to finish loading.',
      };
    }

    const res = await new Promise(resolve => {
      chrome.runtime.sendMessage(
        { type: 'SAVE_CONTEXT', payload: { messages, platform: 'Claude' } },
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

  console.log('[UniMemo] Claude scraper v3 ready');
})();
