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

  function shouldIgnoreMutations(element) {
    const ignoreUntil = getRewriteState(element)?.ignoreMutationsUntil || 0;
    return performance.now() < ignoreUntil;
  }

  function getPrimaryPostTextElement(element) {
    if (!(element instanceof HTMLElement)) {
      return null;
    }

    let primaryElement = element.matches(POST_TEXT_SELECTOR)
      ? element
      : element.closest(POST_TEXT_SELECTOR);

    if (!(primaryElement instanceof HTMLElement)) {
      return null;
    }

    let ancestorMatch = primaryElement.parentElement?.closest(POST_TEXT_SELECTOR);

    while (ancestorMatch instanceof HTMLElement) {
      primaryElement = ancestorMatch;
      ancestorMatch = primaryElement.parentElement?.closest(POST_TEXT_SELECTOR);
    }

    if (isExcludedCommentElement(primaryElement)) {
      return null;
    }

    return primaryElement;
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

    if (getPrimaryPostTextElement(element) !== element) {
      return false;
    }

    return getVisibleText(element).length > 0;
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

  function getReplyElement(element) {
    const replyElement = getRewriteState(element)?.replyElement;
    return replyElement instanceof HTMLElement ? replyElement : null;
  }

  function styleReplyElement(replyElement) {
    replyElement.dataset.yappinReply = 'true';
    replyElement.style.display = 'block';
    replyElement.style.marginTop = '8px';
    replyElement.style.paddingLeft = '12px';
    replyElement.style.borderLeft = '2px solid rgba(0, 0, 0, 0.18)';
    replyElement.style.fontStyle = 'italic';
    replyElement.style.whiteSpace = 'pre-wrap';
    replyElement.style.opacity = '0.9';
  }

  function removeReplyElement(element) {
    const replyElement = getReplyElement(element);

    if (replyElement?.isConnected) {
      replyElement.remove();
    }

    if (getRewriteState(element)?.replyElement) {
      updateRewriteState(element, {
        replyElement: null,
      });
    }
  }

  function hasInjectedReply(element, rewrittenText) {
    if (!rewrittenText) {
      return false;
    }

    const replyElement = getReplyElement(element);

    if (!(replyElement instanceof HTMLElement) || !replyElement.isConnected) {
      return false;
    }

    if (replyElement.parentElement !== element.parentElement) {
      return false;
    }

    return replyElement.textContent === rewrittenText;
  }

  function ensureReplyElement(element, rewrittenText) {
    if (!(element.parentElement instanceof HTMLElement) || !rewrittenText) {
      return false;
    }

    let replyElement = getReplyElement(element);

    if (!(replyElement instanceof HTMLElement)) {
      replyElement = document.createElement('div');
      styleReplyElement(replyElement);
      updateRewriteState(element, {
        replyElement,
      });
    }

    replyElement.textContent = rewrittenText;

    if (
      replyElement.parentElement !== element.parentElement ||
      replyElement.previousElementSibling !== element
    ) {
      element.insertAdjacentElement('afterend', replyElement);
    }

    return true;
  }

  function markRewriteApplied(element, originalText, replacementText) {
    updateRewriteState(element, {
      originalText,
      rewrittenText: replacementText,
      ignoreMutationsUntil: performance.now() + 250,
    });
    ensureReplyElement(element, replacementText);
    element.dataset.rewriteStatus = REWRITE_STATUS.done;
    element.dataset.replaced = 'true';
  }

  function needsRewriteReapplication(element) {
    const appliedText = getRewriteState(element)?.rewrittenText;

    if (!appliedText) {
      return false;
    }

    return !hasInjectedReply(element, appliedText);
  }

  function reapplyCachedRewrite(element) {
    const rewrittenText = getRewriteState(element)?.rewrittenText;

    if (!rewrittenText) {
      return false;
    }

    ensureReplyElement(element, rewrittenText);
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

      markRewriteApplied(element, originalText, transformedText);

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

  function cleanupRemovedRoot(root) {
    if (!(root instanceof Element)) {
      return;
    }

    if (root instanceof HTMLElement) {
      removeReplyElement(root);
    }

    for (const candidate of root.querySelectorAll(POST_TEXT_SELECTOR)) {
      if (candidate instanceof HTMLElement) {
        removeReplyElement(candidate);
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

          for (const removedNode of mutation.removedNodes) {
            if (removedNode.nodeType !== Node.ELEMENT_NODE) {
              continue;
            }

            cleanupRemovedRoot(removedNode);
          }
        }

        const mutationTarget =
          mutation.target instanceof HTMLElement
            ? mutation.target
            : mutation.target?.parentElement;

        if (!(mutationTarget instanceof HTMLElement)) {
          continue;
        }

        const postContainer = getPrimaryPostTextElement(mutationTarget);

        if (postContainer instanceof HTMLElement) {
          scheduleReapply(postContainer);
        }

        if (
          mutationTarget.matches?.(POST_TEXT_SELECTOR) &&
          getPrimaryPostTextElement(mutationTarget) === mutationTarget
        ) {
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
