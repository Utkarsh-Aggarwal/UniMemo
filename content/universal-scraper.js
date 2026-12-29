// ============================================================
// UniMemo — Universal Hybrid Conversation Scraper (v1)
//
// Architecture:
//   1. Single shared engine (visibility filtering, SPA stale-DOM
//      protection, dedupe, Markdown code-block preservation).
//   2. Tiny per-site selector configs (fast, accurate paths).
//   3. Structural DOM fallback (works if a site redesigns or on
//      an unknown AI chat layout).
// ============================================================

(function () {
  'use strict';

  if (window.__unimemoUniversal) return;
  window.__unimemoUniversal = true;

  // ── Base noise removed inside extracted message nodes ────────

  const BASE_NOISE = [
    'button',
    'svg',
    '[aria-hidden="true"]',
    '[role="toolbar"]',
    '[data-testid*="action"]',
    '[class*="action-bar"]',
    'script',
    'style',
    '.sr-only',
    '.cdk-visually-hidden',
  ];

  // ── Per-site selector configs ────────────────────────────────

  const SITE_CONFIGS = {
    claude: {
      name: 'Claude',
      hostMatch: (h) => h.includes('claude.ai'),
      rootSelector: 'main',
      excludeChrome: 'nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: [],
      strategies: [
        {
          name: 'claude-modern',
          selector: '[data-testid="user-message"], .font-claude-response, .font-claude-message, [data-testid="assistant-message"]',
          role: (el) => (
            el.matches('[data-testid="user-message"]') ||
            Boolean(el.querySelector('[data-testid="user-message"]'))
              ? 'user' : 'assistant'
          ),
        },
        {
          name: 'claude-turns',
          selector: '[data-testid="human-turn"], [data-testid="assistant-turn"], [data-testid^="conversation-turn-"]',
          role: (el, i) => {
            const tid = (el.dataset.testid ?? '').toLowerCase();
            if (tid.includes('human') || tid.includes('user') || el.querySelector('[data-testid="user-message"]')) return 'user';
            if (tid.includes('assistant') || el.querySelector('.font-claude-response, .font-claude-message, [data-is-streaming]')) return 'assistant';
            return i % 2 === 0 ? 'user' : 'assistant';
          },
        },
        {
          name: 'claude-markdown',
          selector: '[data-is-streaming], .standard-markdown, .progressive-markdown, [class*="user-message"]',
          role: (el) => {
            const cls = clsOf(el);
            return (cls.includes('user') || cls.includes('human') || el.matches('[data-testid*="user"]')) ? 'user' : 'assistant';
          },
        },
        {
          name: 'claude-prose',
          selector: '[class*="prose"], [class*="message-content"], article, [role="article"]',
          minLen: 10,
          role: (el, i) => el.querySelector('[data-testid="user-message"]') ? 'user' : (i % 2 === 0 ? 'user' : 'assistant'),
        },
      ],
    },

    chatgpt: {
      name: 'ChatGPT',
      hostMatch: (h) => h.includes('chatgpt.com'),
      rootSelector: 'main',
      excludeChrome: 'nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: [],
      strategies: [
        {
          name: 'chatgpt-role',
          selector: '[data-message-author-role]',
          role: (el) => {
            const r = el.dataset.messageAuthorRole;
            return (r === 'user' || r === 'assistant') ? r : null;
          },
          inner: (el) => el.querySelector('.markdown, .prose, [class*="prose"], [class*="whitespace-pre-wrap"]') ?? el,
        },
        {
          name: 'chatgpt-data-turn',
          selector: '[data-turn="user"], [data-turn="assistant"]',
          role: (el) => (el.dataset.turn === 'user' ? 'user' : 'assistant'),
          inner: (el) => el.querySelector('.markdown, .prose, [class*="whitespace-pre-wrap"]') ?? el,
        },
        {
          name: 'chatgpt-article',
          selector: 'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"], article[data-testid]',
          role: (el, i) => inferExplicitOrHeadingRole(el, i),
          inner: (el) => el.querySelector('[data-message-author-role]') ?? el.querySelector('.markdown, .prose, [class*="whitespace-pre-wrap"]') ?? el,
        },
        {
          name: 'chatgpt-classes',
          selector: '[class*="user-message"], [class*="human-message"], [class*="user-turn"], [class*="assistant-message"], [class*="bot-message"], [class*="gpt-message"], [class*="assistant-turn"], [class*="agent-turn"]',
          role: (el) => clsOf(el).match(/user|human/) ? 'user' : 'assistant',
        },
      ],
    },

    gemini: {
      name: 'Gemini',
      hostMatch: (h) => h.includes('gemini.google.com'),
      rootSelector: 'chat-window, infinite-scroller, main',
      excludeChrome: 'nav, aside, header, footer, bard-sidenav, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: [
        'mat-icon',
        '[class*="actions"]',
        '[class*="toolbar"]',
        '[class*="avatar"]',
        '[class*="timestamp"]',
        '[class*="thoughts-header"]',
        '[class*="model-thoughts"]',
        '[class*="source-chip"]',
      ],
      strategies: [
        {
          name: 'gemini-elements',
          selector: 'user-query, model-response',
          role: (el) => (el.tagName?.toLowerCase() === 'user-query' ? 'user' : 'assistant'),
          inner: (el) => (
            el.tagName?.toLowerCase() === 'user-query'
              ? (el.querySelector('.query-text, .query-content, [class*="query-text"], [role="heading"]') ?? el)
              : (el.querySelector('message-content, .model-response-text, .markdown, [class*="response-content"]') ?? el)
          ),
        },
        {
          name: 'gemini-containers',
          selector: '.query-container, .response-container, [data-test-id*="user-query"], [data-test-id*="model-response"]',
          role: (el) => {
            const cls = clsOf(el);
            const tid = (el.getAttribute('data-test-id') ?? '').toLowerCase();
            return (cls.includes('query') || tid.includes('user')) ? 'user' : 'assistant';
          },
        },
        {
          name: 'gemini-content',
          selector: 'message-content, .query-text, [class*="query-text"], [class*="response-text"], [class*="markdown-main-panel"], [class*="chat-turn"]',
          role: (el) => (clsOf(el).includes('query') || el.closest('user-query')) ? 'user' : 'assistant',
        },
      ],
    },

    perplexity: {
      name: 'Perplexity',
      hostMatch: (h) => h.includes('perplexity.ai'),
      rootSelector: 'main',
      excludeChrome: 'nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: ['[class*="source-card"]', '[class*="citation"]'],
      strategies: [
        {
          name: 'perplexity-headings-prose',
          selector: 'h1, [class*="font-display"], .prose, [class*="prose"]',
          role: (el) => (el.tagName === 'H1' || clsOf(el).includes('font-display')) ? 'user' : 'assistant',
        },
        {
          name: 'perplexity-testid',
          selector: '[data-testid*="query"], [data-testid*="answer"], [data-testid*="message"]',
          role: (el) => {
            const tid = (el.dataset.testid ?? '').toLowerCase();
            return (tid.includes('query') || tid.includes('user')) ? 'user' : 'assistant';
          },
        },
      ],
    },

    deepseek: {
      name: 'DeepSeek',
      hostMatch: (h) => h.includes('chat.deepseek.com'),
      rootSelector: 'main',
      excludeChrome: 'nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: ['[class*="think"]', '[class*="reasoning"]'],
      strategies: [
        {
          name: 'deepseek-markdown',
          selector: '.ds-markdown, [class*="ds-message"], [class*="fbb737a4"]',
          role: (el) => {
            const isAssistant = el.matches('.ds-markdown') || Boolean(el.querySelector('.ds-markdown'));
            return isAssistant ? 'assistant' : 'user';
          },
          inner: (el) => el.querySelector('.ds-markdown') ?? el,
        },
        {
          name: 'deepseek-role',
          selector: '[data-message-author-role], [class*="user-message"], [class*="assistant-message"]',
          role: (el) => inferExplicitOrHeadingRole(el, 0),
        },
      ],
    },

    grok: {
      name: 'Grok',
      hostMatch: (h) => h.includes('grok.com'),
      rootSelector: 'main',
      excludeChrome: 'nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: ['[class*="action"]'],
      strategies: [
        {
          name: 'grok-bubbles',
          selector: '[data-message-author-role], .message-bubble, [class*="message-bubble"], [class*="response-content-markdown"]',
          role: (el, i) => {
            const r = el.getAttribute('data-message-author-role')?.toLowerCase();
            if (r === 'user' || r === 'assistant') return r;
            if (el.closest('[class*="items-end"]')) return 'user';
            const cls = clsOf(el);
            if (cls.includes('user')) return 'user';
            if (cls.includes('assistant') || cls.includes('response')) return 'assistant';
            return i % 2 === 0 ? 'user' : 'assistant';
          },
        },
      ],
    },
  };

  // ── Shared helpers ───────────────────────────────────────────

  function clsOf(el) {
    return (typeof el?.className === 'string' ? el.className : '').toLowerCase();
  }

  function detectSiteConfig() {
    const host = location.hostname.toLowerCase();
    for (const cfg of Object.values(SITE_CONFIGS)) {
      if (cfg.hostMatch(host)) return cfg;
    }
    return {
      name: host.replace(/^www\./, '').split('.')[0] || 'AI Chat',
      rootSelector: 'main',
      excludeChrome: 'nav, aside, header, footer, [role="navigation"], form, [contenteditable="true"]',
      extraNoise: [],
      strategies: [],
    };
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function dedupeNested(elements) {
    const arr = Array.from(elements);
    return arr.filter(el => !arr.some(other => other !== el && other.contains(el)));
  }

  function getActiveRoot(rootSelector) {
    if (rootSelector) {
      const candidates = Array.from(document.querySelectorAll(rootSelector)).filter(isVisible);
      if (candidates.length) return candidates[candidates.length - 1];
    }
    const mains = Array.from(document.querySelectorAll('main')).filter(isVisible);
    return mains.length ? mains[mains.length - 1] : document.body;
  }

  function inferExplicitOrHeadingRole(el, index) {
    const dataTurn = el.getAttribute('data-turn')?.toLowerCase();
    if (dataTurn === 'user' || dataTurn === 'assistant') return dataTurn;

    const roleAttr = (el.getAttribute('data-message-author-role') ?? el.querySelector('[data-message-author-role]')?.getAttribute('data-message-author-role') ?? '').toLowerCase();
    if (roleAttr === 'user' || roleAttr === 'assistant') return roleAttr;

    const heading = (el.querySelector('h4, h5, h6, .sr-only')?.textContent ?? '').toLowerCase();
    if (heading.includes('you said')) return 'user';
    if (heading.includes('chatgpt said') || heading.includes('assistant said')) return 'assistant';

    const cls = clsOf(el);
    if (cls.includes('user') || cls.includes('human')) return 'user';
    if (cls.includes('assistant') || cls.includes('response') || cls.includes('bot')) return 'assistant';

    return index % 2 === 0 ? 'user' : 'assistant';
  }

  function cleanText(node, noiseSelector) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    clone.querySelectorAll(noiseSelector).forEach(el => el.remove());

    // Preserve <pre> blocks as Markdown fenced code blocks
    clone.querySelectorAll('pre').forEach(pre => {
      const codeEl = pre.querySelector('code') ?? pre;
      const langClass = (codeEl.className || '').match(/language-([\w+#-]+)/i);
      const lang = langClass ? langClass[1] : '';
      const code = (codeEl.textContent ?? '').replace(/\n$/, '');
      if (code.trim()) {
        pre.replaceWith(document.createTextNode(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`));
      }
    });

    return (clone.innerText ?? clone.textContent ?? '')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/\t/g, ' ')
      .trim();
  }

  // ── Strategy runner (per-site fast path) ─────────────────────

  function runConfigStrategies(cfg, root, noiseSelector) {
    for (const strat of cfg.strategies) {
      try {
        const raw = root.querySelectorAll(strat.selector);
        if (!raw.length) continue;

        const nodes = dedupeNested(raw).filter(el => !el.closest(cfg.excludeChrome) && isVisible(el));
        const msgs = [];

        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const role = strat.role(el, msgs.length);
          if (role !== 'user' && role !== 'assistant') continue;
          const target = strat.inner ? strat.inner(el) : el;
          const content = cleanText(target, noiseSelector);
          if (content && content.length >= (strat.minLen ?? 1)) {
            msgs.push({ role, content });
          }
        }

        if (msgs.length > 0) {
          console.log(`[UniMemo ${cfg.name}] Strategy "${strat.name}" found ${msgs.length} messages`);
          return { messages: msgs, strategy: strat.name };
        }
      } catch (e) {
        console.warn(`[UniMemo ${cfg.name}] Strategy "${strat.name}" error:`, e.message);
      }
    }
    return null;
  }

  // ── Structural DOM fallback (works if selectors break) ───────

  function runStructuralFallback(cfg, root, noiseSelector) {
    try {
      const rootRect = root.getBoundingClientRect();
      // Find candidate containers with ≥2 visible substantial direct children
      const containers = [root, ...Array.from(root.querySelectorAll('div, section, article'))];
      let best = null;
      let bestScore = 0;

      for (const c of containers) {
        if (c.closest(cfg.excludeChrome) || !isVisible(c)) continue;
        const kids = Array.from(c.children).filter(k => {
          if (k.closest(cfg.excludeChrome) || !isVisible(k)) return false;
          const len = (k.innerText ?? '').trim().length;
          return len >= 8;
        });
        if (kids.length < 2) continue;

        const rect = c.getBoundingClientRect();
        if (rect.height < 200 || rect.width < 250) continue;

        // Prefer tall, scrollable containers with reasonable turn count
        const isScrollable = c.scrollHeight > c.clientHeight + 40;
        const score = kids.length * (isScrollable ? 3 : 1) * (rect.width / Math.max(rootRect.width, 1));
        if (score > bestScore) {
          bestScore = score;
          best = kids;
        }
      }

      if (!best || best.length < 2) return null;

      const cRect = best[0].parentElement.getBoundingClientRect();
      const msgs = [];

      best.forEach((el, i) => {
        const content = cleanText(el, noiseSelector);
        if (!content || content.length < 2) return;

        // Role guess: explicit attrs -> right-aligned bubble -> alternating
        let role = inferExplicitOrHeadingRole(el, -1);
        if (role !== 'user' && role !== 'assistant') {
          const r = el.getBoundingClientRect();
          const leftGap = r.left - cRect.left;
          const rightGap = cRect.right - r.right;
          const hasPre = Boolean(el.querySelector('pre'));
          if (!hasPre && leftGap > rightGap + 40 && r.width < cRect.width * 0.85) {
            role = 'user';
          } else {
            role = i % 2 === 0 ? 'user' : 'assistant';
          }
        }
        msgs.push({ role, content });
      });

      if (msgs.length > 0) {
        console.log(`[UniMemo ${cfg.name}] Strategy "structural-fallback" found ${msgs.length} messages`);
        return { messages: msgs, strategy: 'structural-fallback' };
      }
    } catch (e) {
      console.warn(`[UniMemo ${cfg.name}] Structural fallback error:`, e.message);
    }
    return null;
  }

  // ── Main entry ───────────────────────────────────────────────

  function scrapeConversation() {
    const cfg = detectSiteConfig();
    const root = getActiveRoot(cfg.rootSelector);
    const noiseSelector = [...BASE_NOISE, ...cfg.extraNoise].join(', ');

    const primary = runConfigStrategies(cfg, root, noiseSelector);
    if (primary) return { ...primary, platform: cfg.name };

    const fallback = runStructuralFallback(cfg, root, noiseSelector);
    if (fallback) return { ...fallback, platform: cfg.name };

    console.warn(`[UniMemo ${cfg.name}] No messages found`);
    return { messages: [], strategy: null, platform: cfg.name };
  }

  async function capture() {
    const { messages, strategy, platform } = scrapeConversation();
    if (!messages.length) {
      return {
        ok: false,
        count: 0,
        error: `No messages found on this ${platform} page. Open a conversation and wait for it to finish loading.`,
      };
    }

    const res = await new Promise(resolve => {
      chrome.runtime.sendMessage(
        { type: 'SAVE_CONTEXT', payload: { messages, platform } },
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

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'CAPTURE_NOW') {
      capture()
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, count: 0, error: err.message }));
      return true;
    }
  });

  console.log('[UniMemo] Universal hybrid scraper ready');
})();
