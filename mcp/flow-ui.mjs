// Executed only on the Flow page. Return decisions, never account labels, signed
// URLs, prompts, body text or account chooser contents to MCP.
export async function flowUI(action, { account, project, prompt, aspectRatio, asset,
  maxPlanCredits = 0, planBalance, cost, expectedQuote, shared, preparing } = {}) {
  const fail = status => ({ status });
  if (location.origin === 'https://accounts.google.com') {
    return fail(/challenge|verify/i.test(location.pathname) ? 'VERIFICATION_REQUIRED' : 'AUTH_REQUIRED');
  }
  if (location.origin !== 'https://flow.google.com' || location.protocol !== 'https:') {
    return fail(location.href === 'about:blank' ? 'LOADING' : 'UNAVAILABLE');
  }
  if (!document.body) return fail('LOADING');
  const visible = el => el.getClientRects().length && !el.closest('[inert],[aria-hidden=true],[hidden]') &&
    getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).display !== 'none' &&
    getComputedStyle(el).opacity !== '0' && el.checkVisibility?.({ opacityProperty: true }) !== false;
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const one = list => list.length === 1 ? list[0] : null;
  const text = el => el?.innerText?.trim().replace(/\s+/g, ' ') || '';
  const usable = el => el && !el.disabled && el.ariaDisabled !== 'true';
  const click = (el, status = 'CONTROL_UNAVAILABLE', locateOnly = false) => {
    if (!usable(el)) return fail(status);
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) return fail('MANUAL_REQUIRED');
    if (locateOnly) return { status: 'OK', x, y };
    el.click();
    return { status: 'OK' };
  };
  const buttons = all('button,[role=button],a');
  const label = name => one(buttons.filter(b => b.ariaLabel === name));
  const dialogs = all('[role=dialog],[role=alertdialog]').filter(d => {
    const r = d.getBoundingClientRect();
    return d.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  const panel = one(dialogs.filter(d => /Switch account|切换帐号|切換帳戶/i.test(d.innerText)));
  const alerts = all('[role=alert],h1,h2,[role=alertdialog]').map(text).join('\n');
  const screen = project ? alerts : document.body.innerText;
  if (/verify (?:you|your)|unusual traffic|captcha challenge|验证您|驗證您/i.test(screen) ||
      all('iframe[title*="challenge" i]').length) return fail('VERIFICATION_REQUIRED');
  if (/not (?:yet )?available in|unsupported (?:country|region)|access denied|not eligible|地区不支持|不適用於|无法使用/i.test(screen)) return fail('UNAVAILABLE');
  if (/daily limit|out of credits|rate limit|too many requests|quota exceeded|已达上限/i.test(screen)) return fail('QUOTA_EXCEEDED');
  if (buttons.some(b => /^(sign in( with google)?|log in|登录|登入)$/i.test(text(b)))) return fail('AUTH_REQUIRED');
  if (action === 'verify' && !panel && (!dialogs.length ||
      (dialogs.length === 1 && dialogs[0].closest('flow-account-panel')))) return fail('ACCOUNT_LOADING');
  if (dialogs.some(d => d !== panel)) return fail('MANUAL_REQUIRED');
  if (/generation failed|failed to generate|couldn.t generate|blocked by|生成失败/i.test(alerts)) return fail('GENERATION_FAILED');

  const newProject = one(buttons.filter(b => /^(add )?(New project|新建项目|新增專案)$/i.test(text(b))));
  const id = location.pathname.match(/^\/project\/([\w-]+)\/?$/)?.[1];
  if (project && id !== project) return fail('PROJECT_CHANGED');
  const editor = one(all('[role=textbox][contenteditable=true]'));
  // Flow marks the header aria-hidden while a settings or account panel is
  // open. Read its identity for comparison, never click a hidden control.
  const header = [...document.querySelectorAll('button,[role=button],a')].filter(b => b.getClientRects().length &&
    /^Google (Account|帐号|帳戶)/i.test(b.ariaLabel || ''));
  const avatar = one(header);
  const email = value => one(value?.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/g) || []);
  const identity = email(avatar?.ariaLabel);
  const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(value))), n => n.toString(16).padStart(2, '0')).join('');
  const signedIn = !!(newProject || (id && editor) || identity || panel);
  if (action === 'status') {
    if (preparing && (document.readyState !== 'complete' || !newProject)) return fail('LOADING');
    if (!signedIn) return fail(document.readyState === 'complete' && screen.trim() ? 'REACHABLE' : 'LOADING');
    if (identity && account && await digest(identity) !== account) return fail('ACCOUNT_MISMATCH');
    return { status: 'SIGNED_IN', loggedIn: true, bound: !!account, identityMatched: !!(identity && account) };
  }
  if (!account || !identity) return fail('ACCOUNT_UNCONFIRMED');
  if (await digest(identity) !== account) return fail('ACCOUNT_MISMATCH');
  if (!avatar.isConnected || identity !== email(avatar.ariaLabel)) return fail('ACCOUNT_UNCONFIRMED');
  // A bare product name anywhere in a dialog is not evidence of subscription.
  // Require one current-account section and a labelled, non-interactive field
  // in that same section. Unknown markup must fail closed.
  function entitlement(root) {
    const active = one(all('[data-current-account],flow-current-account,.current-account', root));
    if (!active || email(active.innerText) !== identity) return fail('ACCOUNT_UNCONFIRMED');
    if (shared && !/^mu\b/im.test(active.innerText.split('\n').filter(s => !s.includes('@')).join('\n'))) {
      return fail('ACCOUNT_UNCONFIRMED');
    }
    const excluded = 'button,a,[role=button],[role=link],[role=option],[data-promo],[class*="promo" i],' +
      '[class*="upgrade" i],[data-other-account],.other-account,[data-current-account="false"]';
    const field = one(all('[data-current-plan],.current-plan,flow-current-plan,dt,' +
      '[aria-label="Current plan"],[aria-label="目前方案"],[aria-label="当前订阅"]', active)
      .filter(el => el.tagName !== 'DT' || /^(?:Current plan|Subscribed plan|Current subscription|目前方案|目前訂閱|当前方案|当前订阅)$/i.test(text(el))));
    if (!field || active.closest(excluded) || field.closest(excluded) || field.querySelector?.(excluded)) return fail('ULTRA_UNCONFIRMED');
    let value = text(field);
    if (field.tagName === 'DT') {
      const dd = field.nextElementSibling;
      if (dd?.tagName !== 'DD' || !visible(dd) || dd.closest(excluded) || dd.querySelector(excluded)) return fail('ULTRA_UNCONFIRMED');
      value += ' ' + text(dd);
    } else if (field.ariaLabel && /^(?:Google AI )?Ultra$/i.test(value)) value = field.ariaLabel + ' ' + value;
    if (!/^(?:Current plan|Subscribed plan|Current subscription|目前方案|目前訂閱|当前方案|当前订阅)(?:\s*[:：]\s*|\s+)(?:Google AI )?Ultra$/i.test(value) ||
        /upgrade\s+to|升級至|升级到|(?:^|\s)(?:Pro|Plus|Free)(?:\s|$)/i.test(text(active))) return fail('ULTRA_UNCONFIRMED');
    const source = one(all('[data-flow-credit-balance],.flow-credit-balance,flow-credit-balance', active));
    const balance = source && !source.closest(excluded) && !source.querySelector?.(excluded) &&
      text(source).match(/^(\d{1,3}(?:,\d{3})+|\d+) (?:Google Flow credits?|點 Google Flow 點數)$/i);
    const planBalance = balance ? Number(balance[1].replaceAll(',', '')) : 0;
    return { status: 'OK', planBalance };
  }
  if (action === 'account') return panel ? { status: 'OK' } :
    click(one(all('flow-header-user-icon .header-user-button')) || label('帳戶詳細資料') ||
      label('Account details') || (buttons.includes(avatar) && avatar), 'ACCOUNT_UNCONFIRMED');
  if (action === 'verify') {
    if (!panel) return fail('ACCOUNT_UNCONFIRMED');
    const current = email(panel.innerText);
    if (!current) return fail('ACCOUNT_UNCONFIRMED');
    if (current !== identity) return fail('ACCOUNT_MISMATCH');
    const proof = entitlement(panel);
    if (proof.status !== 'OK') return proof;
    return { ...click(one(all('button', panel).filter(b => /^close$/i.test(text(b)))), 'MANUAL_REQUIRED'), planBalance: proof.planBalance };
  }
  if (panel) return fail('MANUAL_REQUIRED');
  if (action === 'new') {
    if (location.pathname !== '/') return fail('PROJECT_CHANGED');
    const existing = all('a[href^="/project/"]').map(a => a.pathname.split('/')[2]);
    return { ...click(newProject), existing };
  }
  if (action === 'project') {
    if (!id || !editor) return fail('LOADING');
    if (!/Start creating or drop media|開始建立或將媒體拖曳到這裡/i.test(screen) || editor.textContent.trim()) return fail('PROJECT_NOT_EMPTY');
    return { status: 'OK', project: id };
  }
  if (!project || id !== project) return fail('PROJECT_CHANGED');
  const agent = label('Flow Agent') || label('Flow 代理');
  const trigger = label('Settings trigger') || label('設定觸發條件');
  const radio = re => one(all('[role=radio]').filter(e => re.test(text(e))));
  const image = radio(/^(?:image )?(?:Image|圖片)$/i);
  const count = radio(/^x\s*1$/i);
  const resolution = radio(/^1k$/i);
  const selected = el => el?.ariaChecked === 'true';
  const ratio = one(buttons.filter(b => /^(?:Aspect ratio: |顯示比例：)/.test(b.ariaLabel)));
  const correctRatio = ratio?.ariaLabel?.replace(/^(?:Aspect ratio: |顯示比例：)/, '') === aspectRatio;
  const standard = () => trigger && (!agent || text(agent) === 'spark_off') && /\bNano Banana 3\s+crop_/i.test(text(trigger));
  const ok = { status: 'OK' };
  if (action === 'sidebar') {
    const close = buttons.find(b => ['Close', '關閉'].includes(b.ariaLabel) && text(b) === 'right_panel_close');
    return close ? click(close) : ok;
  }
  if (action === 'standard') return trigger ? ok : click(agent);
  if (action === 'settings') return click(trigger);
  if (action === 'image') return selected(image) ? ok : click(image);
  if (action === 'resolution') return !resolution || selected(resolution) ? ok : click(resolution);
  if (action === 'count') return selected(count) ? ok : click(count);
  if (action === 'ratio') return correctRatio ? ok : click(ratio);
  if (action === 'choose') return correctRatio ? ok :
    click(one(all('[role=menuitemradio]').filter(b => text(b).split(' ')[0] === aspectRatio)));
  const submit = label('Start generation') || label('開始生成');
  if (action === 'check' || action === 'submit') {
    const composer = editor?.closest('flow-prompt-box');
    const price = one(all('flow-credit-cost-label'));
    const controls = trigger?.getAttribute?.('aria-controls');
    const settings = controls && document.getElementById(controls);
    const belongs = e => e && (composer.contains(e) || (settings && visible(settings) && settings.contains(e)));
    if (!composer || !trigger || !composer.contains(trigger) || !belongs(price) ||
        ![image, count, ratio].every(belongs) || (resolution && !belongs(resolution))) return fail('SETTINGS_UNVERIFIED');
    const rect = price.getBoundingClientRect();
    if (!price.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) {
      return fail('SETTINGS_UNVERIFIED');
    }
    if (all('[role=radio]').some(el => belongs(el) && selected(el) && el !== count &&
        /^(?:x\s*\d+|(?:videocam )?(?:video|影片))$/i.test(text(el)))) return fail('SETTINGS_UNVERIFIED');
    const quote = text(price);
    const amount = quote.match(/^Generating will use (0|[1-9]\d*) (?:Google Flow )?credits?\.?$/i) ||
      quote.match(/^生成內容會使用 (0|[1-9]\d*) 點(?: Google Flow 點數)?$/);
    if (!selected(image) || !selected(count) || !correctRatio || (resolution && !selected(resolution)) ||
        !standard() || !amount) return fail('SETTINGS_UNVERIFIED');
    const credits = Number(amount[1]);
    if (!Number.isSafeInteger(credits) || credits > maxPlanCredits) return fail('CREDIT_LIMIT_EXCEEDED');
    const flowCredits = /Google Flow/i.test(quote);
    if (credits && (!flowCredits || !Number.isSafeInteger(planBalance) || planBalance < credits)) {
      return fail('PLAN_CREDITS_UNVERIFIED');
    }
    if ((cost !== undefined && cost !== credits) || (expectedQuote !== undefined && expectedQuote !== quote)) return fail('COST_CHANGED');
    // Keep the final settings open. A disappeared or obscured quote cannot
    // authorize a click. Re-read both the quote and plan before locating it.
    if (action === 'check') return { ...(prompt === undefined ? click(trigger) : ok), credits, quote };
    if (!submit || !composer.contains(submit) || cost !== credits || quote !== expectedQuote) return fail('COST_CHANGED');
    const current = entitlement(document);
    if (current.status !== 'OK') return current;
    if (credits && (!Number.isSafeInteger(current.planBalance) || current.planBalance < credits)) return fail('PLAN_CREDITS_UNVERIFIED');
  }
  const media = all('img').filter(e => e.naturalWidth >= 256 && e.naturalHeight >= 256 &&
    !e.closest('header,[role=dialog],a[aria-label^="Google Account"]'));
  if (action === 'insert' || action === 'submit') {
    const icon = aspectRatio === '1:1' ? /\bcrop_(?:square|1_1)\b/ : new RegExp('\\bcrop_' + aspectRatio.replace(':', '_') + '\\b');
    if (!editor || !standard() || !/\bx\s*1$/i.test(text(trigger)) || !icon.test(text(trigger)) ||
        media.length || all('video,[role=progressbar]').length ||
        !/Start creating or drop media|開始建立或將媒體拖曳到這裡/i.test(document.body.innerText)) return fail('SETTINGS_UNVERIFIED');
    if (action === 'insert') {
      if (editor.textContent.trim()) return fail('UNSENT_DRAFT');
      editor.focus();
      return document.activeElement === editor && document.execCommand('insertText', false, prompt)
        ? ok : fail('CONTROL_UNAVAILABLE');
    }
    if (editor.innerText.trim() !== prompt || editor.querySelector('img,video,[contenteditable=false]')) return fail('INPUT_INCOMPLETE');
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > maxPlanCredits || (cost > 0 &&
        (!Number.isSafeInteger(planBalance) || planBalance < cost))) return fail('PLAN_CREDITS_UNVERIFIED');
    return click(submit, 'SUBMIT_DISABLED', true);
  }
  if (media.length > 1 || all('video').length) return fail('AMBIGUOUS_RESULT');
  const img = one(media);
  if (!img || !img.complete) return { status: 'PENDING', draftStillVisible: editor?.innerText.trim() === prompt,
    emptyGallery: /Start creating or drop media|開始建立或將媒體拖曳到這裡/i.test(document.body.innerText) };
  const card = img.closest('[data-tile-id],[data-media-id],[data-asset-id],article,[role=listitem],flow-media-tile');
  const key = card?.dataset.tileId || card?.dataset.mediaId || card?.dataset.assetId || img.currentSrc;
  if (!card || !key || ![img.alt, img.title, card.ariaLabel, ...all('[data-prompt],p,span', card)
    .map(el => el.dataset.prompt || el.innerText)].some(s => s?.trim() === prompt)) return fail('RESULT_UNVERIFIED');
  const fingerprint = await digest(key);
  if (asset && asset !== fingerprint) return fail('RESULT_CHANGED');
  if (action === 'result') {
    const r = img.getBoundingClientRect();
    return { ...ok, asset: fingerprint, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }
  if (action === 'more') return click(one(all('button', card).filter(b =>
    /^more_vert$/.test(text(b)) || /^(?:More (?:options|actions)|更多選項|更多操作)$/i.test(b.ariaLabel))), 'DOWNLOAD_UNAVAILABLE');
  const options = all('[role=menuitem],[role=menuitemradio],[role=menu] button');
  if (action === 'download') return click(one(options.filter(b => /^(?:download )?(?:Download|下載)(?: (?:chevron_right|arrow_right))?$/i.test(text(b)))), 'DOWNLOAD_UNAVAILABLE');
  if (action === 'original') return click(one(options.filter(b =>
    /^(?:download )?(?:original(?: size| resolution| quality)?|原图|原圖|原始大小|原始解析度|原始畫質|原始檔案)(?: \(\d+K\))?$/i.test(text(b)))), 'ORIGINAL_UNAVAILABLE');
  return fail('CONTROL_UNAVAILABLE');
}
