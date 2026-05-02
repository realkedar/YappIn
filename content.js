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

  function transformText(originalText) {
    void originalText;
    return '[LLM placeholder] This post text has been transformed.';
  }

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

  function isProcessablePostTextElement(element) {
    if (!(element instanceof HTMLElement)) {
      return false;
    }

    if (element.dataset.replaced === 'true') {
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

  function selectReplacementTextNode(textNodes) {
    for (const textNode of textNodes) {
      if (
        textNode.parentElement instanceof HTMLElement &&
        !textNode.parentElement.closest('a')
      ) {
        return textNode;
      }
    }

    return textNodes[0];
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

  function replaceElementText(element) {
    const originalText = getVisibleText(element);

    if (!originalText) {
      return;
    }

    const transformedText = transformText(originalText).trim();

    if (!transformedText) {
      return;
    }

    const textNodes = collectTextNodes(element);

    if (textNodes.length === 0) {
      return;
    }

    replaceTextNodes(textNodes, transformedText);
    element.dataset.replaced = 'true';
  }

  function processRoot(root) {
    if (!(root instanceof Element)) {
      return;
    }

    if (isProcessablePostTextElement(root)) {
      replaceElementText(root);
    }

    const candidates = root.querySelectorAll(POST_TEXT_SELECTOR);

    for (const candidate of candidates) {
      if (isProcessablePostTextElement(candidate)) {
        replaceElementText(candidate);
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
    processRoot(document.body);
    console.info(
      `${DEBUG_PREFIX} initial processed elements:`,
      document.querySelectorAll('[data-replaced="true"]').length
    );

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== 'childList') {
          continue;
        }

        for (const addedNode of mutation.addedNodes) {
          if (addedNode.nodeType !== Node.ELEMENT_NODE) {
            continue;
          }

          queueRoot(addedNode);
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });

    console.info(`${DEBUG_PREFIX} mutation observer started.`);
  }

  if (document.body) {
    startObserver();
  } else {
    window.addEventListener('DOMContentLoaded', startObserver, { once: true });
  }
})();
