(() => {
  const DEBUG_PREFIX = '[LinkedIn Feed Text Rewriter]';
  const POST_TEXT_SELECTOR = [
    '[data-test-id="main-feed-activity-card__commentary"]',
    '[data-testid="expandable-text-box"]',
    '.update-components-text',
    '.update-components-text-view',
    '.feed-shared-update-v2__description',
    '.feed-shared-inline-show-more-text',
  ].join(',');

  const COMMENT_EXCLUSION_SELECTOR = [
    '.comments-comment-item',
    '.comments-comments-list',
    '[data-test-id^="comments-"]',
    '[data-test-id*="comments-comment"]',
  ].join(',');

  const pendingRoots = new Set();
  let flushScheduled = false;
  const MAX_REWRITE_ATTEMPTS = 2;
  const RETRY_DELAY_MS = 1500;
  const rewriteStateByElement = new WeakMap();
  let nextToggleId = 1;
  const REWRITE_STATUS = {
    pending: 'pending',
    done: 'done',
    error: 'error',
  };

  function getVisibleText(element) {
    const visibleText =
      typeof element.innerText === 'string' ? element.innerText.trim() : '';

    if (visibleText) {
      return visibleText;
    }

    return typeof element.textContent === 'string'
      ? element.textContent.trim()
      : '';
  }

  function isExcludedCommentElement(element) {
    return Boolean(element.closest(COMMENT_EXCLUSION_SELECTOR));
  }

  function getRewriteState(element) {
    return rewriteStateByElement.get(element) || null;
  }

  function updateRewriteState(element, partialState) {
    const nextState = {
      ...(getRewriteState(element) || {}),
      ...partialState,
    };

    rewriteStateByElement.set(element, nextState);
    return nextState;
  }

  function getToggleId(element) {
    if (!element.dataset.yappinToggleId) {
      element.dataset.yappinToggleId = `yappin-toggle-${nextToggleId++}`;
    }

    return element.dataset.yappinToggleId;
  }

  function shouldIgnoreMutations(element) {
    const ignoreUntil = getRewriteState(element)?.ignoreMutationsUntil || 0;
    return performance.now() < ignoreUntil;
  }

  function isProcessablePostTextElement(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }

    if (element.dataset.rewriteStatus) {
      return false;
    }

    if (!element.matches(POST_TEXT_SELECTOR)) {
      return false;
    }

    if (isExcludedCommentElement(element)) {
      return false;
    }

    return getVisibleText(element).length > 0;
  }

  function collectTextNodes(element) {
    const textNodes = [];
    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!(node.parentElement instanceof HTMLElement)) {
            return NodeFilter.FILTER_REJECT;
          }

          if (!node.nodeValue || !node.nodeValue.trim()) {
            return NodeFilter.FILTER_REJECT;
          }

          const parent = node.parentElement;
          const parentTag = parent.tagName;

          if (
            parentTag === 'SCRIPT' ||
            parentTag === 'STYLE' ||
            parentTag === 'NOSCRIPT'
          ) {
            return NodeFilter.FILTER_REJECT;
          }

          if (parent.closest('button, [role="button"], [contenteditable="true"]')) {
            return NodeFilter.FILTER_REJECT;
          }

          return NodeFilter.FILTER_ACCEPT;
        },
      }
    );

    let currentNode = walker.nextNode();

    while (currentNode) {
      textNodes.push(currentNode);
      currentNode = walker.nextNode();
    }

    return textNodes;
  }

  function isEllipsisOnlyText(text) {
    return /^[.\u2026]+$/.test(text.trim());
  }

  function getTextNodeReplacementScore(textNode) {
    if (!(textNode.parentElement instanceof HTMLElement)) {
      return Number.NEGATIVE_INFINITY;
    }

    const parent = textNode.parentElement;
    const textValue = textNode.nodeValue?.trim() || '';
    const style = window.getComputedStyle(parent);
    const rect = parent.getBoundingClientRect();
    let score = 0;

    if (!parent.closest('a')) {
      score += 8;
    }

    if (!isEllipsisOnlyText(textValue)) {
      score += 10;
    } else {
      score -= 20;
    }

    if (style.display !== 'none' && style.visibility !== 'hidden') {
      score += 4;
    } else {
      score -= 20;
    }

    if (rect.width > 4 || rect.height > 4) {
      score += 12;
    } else {
      score -= 10;
    }

    if (
      parent.closest('.visually-hidden, .screen-reader-text, .sr-only') ||
      ((rect.width <= 2 || rect.height <= 2) &&
        style.overflow === 'hidden' &&
        (style.clip !== 'auto' || style.clipPath !== 'none'))
    ) {
      score -= 30;
    }

    return score;
  }

  function selectReplacementTextNode(textNodes) {
    let bestTextNode = null;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (const textNode of textNodes) {
      const score = getTextNodeReplacementScore(textNode);

      if (score > bestScore) {
        bestScore = score;
        bestTextNode = textNode;
      }
    }

    return bestTextNode || textNodes[0];
  }

  function requestTransformedText(originalText) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          type: 'rewriteLinkedInPostText',
          payload: {
            text: originalText,
          },
        },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }

          if (!response || response.ok !== true) {
            reject(
              new Error(
                response?.error || 'LLM rewrite request failed without a response.'
              )
            );
            return;
          }

          if (typeof response.text !== 'string' || !response.text.trim()) {
            reject(new Error('LLM rewrite response was empty.'));
            return;
          }

          resolve(response.text.trim());
        }
      );
    });
  }

  function pingBackgroundWorker() {
    chrome.runtime.sendMessage({ type: 'pingLinkedInRewriter' }, (response) => {
      if (chrome.runtime.lastError) {
        console.warn(
          `${DEBUG_PREFIX} background worker is not reachable.`,
          chrome.runtime.lastError
        );
        return;
      }

      console.info(`${DEBUG_PREFIX} background worker ready:`, response);
    });
  }

  function getRewriteAttemptCount(element) {
    const attemptCount = Number.parseInt(element.dataset.rewriteAttempts || '0', 10);
    return Number.isFinite(attemptCount) ? attemptCount : 0;
  }

  function scheduleRetry(element) {
    const attemptCount = getRewriteAttemptCount(element);

    if (attemptCount >= MAX_REWRITE_ATTEMPTS) {
      console.warn(
        `${DEBUG_PREFIX} giving up after failed rewrite attempts:`,
        attemptCount
      );
      return;
    }

    delete element.dataset.rewriteStatus;

    window.setTimeout(() => {
      if (!element.isConnected || element.dataset.replaced === 'true') {
        return;
      }

      void replaceElementText(element);
    }, RETRY_DELAY_MS);
  }

  function replaceTextNodes(textNodes, replacementText) {
    const replacementTarget = selectReplacementTextNode(textNodes);

    for (const textNode of textNodes) {
      if (textNode === replacementTarget) {
        textNode.nodeValue = replacementText;
      } else {
        textNode.nodeValue = '';
      }
    }
  }

  function forceReplaceElementText(element, replacementText) {
    element.textContent = replacementText;
  }

  function setCollapsedPresentation(element) {
    element.style.setProperty('display', '-webkit-box', 'important');
    element.style.setProperty('-webkit-box-orient', 'vertical', 'important');
    element.style.setProperty('-webkit-line-clamp', '3', 'important');
    element.style.setProperty('overflow', 'hidden', 'important');
    element.style.setProperty('max-height', 'none', 'important');
    element.style.setProperty('white-space', 'pre-wrap', 'important');
  }

  function setExpandedPresentation(element) {
    element.style.setProperty('display', 'block', 'important');
    element.style.setProperty('-webkit-box-orient', 'initial', 'important');
    element.style.setProperty('-webkit-line-clamp', 'unset', 'important');
    element.style.setProperty('overflow', 'visible', 'important');
    element.style.setProperty('max-height', 'none', 'important');
    element.style.setProperty('white-space', 'pre-wrap', 'important');
  }

  function createToggleButton(element) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.yappinToggleFor = getToggleId(element);
    button.style.setProperty('margin-top', '6px');
    button.style.setProperty('padding', '0');
    button.style.setProperty('border', '0');
    button.style.setProperty('background', 'transparent');
    button.style.setProperty('font', 'inherit');
    button.style.setProperty('font-weight', '600');
    button.style.setProperty('color', '#666666');
    button.style.setProperty('cursor', 'pointer');
    button.style.setProperty('display', 'none');

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();

      const state = getRewriteState(element);

      if (!state?.rewrittenText) {
        return;
      }

      updateRewriteState(element, {
        expanded: !state.expanded,
        ignoreMutationsUntil: performance.now() + 250,
      });
      syncExpandedState(element);
    });

    return button;
  }

  function getOrCreateToggleButton(element) {
    const state = getRewriteState(element);

    if (state?.toggleButton instanceof HTMLButtonElement && state.toggleButton.isConnected) {
      return state.toggleButton;
    }

    if (!(element.parentElement instanceof HTMLElement)) {
      return null;
    }

    const toggleId = getToggleId(element);
    let button = element.parentElement.querySelector(
      `button[data-yappin-toggle-for="${toggleId}"]`
    );

    if (!(button instanceof HTMLButtonElement)) {
      button = createToggleButton(element);
      element.insertAdjacentElement('afterend', button);
    }

    updateRewriteState(element, { toggleButton: button });
    return button;
  }

  function syncExpandedState(element) {
    const state = getRewriteState(element);

    if (!state?.rewrittenText) {
      return;
    }

    const button = getOrCreateToggleButton(element);

    setCollapsedPresentation(element);
    const shouldShowToggle =
      element.scrollHeight > element.clientHeight + 1 || state.rewrittenText.length > 220;

    if (!shouldShowToggle) {
      setExpandedPresentation(element);

      if (button) {
        button.style.setProperty('display', 'none');
      }

      updateRewriteState(element, { expanded: true });
      return;
    }

    if (state.expanded) {
      setExpandedPresentation(element);
    } else {
      setCollapsedPresentation(element);
    }

    if (button) {
      button.textContent = state.expanded ? 'less' : 'more';
      button.style.setProperty('display', 'inline-block');
    }
  }

  function applyReplacementToElement(element, replacementText) {
    updateRewriteState(element, {
      ignoreMutationsUntil: performance.now() + 250,
    });

    const currentTextNodes = collectTextNodes(element);

    if (currentTextNodes.length === 0) {
      forceReplaceElementText(element, replacementText);
      syncExpandedState(element);
      return;
    }

    replaceTextNodes(currentTextNodes, replacementText);

    const visibleTextAfterReplace = getVisibleText(element);

    if (!visibleTextAfterReplace || visibleTextAfterReplace === replacementText) {
      return;
    }

    if (!visibleTextAfterReplace.includes(replacementText)) {
      console.info(`${DEBUG_PREFIX} text node replacement did not stick, forcing element text.`);
      forceReplaceElementText(element, replacementText);
    }

    syncExpandedState(element);
  }

  function markRewriteApplied(element, originalText, replacementText) {
    updateRewriteState(element, {
      originalText,
      rewrittenText: replacementText,
      expanded: false,
      ignoreMutationsUntil: performance.now() + 250,
    });
    element.dataset.rewriteStatus = REWRITE_STATUS.done;
    element.dataset.replaced = 'true';
  }

  function needsRewriteReapplication(element) {
    const appliedText = getRewriteState(element)?.rewrittenText;

    if (!appliedText) {
      return false;
    }

    return getVisibleText(element) !== appliedText;
  }

  function reapplyCachedRewrite(element) {
    const rewrittenText = getRewriteState(element)?.rewrittenText;

    if (!rewrittenText) {
      return false;
    }

    applyReplacementToElement(element, rewrittenText);
    element.dataset.rewriteStatus = REWRITE_STATUS.done;
    element.dataset.replaced = 'true';
    return true;
  }

  function scheduleReapply(element) {
    if (!(element instanceof HTMLElement)) {
      return;
    }

    if (shouldIgnoreMutations(element)) {
      return;
    }

    if (!needsRewriteReapplication(element)) {
      return;
    }

    console.info(`${DEBUG_PREFIX} detected LinkedIn re-render, reapplying cached rewrite.`);
    reapplyCachedRewrite(element);
  }

  async function replaceElementText(element) {
    const originalText = getVisibleText(element);

    if (!originalText) {
      return;
    }

    const textNodes = collectTextNodes(element);

    if (textNodes.length === 0) {
      return;
    }

    const nextAttempt = getRewriteAttemptCount(element) + 1;
    element.dataset.rewriteAttempts = String(nextAttempt);
    element.dataset.rewriteStatus = REWRITE_STATUS.pending;

    console.info(`${DEBUG_PREFIX} rewriting post text.`, {
      attempt: nextAttempt,
      preview: originalText.slice(0, 120),
    });

    try {
      const transformedText = await requestTransformedText(originalText);

      if (!element.isConnected) {
        return;
      }

      applyReplacementToElement(element, transformedText);
      markRewriteApplied(element, originalText, transformedText);
      syncExpandedState(element);

      console.info(`${DEBUG_PREFIX} rewrite applied.`, {
        preview: transformedText.slice(0, 120),
      });
    } catch (error) {
      element.dataset.rewriteStatus = REWRITE_STATUS.error;
      console.warn(`${DEBUG_PREFIX} failed to rewrite post text.`, error);
      scheduleRetry(element);
    }
  }

  function processRoot(root) {
    if (!(root instanceof Element)) {
      return;
    }

    if (isProcessablePostTextElement(root)) {
      void replaceElementText(root);
    }

    const candidates = root.querySelectorAll(POST_TEXT_SELECTOR);

    for (const candidate of candidates) {
      if (isProcessablePostTextElement(candidate)) {
        void replaceElementText(candidate);
      }
    }
  }

  function flushPendingRoots() {
    flushScheduled = false;

    if (pendingRoots.size === 0) {
      return;
    }

    const roots = Array.from(pendingRoots);
    pendingRoots.clear();

    const filteredRoots = roots.filter((root) => {
      for (const otherRoot of roots) {
        if (root !== otherRoot && otherRoot.contains(root)) {
          return false;
        }
      }

      return true;
    });

    for (const root of filteredRoots) {
      processRoot(root);
    }
  }

  function queueRoot(root) {
    if (!(root instanceof Element)) {
      return;
    }

    pendingRoots.add(root);

    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flushPendingRoots);
    }
  }

  function startObserver() {
    if (!(document.body instanceof HTMLBodyElement)) {
      return;
    }

    console.info(`${DEBUG_PREFIX} content script loaded.`);
    pingBackgroundWorker();
    processRoot(document.body);
    console.info(
      `${DEBUG_PREFIX} initial candidate count:`,
      document.querySelectorAll(POST_TEXT_SELECTOR).length
    );

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          for (const addedNode of mutation.addedNodes) {
            if (addedNode.nodeType !== Node.ELEMENT_NODE) {
              continue;
            }

            queueRoot(addedNode);
          }
        }

        const mutationTarget =
          mutation.target instanceof HTMLElement
            ? mutation.target
            : mutation.target?.parentElement;

        if (!(mutationTarget instanceof HTMLElement)) {
          continue;
        }

        const postContainer = mutationTarget.closest(POST_TEXT_SELECTOR);

        if (postContainer instanceof HTMLElement) {
          scheduleReapply(postContainer);
        }

        if (mutationTarget.matches?.(POST_TEXT_SELECTOR)) {
          scheduleReapply(mutationTarget);
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true,
    });

    for (const existingElement of document.querySelectorAll(POST_TEXT_SELECTOR)) {
      if (existingElement instanceof HTMLElement && needsRewriteReapplication(existingElement)) {
        scheduleReapply(existingElement);
      }
    }

    console.info(`${DEBUG_PREFIX} mutation observer started.`);
  }

  if (document.body) {
    startObserver();
  } else {
    window.addEventListener('DOMContentLoaded', startObserver, { once: true });
  }
})();
