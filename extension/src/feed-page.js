/* exported readFeedPosts, advanceFeed */
// A source link is for navigation. Only a recognized permalink identifies a record.
function linkedInPermalinkId(value, comment = false) {
  if (!/^https?:\/\//i.test(value || '')) return '';
  let url;
  try { url = new URL(value); } catch { return ''; }
  if (!['https:', 'http:'].includes(url.protocol) || !/^(?:[\w-]+\.)?linkedin\.com$/i.test(url.hostname)) return '';
  if (comment) return url.searchParams.get('commentUrn') || '';
  const path = url.pathname.replace(/\/+$/, '');
  const activity = path.match(/^\/feed\/(?:update|share)\/(urn:li:[\w-]+:\d+)$/i) ||
    path.match(/^\/posts\/[^/]*-activity-(\d+)(?:-[^/]*)?$/i);
  if (activity) return activity[1].startsWith('urn:') ? activity[1] : 'urn:li:activity:' + activity[1];
  if (/^\/groups\/[^/]+$/.test(path)) return url.searchParams.get('highlightedUpdateUrn') || '';
  return /^\/(?:posts|pulse|feed\/(?:update|share))\/[^/]+$/i.test(path) ? 'https://www.linkedin.com' + path : '';
}
if (typeof module !== 'undefined' && module.exports) module.exports = { linkedInPermalinkId };

function readFeedPosts(seenIds, limit, expectedUrl) {
  if (expectedUrl) {
    try {
      const expected = new URL(expectedUrl);
      const current = new URL(location.href);
      const expectedHost = expected.hostname.replace(/^www\./i, '');
      const currentHost = current.hostname.replace(/^www\./i, '');
      if (expected.protocol !== current.protocol || expectedHost !== currentHost || expected.pathname.replace(/\/+$/, '') !== current.pathname.replace(/\/+$/, '')) return [];
    } catch { return []; }
  }
  const primarySelectors = [
    'div.feed-shared-update-v2',
    'article.feed-shared-update-v2',
    'div[data-view-name="feed-full-update"]',
    '[data-testid="feed-update"]',
    'div[data-urn^="urn:li:ugcPost:"]',
    'div[data-urn^="urn:li:share:"]',
    'div[data-urn*="activity"]',
    'div[data-id*="urn:li:activity"]',
    'div[data-test-id*="post"]',
    'div[id^="expanded"][id*="FeedType"]',
    '[role="listitem"][componentkey*="update-card-focus"]',
  ];
  const commentSelectors = ['.comments-comment-item', 'article.comments-comment-entity', '[data-test-id="comment"]',
    '[data-urn^="urn:li:comment:"]', '[data-id^="urn:li:comment:"]'];
  const commentSelector = commentSelectors.join(',');
  const selector = primarySelectors.join(',');
  const specificCards = primarySelectors.filter((s) => !s.includes('data-test-id')).join(',');
  // Read the rendered card without modifying the live page or including nested replies.
  const ownText = (node, exclude = commentSelector) => {
    if (!node.querySelector(exclude)) return node.innerText || '';
    return [...node.childNodes].map((child) => {
      if (child.nodeType === 3) return child.textContent;
      if (child.nodeType !== 1 || child.matches(exclude)) return '';
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(child) : null;
      if (child.getAttribute('aria-hidden') === 'true' || style?.display === 'none' || style?.visibility === 'hidden') return '';
      // LinkedIn's current renderer uses display:contents/data-display-contents
      // wrappers. They have no own layout rect but contain the visible post text.
      if (!child.getClientRects().length && style?.display !== 'contents' && child.getAttribute('data-display-contents') !== 'true') return '';
      return ownText(child, exclude);
    }).join('\n');
  };
  const ownedElements = (node, query) => {
    const owner = node.closest(commentSelector);
    return [...node.querySelectorAll(query)].filter((child) => child.closest(commentSelector) === owner);
  };
  const simpleHash = (value) => { let h = 2166136261; for (const ch of String(value)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return ('00000000' + (h >>> 0).toString(16)).slice(-8); };
  const clean = (value, max = 30000) => String(value || '').replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
  const dateFromText = (value) => {
    const text = String(value || '').trim().toLowerCase();
    const match = text.match(/^(\d+)\s*(m|min|h|hr|d|day|w|week|mo|month|y|yr|year)s?\b/);
    if (match) {
      const amount = Number(match[1]);
      const units = { m: 60000, min: 60000, h: 3600000, hr: 3600000, d: 86400000, day: 86400000, w: 604800000, week: 604800000, mo: 2592000000, month: 2592000000, y: 31536000000, yr: 31536000000, year: 31536000000 };
      return new Date(Date.now() - amount * (units[match[2]] || 0)).toISOString();
    }
    if (/^yesterday\b/.test(text)) return new Date(Date.now() - 86400000).toISOString();
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  };
  const timestamp = (node, text) => {
    const [time] = ownedElements(node, 'time[datetime], time, [datetime]');
    let raw = time?.getAttribute('datetime') || time?.innerText || time?.getAttribute('aria-label') || time?.getAttribute('title') || '';
    if (!raw) {
      const match = text.match(/(?:^|\n)\s*(\d+\s*(?:m|min|h|hr|d|day|w|week|mo|month|y|yr|year)s?|yesterday)\s*[•·]/i);
      raw = match ? match[1] : '';
    }
    return { raw: clean(raw, 120), iso: dateFromText(raw) };
  };
  const linkFor = (node) => ownedElements(node, 'a[href]').find((a) => {
    const commentLink = node.matches(commentSelector) && linkedInPermalinkId(a.href, true);
    if (!commentLink && !linkedInPermalinkId(a.href)) return false;
    const label = [a.innerText, a.getAttribute('aria-label'), a.title].filter(Boolean).join(' ').trim();
    return a.matches('[rel~="bookmark"]') || a.querySelector('time, [datetime]') ||
      /^(?:\d+\s*(?:m|h|d|w|mo|y)\b|(?:open|view|original|link to) (?:this )?(?:post|comment)\b|permalink\b)/i.test(label) ||
      commentLink;
  })?.href || '';
  const authorFor = (node) => {
    if (!node) return '';
    const candidates = ownedElements(node, '.update-components-actor__name, [data-test-id="actor-name"], a[href*="/in/"], a[href*="/company/"], a[href*="/groups/"]');
    return clean(candidates.map((candidate) => candidate.innerText).find((value) => clean(value, 300)) || '', 300);
  };
  const classify = (node, text) => {
    const lower = text.toLowerCase();
    if (node.matches('[data-sponsored], .feed-shared-update-v2--is-sponsored') || /\bsponsored\b|\bpromoted\b/.test(lower)) return 'sponsored';
    if (/\breposted\b|\breposted this\b|\breshared\b/.test(lower)) return 'repost';
    return 'original';
  };
  const nativeId = (node) => node?.getAttribute('data-urn') || node?.getAttribute('data-id');
  const stableDigest = (node) => simpleHash(clean(ownText(node, commentSelector + ',time,[datetime],button,[role="button"]')).replace(/\s+/g, ' '));
  const postIdentity = (node, link) => nativeId(node) ||
    nativeId(ownedElements(node, '[data-urn^="urn:li:activity:"], [data-id^="urn:li:activity:"]')[0]) ||
    linkedInPermalinkId(link) || stableDigest(node);
  // Older installs used the entire card, including replies, for fallback IDs.
  const legacyLink = (node) => [...node.querySelectorAll('a[href]')].map((a) => a.href).find((href) => /linkedin\.com\/(posts|feed\/update|feed\/share|pulse|groups\/[^/]+\/\?[^#]*highlightedUpdateUrn|activity:)/i.test(href)) || '';
  const legacyPostId = (node) => node.getAttribute('data-urn') || node.getAttribute('data-id') || legacyLink(node) || simpleHash(clean(node.innerText).slice(0, 400));
  const toItem = (node, parent, isComment) => {
    const text = clean(ownText(node));
    // Brief comments can consist entirely of the address or a labeled mail link.
    if (text.length < 30 && !text.includes('@') && !ownedElements(node, 'a[href^="mailto:"], a[href^="tel:"]').length) return null;
    const time = timestamp(node, text);
    const parentLink = parent ? linkFor(parent) : '';
    const parentPostId = parent ? postIdentity(parent, parentLink) : null;
    const ownLink = linkFor(node);
    const link = ownLink || parentLink;
    let postId = postIdentity(node, link);
    if (isComment) {
      const commentId = nativeId(node) || linkedInPermalinkId(ownLink, true);
      postId = commentId && commentId !== parentPostId ? commentId : `${parentPostId || link || 'feed'}:comment:${stableDigest(node)}`;
    }
    if (seen.has(postId)) return null;
    const previousId = isComment
      ? `${parent?.getAttribute('data-urn') || legacyLink(node) || (parent && legacyLink(parent)) || 'feed'}:comment:${simpleHash(clean(node.innerText))}`
      : legacyPostId(node);
    return { postId, parentPostId, previousId, previousParentId: parent ? legacyPostId(parent) : null,
      sourceUrl: link || location.href, title: document.title, postType: isComment ? 'comment' : classify(node, text),
      postedAt: time.iso, postedAtText: time.raw, author: authorFor(node) || authorFor(parent), text,
      links: ownedElements(node, 'a[href]').map((a) => a.href).slice(0, 100) };
  };
  const seen = new Set(seenIds);
  const posts = [];
  const cards = new Set();
  for (const node of document.querySelectorAll(selector + ',' + commentSelector)) {
    const isComment = node.matches(commentSelector);
    if (!isComment && node.closest(commentSelector)) continue;
    let parent = node.parentElement?.closest(selector);
    while (parent && !cards.has(parent)) parent = parent.parentElement?.closest(selector);
    if (!isComment) {
      if (parent) continue;
      // A generic test ID may identify a results list containing several actual cards.
      if (node.matches('div[data-test-id*="post"]') && !node.matches(specificCards) &&
          ownedElements(node, selector).length) continue;
      cards.add(node);
    }
    const item = toItem(node, parent, isComment);
    if (!item) continue;
    seen.add(item.postId);
    posts.push(item);
    if (posts.length >= limit) break;
  }
  return posts;
}

// Called in the LinkedIn tab that the user selected for this scan.
function advanceFeed(previousControl) {
  const feed = document.querySelector('main, [role="main"]') || document.body;
  const controls = [...feed.querySelectorAll('button, a[href], [role="button"]')];
  const label = (node) => (node.getAttribute('aria-label') || node.innerText || '').trim().replace(/\s+/g, ' ');
  const control = controls.find((node) => {
    if (node.disabled || node.getAttribute('aria-disabled') === 'true' || !node.getClientRects().length) return false;
    if (node.closest('article, .feed-shared-update-v2, [data-urn*="activity"], [componentkey*="update-card-focus"]')) return false;
    if (node.matches('a[rel~="next"]')) return true;
    return /^(?:show|load|see) (?:more|new) (?:results?|posts?)(?: now)?$/i.test(label(node)) ||
      /^(?:load|show|see) more/i.test(node.getAttribute('aria-label') || '') ||
      /(?:load|show|see)[-_ ]?more/i.test(node.className || '') ||
      ((node.matches('.artdeco-pagination__button--next') || node.closest('nav, [class*="pagination"]')) &&
       /^(?:go to )?next(?: page)?$/i.test(label(node)));
  });
  if (control) {
    const page = feed.querySelector('[aria-current="page"]')?.textContent || '';
    const key = [location.href, page, label(control), control.href || ''].join('|');
    if (key !== previousControl) control.click();
    return { control: key, moved: false };
  }
  // Some feeds only load from an intersection sentinel inside a scrollable pane.
  const card = feed.querySelector('.feed-shared-update-v2, [data-view-name="feed-full-update"], [data-urn*="activity"], [componentkey*="update-card-focus"]');
  const candidates = [];
  for (let pane = card?.parentElement || feed; pane; pane = pane.parentElement) candidates.push(pane);
  candidates.push(document.scrollingElement, document.documentElement, document.body);
  const scrollable = candidates.filter(Boolean).find((candidate) =>
    candidate.scrollHeight > candidate.clientHeight && /auto|scroll|overlay/.test(getComputedStyle(candidate).overflowY)) ||
    document.scrollingElement || document.documentElement || document.body;
  const pane = scrollable;
  if (!pane) return { control: '', moved: false };
  const before = pane.scrollTop;
  const viewportHeight = pane.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 800);
  const amount = Math.max(1, Math.floor(viewportHeight * 0.85));
  pane.scrollTop = Math.min(pane.scrollTop + amount, pane.scrollHeight);
  if (pane === document.scrollingElement && typeof window !== 'undefined' && window.scrollBy) window.scrollBy(0, amount);
  return { control: '', moved: pane.scrollTop > before };
}
