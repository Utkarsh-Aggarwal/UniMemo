// ============================================================
// UniMemo — ChatGPT Conversation Scraper (v3)
// Supports current & alternate ChatGPT DOMs, deduplicates
// nested matches, and returns accurate capture results.
// ============================================================

(function () {
  'use strict';

  if (window.__unimemoChatGPT) return;
  window.__unimemoChatGPT = true;

  const NOISE_SELECTOR = [
    'button',
    'svg',
    '[aria-hidden="true"]',
    '[data-testid*="action"]',
    '[role="toolbar"]',
    'script',
    'style',
    '.sr-only',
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

  function inferRoleFromTurn(el, index) {
    const dataTurn = el.getAttribute('data-turn')?.toLowerCase();
    if (dataTurn === 'user' || dataTurn === 'assistant') return dataTurn;

    const roleEl = el.querySelector('[data-message-author-role]');
    const roleAttr = roleEl?.getAttribute('data-message-author-role')?.toLowerCase();
    if (roleAttr === 'user' || roleAttr === 'assistant') return roleAttr;

    const headingText = el.querySelector('h4, h5, h6, .sr-only')?.textContent?.toLowerCase() ?? '';
    if (headingText.includes('you said')) return 'user';
    if (headingText.includes('chatgpt said')) return 'assistant';

    return index % 2 === 0 ? 'user' : 'assistant';
  }

  // ── Strategy 1: data-message-author-role (primary ChatGPT) ───

  function strategyRole() {
    const turns = document.querySelectorAll('[data-message-author-role]');
    if (!turns.length) return [];

    const msgs = [];
    for (const t of dedupeNested(turns)) {
      if (isExcludedChrome(t)) continue;
      const role = t.dataset.messageAuthorRole;
      if (role !== 'user' && role !== 'assistant') continue;
      const el = t.querySelector('.markdown, .prose, [class*="prose"], [class*="whitespace-pre-wrap"]') ?? t;
      const content = cleanText(el);
      if (content) msgs.push({ role, content });
    }
    return msgs;
  }

  // ── Strategy 2: data-turn attributes ─────────────────────────

  function strategyDataTurn() {
    const turns = document.querySelectorAll('[data-turn="user"], [data-turn="assistant"]');
    if (!turns.length) return [];

    const msgs = [];
    for (const t of dedupeNested(turns)) {
      if (isExcludedChrome(t)) continue;
      const role = t.dataset.turn === 'user' ? 'user' : 'assistant';
      const el = t.querySelector('.markdown, .prose, [class*="whitespace-pre-wrap"]') ?? t;
      const content = cleanText(el);
      if (content) msgs.push({ role, content });
    }
    return msgs;
  }

  // ── Strategy 3: article / conversation-turn wrappers ─────────

  function strategyArticle() {
    const raw = document.querySelectorAll(
      'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"], article[data-testid]'
    );
    if (!raw.length) return [];

    const articles = dedupeNested(raw).filter(el => !isExcludedChrome(el));
    const msgs = [];
    articles.forEach((a, i) => {
      const role = inferRoleFromTurn(a, i);
      const target = a.querySelector('[data-message-author-role]') ??
                     a.querySelector('.markdown, .prose, [class*="whitespace-pre-wrap"]') ??
                     a;
      const content = cleanText(target);
      if (content) msgs.push({ role, content });
    });
    return msgs;
  }

  // ── Strategy 4: class-name heuristics (scoped to main) ───────

  function strategyClassName() {
    const root = document.querySelector('main') ?? document.body;
    const userSel = '[class*="user-message"], [class*="human-message"], [class*="user-turn"]';
    const assistantSel = '[class*="assistant-message"], [class*="bot-message"], [class*="gpt-message"], [class*="assistant-turn"], [class*="agent-turn"]';

    const raw = root.querySelectorAll(`${userSel}, ${assistantSel}`);
    if (!raw.length) return [];

    const msgs = [];
    for (const el of dedupeNested(raw)) {
      if (isExcludedChrome(el)) continue;
      const isUser = el.matches(userSel);
      const content = cleanText(el);
      if (content) msgs.push({ role: isUser ? 'user' : 'assistant', content });
    }
    return msgs;
  }

  // ── Main scraper ──────────────────────────────────────────────

  function scrapeConversation() {
    const strategies = [strategyRole, strategyDataTurn, strategyArticle, strategyClassName];

    for (const fn of strategies) {
      try {
        const msgs = fn();
        if (msgs.length > 0) {
          console.log(`[UniMemo ChatGPT] Strategy "${fn.name}" found ${msgs.length} messages`);
          return { messages: msgs, strategy: fn.name };
        }
      } catch (e) {
        console.warn(`[UniMemo ChatGPT] Strategy "${fn.name}" error:`, e.message);
      }
    }

    console.warn('[UniMemo ChatGPT] All strategies found 0 messages');
    return { messages: [], strategy: null };
  }

  // ── Manual capture (no destructive auto-overwrite on tab switch) ──

  async function capture() {
    const { messages, strategy } = scrapeConversation();
    if (!messages.length) {
      return {
        ok: false,
        count: 0,
        error: 'No messages found on this ChatGPT page. Open a conversation and wait for it to finish loading.',
      };
    }

    const res = await new Promise(resolve => {
      chrome.runtime.sendMessage(
        { type: 'SAVE_CONTEXT', payload: { messages, platform: 'ChatGPT' } },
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

  console.log('[UniMemo] ChatGPT scraper v3 ready');
})();
