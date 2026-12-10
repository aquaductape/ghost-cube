function wrapRules(header: string, rules: string): string {
  return rules ? `${header} {\n${rules}\n}` : '';
}

function collectPropertyRules(rules: CSSRuleList): string {
  const declarations: string[] = [];
  for (const rule of rules) {
    if (rule instanceof CSSPropertyRule || rule instanceof CSSLayerStatementRule) {
      declarations.push(rule.cssText);
    } else if (rule instanceof CSSImportRule && rule.styleSheet) {
      let imported = readPropertyRules(rule.styleSheet);
      if (rule.layerName !== null) imported = wrapRules(`@layer ${rule.layerName}`, imported);
      if (rule.supportsText) imported = wrapRules(`@supports (${rule.supportsText})`, imported);
      declarations.push(imported);
    } else if (rule instanceof CSSMediaRule) {
      declarations.push(wrapRules(`@media ${rule.conditionText}`, collectPropertyRules(rule.cssRules)));
    } else if (rule instanceof CSSSupportsRule) {
      declarations.push(wrapRules(`@supports ${rule.conditionText}`, collectPropertyRules(rule.cssRules)));
    } else if (rule instanceof CSSLayerBlockRule) {
      declarations.push(wrapRules(`@layer ${rule.name}`, collectPropertyRules(rule.cssRules)));
    }
  }
  return declarations.filter(Boolean).join('\n');
}

function readPropertyRules(sheet: CSSStyleSheet): string {
  if (sheet.disabled) return '';
  let rules: CSSRuleList;
  try {
    rules = sheet.cssRules;
  } catch {
    return ''; // CSSOM is unavailable for opaque cross-origin stylesheets.
  }
  const declarations = collectPropertyRules(rules);
  return sheet.media.mediaText ? wrapRules(`@media ${sheet.media.mediaText}`, declarations) : declarations;
}

const STYLESHEET = 'style, link[rel~="stylesheet"]';

function canChangeStylesheets(record: MutationRecord): boolean {
  if (record.type === 'attributes') {
    return record.target instanceof Element && record.target.matches('style, link');
  }
  const container = record.target instanceof Element ? record.target : record.target.parentElement;
  if (container?.closest('style')) return true;
  return [...record.addedNodes, ...record.removedNodes].some((node) =>
    node instanceof Element && (node.matches(STYLESHEET) || !!node.querySelector(STYLESHEET)),
  );
}

export function mirrorHtmlStickerProperties(shadow: ShadowRoot, onChange?: () => void): () => void {
  if (typeof CSSPropertyRule === 'undefined') return () => {};
  // Browsers ignore @property inside a shadow root. Mirror only registrations
  // for the active sticker in a removable document stylesheet.
  const doc = shadow.ownerDocument;
  const style = doc.createElement('style');
  // Mount before running sticker scripts so their stylesheet discovery skips it.
  doc.head.prepend(style);
  const sync = (notify?: () => void): void => {
    const rules = [...shadow.styleSheets].map(readPropertyRules).join('\n');
    // Keep the sticker's layers separate and preserve existing registrations.
    const css = rules.includes('@property ') ? wrapRules('@layer', rules) : '';
    if (style.textContent === css) return;
    style.textContent = css;
    notify?.();
  };
  const observer = new MutationObserver((records) => {
    if (records.some(canChangeStylesheets)) sync(onChange);
  });
  const onLoad = (event: Event): void => {
    if (event.target instanceof Element && event.target.matches(STYLESHEET)) sync(onChange);
  };
  observer.observe(shadow, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['disabled', 'href', 'media', 'rel'],
  });
  shadow.addEventListener('load', onLoad, true);
  sync();
  return () => {
    observer.disconnect();
    shadow.removeEventListener('load', onLoad, true);
    style.remove();
  };
}
