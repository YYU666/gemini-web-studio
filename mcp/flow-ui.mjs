// Read only the Google One home header and its explicit current-plan pair.
// The same remote object is retained for this operation only.
export async function onePlan(account, proof) {
  if (location.href === 'about:blank') return 'LOADING';
  if (!['https://one.google.com/', 'https://one.google.com/?g1_landing_page=1'].includes(location.href) ||
      proof.changed) return 'ULTRA_UNCONFIRMED';
  if (document.readyState !== 'complete') return 'LOADING';
  const visible = e => e.getClientRects().length && e.checkVisibility({ opacityProperty: true }) &&
    !e.closest('[hidden],[aria-hidden=true],[inert]');
  const headers = [...document.querySelectorAll('header a[aria-label],header button[aria-label],' +
    '[role=banner] a[aria-label],[role=banner] button[aria-label]')].filter(b =>
    visible(b) && /^Google (Account|帐号|账号|帳戶|账户)/i.test(b.ariaLabel));
  const header = headers[0];
  const label = header?.ariaLabel;
  const ids = label?.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/g);
  if (headers.length !== 1 || ids?.length !== 1) return 'ACCOUNT_UNCONFIRMED';
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(ids[0]))), n => n.toString(16).padStart(2, '0')).join('');
  if (hash !== account) return 'ACCOUNT_MISMATCH';
  if (!header.isConnected || header.ariaLabel !== label || !visible(header) ||
      (proof.header && proof.header !== header) || proof.changed) return 'ACCOUNT_UNCONFIRMED';
  const labels = [...document.querySelectorAll('main div')].filter(e => !e.childElementCount && visible(e) &&
    /^(?:Current plan|目前方案|当前方案)$/i.test(e.innerText.trim()));
  const group = labels[0]?.parentElement;
  const blocked = 'a,button,[role=button],[role=link],[role=option],[data-promo],[class*="promo" i],' +
    '[class*="upgrade" i],[data-other-account],.other-account,[data-current-account="false"]';
  if (labels.length !== 1 || !visible(group) || group.firstElementChild !== labels[0] ||
      group.childElementCount !== 2 || !visible(group.lastElementChild) ||
      group.closest(blocked) || group.querySelector(blocked) ||
      group.innerText.trim().replace(/\s+/g, ' ') !== labels[0].innerText.trim() + ' Google AI Ultra' ||
      !/^Google AI Ultra$/i.test(group.lastElementChild.innerText.trim().replace(/\s+/g, ' ')) ||
      (proof.group && group !== proof.group)) return 'PLAN_UNCONFIRMED';
  if (!proof.header) {
    Object.assign(proof, { header, group });
    proof.observer = new MutationObserver(() => { proof.changed = true; });
    proof.observer.observe(header, { attributes: true, attributeFilter: ['aria-label'] });
    proof.observer.observe(group, { characterData: true, childList: true, subtree: true });
  }
  return 'OK';
}

// Executed only on the Flow page. Return decisions, never account labels, signed
// URLs, prompts, body text or account chooser contents to MCP.
export async function flowUI(action, state = {}, operation) {
  // Page.evaluate transports a single JSON value across navigations.
  if (Array.isArray(action)) [action, state] = action;
  const { account, project, prompt, aspectRatio, asset, maxPlanCredits = 0,
    planBalance, cost, expectedQuote, shared, preparing, oneCheckedAt, ego } = state;
  const fail = status => ({ status });
  if (location.origin === 'https://accounts.google.com') {
    return fail(/challenge|verify/i.test(location.pathname) ? 'VERIFICATION_REQUIRED' : 'AUTH_REQUIRED');
  }
  const labsHome = ego && ['https://labs.google/fx/tools/flow', 'https://labs.google/fx/tools/flow/'].includes(location.href);
  if ((!labsHome && location.origin !== 'https://flow.google.com') || location.protocol !== 'https:') {
    return fail(location.href === 'about:blank' ? 'LOADING' : 'UNAVAILABLE');
  }
  if (!document.body) return fail('LOADING');
  const covered = () => ego && [...document.querySelectorAll('iframe')].some(el =>
    el.getClientRects().length && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  if (covered()) return fail('MANUAL_REQUIRED');
  const visible = el => el.getClientRects().length && !el.closest('[inert],[aria-hidden=true],[hidden]') &&
    getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).display !== 'none' &&
    getComputedStyle(el).opacity !== '0' && el.checkVisibility?.({ opacityProperty: true }) !== false;
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const one = list => list.length === 1 ? list[0] : null;
  const text = el => el?.innerText?.trim().replace(/\s+/g, ' ') || '';
  const usable = el => el && !el.disabled && el.ariaDisabled !== 'true';
  const click = (el, status = 'CONTROL_UNAVAILABLE', locateOnly = false) => {
    if (covered()) return fail('MANUAL_REQUIRED');
    if (!usable(el)) return fail(status);
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) return fail('MANUAL_REQUIRED');
    if (locateOnly) return { status: 'OK', x, y };
    el.click();
    return { status: 'OK' };
  };
  if (action === 'confirmSubmit' && ego) {
    const track = operation?.settings;
    const button = track?.target;
    if (document.visibilityState !== 'visible' || !document.hasFocus() ||
        all('[role=alert],[role=dialog],[role=alertdialog],dialog').length ||
        !button?.isConnected || !visible(button) || !usable(button) || track.href !== location.href ||
        operation.changed || !track.avatar?.isConnected || !track.editor?.isConnected || !track.price?.isConnected) {
      return fail('SUBMIT_CHANGED');
    }
    const r = button.getBoundingClientRect();
    return r.x + r.width / 2 === state.x && r.y + r.height / 2 === state.y &&
      button.contains(document.elementFromPoint(state.x, state.y)) ? { status: 'OK' } : fail('SUBMIT_CHANGED');
  }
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
  if (operation?.header && (operation.header !== avatar || operation.changed || operation.href !== location.href)) {
    return fail('ACCOUNT_UNCONFIRMED');
  }
  const excluded = 'button,a,[role=button],[role=link],[role=option],[data-promo],[class*="promo" i],' +
    '[class*="upgrade" i],[data-other-account],.other-account,[data-current-account="false"]';
  const currentSelector = '[data-current-account],flow-current-account,.current-account';
  // A bare product name anywhere in a dialog is not evidence of subscription.
  // Require one current-account section and a labelled, non-interactive field
  // in that same section. Unknown markup must fail closed.
  function entitlement(root) {
    const active = one(all(currentSelector, root));
    if (!active || email(active.innerText) !== identity) return fail('ACCOUNT_UNCONFIRMED');
    if ((shared || state.references) && !/^mu\b/im.test(active.innerText.split('\n').filter(s => !s.includes('@')).join('\n'))) {
      return fail('ACCOUNT_UNCONFIRMED');
    }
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
  if (action === 'account') {
    if (panel) return { status: 'OK' };
    const result = click(one(all('flow-header-user-icon .header-user-button')) || label('帳戶詳細資料') ||
      label('Account details') || (buttons.includes(avatar) && avatar), 'ACCOUNT_UNCONFIRMED');
    if (ego && operation && result.status === 'OK') operation.opened = { avatar, href: location.href };
    return result;
  }
  if (action === 'dismissAccount') {
    const opened = operation?.opened;
    if (!ego || !panel || opened?.panel !== panel || opened.avatar !== avatar || opened.href !== location.href ||
        email(panel.innerText) !== identity || opened.close !== one(all('button', panel).filter(b => /^close$/i.test(text(b))))) {
      return fail('MANUAL_REQUIRED');
    }
    return click(opened.close, 'MANUAL_REQUIRED');
  }
  if (action === 'verify') {
    if (!panel) return fail('ACCOUNT_UNCONFIRMED');
    const current = email(panel.innerText);
    if (!current) return fail('ACCOUNT_UNCONFIRMED');
    if (current !== identity) return fail('ACCOUNT_MISMATCH');
    const proof = entitlement(panel);
    // A badge can identify the supported Flow layout, never prove membership.
    // This route requires a second, independently authenticated Google One UI.
    if (shared && operation && proof.status === 'ACCOUNT_UNCONFIRMED' &&
        panel.closest('flow-account-panel') && !all(currentSelector, panel).length) {
      const info = one(all('.user-info-container', panel));
      if (!info || info.closest(excluded) ||
          all('.user-name,.user-email,.account-badge', info).some(e => e.closest(excluded) || e.querySelector(excluded)) ||
          email(info.innerText) !== identity || !/^mu\b/i.test(text(one(all('.user-name', info)))) ||
          text(one(all('.user-email', info))).toLowerCase() !== identity ||
          !/^Ultra$/i.test(text(one(all('.account-badge', info)))) ||
          /upgrade\s+to|升級至|升级到|\b(?:Pro|Plus|Free)\b/i.test(text(info)) ||
          all('[data-current-plan],.current-plan,flow-current-plan,dt', panel).length) return fail('ULTRA_UNCONFIRMED');
      const link = one(all('a', panel).filter(a => /^(?:Manage subscription|管理訂閱項目|管理订阅)$/i.test(text(a))));
      if (!link) return fail('ULTRA_UNCONFIRMED');
      const url = new URL(link.href);
      if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/AccountChooser' ||
          url.searchParams.getAll('Email').length !== 1 || url.searchParams.get('Email').toLowerCase() !== identity ||
          url.searchParams.getAll('continue').length !== 1 ||
          !/^https:\/\/one\.google\.com\/settings(?:\?|$)/.test(url.searchParams.get('continue'))) return fail('ULTRA_UNCONFIRMED');
      const close = one(all('button', panel).filter(b => /^close$/i.test(text(b))));
      if (!oneCheckedAt) {
        if (ego && operation.opened && close) Object.assign(operation.opened, { panel, close });
        return fail('ONE_REQUIRED');
      }
      if (!Number.isFinite(oneCheckedAt) || Date.now() < oneCheckedAt || Date.now() - oneCheckedAt > 2500) return fail('ULTRA_UNCONFIRMED');
      operation.header = avatar;
      operation.href = location.href;
      operation.observer ??= new MutationObserver(() => { operation.changed = true; });
      operation.observer.observe(avatar, { attributes: true, attributeFilter: ['aria-label'] });
      return { ...click(close, 'MANUAL_REQUIRED'),
        planBalance: 0, oneVerified: true };
    }
    if (proof.status !== 'OK') return proof;
    return { ...click(one(all('button', panel).filter(b => /^close$/i.test(text(b)))), 'MANUAL_REQUIRED'), planBalance: proof.planBalance };
  }
  if (panel) return fail('MANUAL_REQUIRED');
  if (action === 'new') {
    if (!labsHome && location.pathname !== '/') return fail('PROJECT_CHANGED');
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
  const composer = editor?.closest('flow-prompt-box');
  const overlaySelector = '.cdk-overlay-pane > flow-prompt-box-settings.settings-content-overlay';
  const overlays = () => all(overlaySelector);
  const track = operation?.settings;
  const sameSource = () => track && track.editor === editor && track.composer === composer &&
    track.trigger === trigger && track.project === id && track.href === location.href && composer.contains(trigger);
  if (state.references) {
    const refs = state.references;
    const bad = () => fail('REFERENCE_UNVERIFIED');
    const pending = () => fail('REFERENCE_PENDING');
    const rootSelector = 'flow-reference-images,[data-reference-images],[aria-label="Reference images"],[aria-label="參考圖片"]';
    const chipSelector = 'flow-reference-image,[data-reference-image]';
    const root = one([...document.querySelectorAll(rootSelector)]);
    const input = one([...document.querySelectorAll('input[type=file]')]);
    const chips = () => [...document.querySelectorAll(chipSelector)];
    const images = () => [...composer.querySelectorAll('img')];
    const failed = () => document.querySelector('[data-upload-state="failed"],[data-upload-state="error"],[aria-invalid=true]') ||
      /(?:failed|error|couldn.t|失敗|失败)/i.test(alerts + ' ' + text(root));
    const busy = () => document.querySelector('progress,[role=progressbar],[aria-busy=true],[data-upload-state="uploading"]');
    const ref = operation?.reference;
    const source = () => sameSource() && editor.isConnected && composer.isConnected && avatar.isConnected &&
      identity === email(avatar.ariaLabel) && !operation.changed && !operation.reference?.changed &&
      track.href === location.href && trigger.isConnected && !editor.contains(input) &&
      one([...document.querySelectorAll('flow-prompt-box')]) === composer &&
      one(all('[role=textbox][contenteditable=true]')) === editor &&
      root && root.isConnected && visible(root) && root.closest('flow-prompt-box') === composer &&
      !editor.contains(root) && !root.closest('form,header,aside,[role=dialog],flow-grid-tile-container') &&
      one([...document.querySelectorAll(rootSelector)]) === root &&
      input && input.isConnected && input.closest(rootSelector) === root &&
      one([...document.querySelectorAll('input[type=file]')]) === input &&
      !input.form && !input.hasAttribute('form') && !input.hasAttribute('formaction') && !input.hasAttribute('capture') &&
      !input.closest('button,a,[role=button],[role=dialog],header,aside,[inert],[aria-disabled=true]') &&
      !input.webkitdirectory && !input.matches(':disabled') && usable(input) &&
      (refs.length === 1 || input.multiple) && input.type === 'file' &&
      input.accept.split(',').every(t => /^(?:image\/(?:\*|png|jpeg|webp)|\.(?:png|jpe?g|webp))$/i.test(t.trim())) &&
      input.accept.split(',').some(t => /^(?:image\/(?:\*|png)|\.png)$/i.test(t.trim())) &&
      !failed();
    if (!operation || !track || !sameSource() || cost !== 0 || maxPlanCredits !== 0 || !expectedQuote ||
        !['https://flow.google.com/project/' + id, 'https://flow.google.com/project/' + id + '/'].includes(location.href) ||
        !source()) return bad();
    if (action === 'referenceInput') {
      const ready = () => source() && !busy() && !chips().length && !images().length && !input.files.length &&
        !editor.textContent.trim() && track.closed && !track.overlay.isConnected && !overlays().length &&
        !all('flow-credit-cost-label').length && !all('video,flow-grid-tile-container').length &&
        !all('img').some(img => img.naturalWidth >= 256 && !img.closest('header')) &&
        /Start creating or drop media|開始建立或將媒體拖曳到這裡/i.test(document.body.innerText) &&
        standard() && (!operation.header || (operation.header === avatar && Date.now() >= oneCheckedAt &&
          Date.now() - oneCheckedAt <= 2500));
      if (ref || !ready()) return bad();
      const capture = event => {
        if (!event.isTrusted || r.files || chips().length || images().length) r.changed = true;
        r.files = Array.from(input.files);
      };
      const observer = new MutationObserver(() => { r.changed = true; });
      const r = operation.reference = { root, input, avatar, ready,
        dispose() { input.removeEventListener('input', capture, true); observer.disconnect(); }, observer };
      input.addEventListener('input', capture, true);
      observer.observe(avatar, { attributes: true, attributeFilter: ['aria-label'] });
      observer.observe(input, { attributes: true, attributeFilter: ['type','accept','multiple','form','webkitdirectory','capture'] });
      return ok;
    }
    if (!ref || ref.changed || ref.avatar !== avatar || ref.root !== root || ref.input !== input) return bad();
    const files = ref.files;
    if (!files || files.length !== refs.length || files.some((file, i) =>
      file.name !== refs[i].name || file.size !== refs[i].bytes || file.type !== 'image/png') ||
      (input.files.length && (input.files.length !== files.length || files.some((f,i) => input.files[i] !== f)))) return bad();
    const items = chips();
    const thumbs = images();
    if (items.length > refs.length || thumbs.length > refs.length || items.some(el => !root.contains(el)) ||
        thumbs.some(el => !root.contains(el))) return bad();
    if (ref.items?.some((item, i) => item !== items[i]) || ref.thumbs?.some((img, i) => img !== thumbs[i])) return bad();
    ref.items = items;
    ref.thumbs = thumbs;
    if (busy() || items.length < refs.length || thumbs.length < refs.length) {
      return action === 'references' && !ref.mounted ? pending() : bad();
    }
    for (let i = 0; i < refs.length; i++) {
      const item = items[i], thumb = thumbs[i];
      const status = item.dataset.uploadState;
      if (thumb.closest(chipSelector) !== item || !visible(item) || !visible(thumb) ||
          !thumb.isConnected || !item.isConnected || item.dataset.fileName !== refs[i].name ||
          (thumb.dataset.fileName && thumb.dataset.fileName !== refs[i].name)) return bad();
      if (status === 'pending' || !thumb.complete) return action === 'references' && !ref.mounted ? pending() : bad();
      if (!['ready','complete','uploaded'].includes(status) || !thumb.naturalWidth || !thumb.naturalHeight || !thumb.currentSrc) return bad();
      const previous = ref.mounted?.[i];
      if (previous && (previous.item !== item || previous.thumb !== thumb || previous.src !== thumb.currentSrc)) return bad();
    }
    if (!ref.mounted) {
      if (action !== 'references') return bad();
      ref.mounted = thumbs.map((thumb,i) => ({ item: items[i], thumb, src: thumb.currentSrc }));
      ref.observer.observe(root, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['data-upload-state','data-file-name','src','srcset','aria-invalid','aria-busy'] });
      for (const [i,file] of files.entries()) {
        const bytes = await file.arrayBuffer();
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
          n => n.toString(16).padStart(2, '0')).join('');
        if (hash !== refs[i].hash) return bad();
        // Verify actual image pixels as well as the one-use upload name.
        // A tainted canvas or an unverifiable transformed preview fails closed.
        const bitmap = await createImageBitmap(file);
        try {
          const thumb = thumbs[i];
          if (bitmap.width !== thumb.naturalWidth || bitmap.height !== thumb.naturalHeight) return bad();
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          const pixels = picture => {
            ctx.clearRect(0, 0, bitmap.width, bitmap.height);
            ctx.drawImage(picture, 0, 0);
            return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
          };
          const a = pixels(bitmap), b = pixels(thumb);
          for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) return bad();
        } finally { bitmap.close(); }
      }
      if (ref.changed || !source() || busy()) return bad();
    }
    if (action === 'references') return ok;
  }
  if (action === 'settings') {
    if (!operation) return click(trigger);
    if (!trigger?.matches('button.settings-trigger-button[cdkoverlayorigin]')) {
      return ego || track || operation.header ? fail('SETTINGS_UNVERIFIED') : click(trigger);
    }
    if (!editor || !composer?.contains(trigger) || all('flow-prompt-box').length !== 1 ||
        document.querySelectorAll(overlaySelector).length || all('flow-credit-cost-label').length ||
        (track && (!sameSource() || !track.closed || track.overlay.isConnected)) ||
        (!!track !== (prompt !== undefined))) return fail('SETTINGS_UNVERIFIED');
    const result = click(trigger);
    if (result.status !== 'OK') return result;
    const until = Date.now() + 2200;
    while (!overlays().length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
    const overlay = one(overlays());
    if (!overlay || overlay === track?.overlay || !editor.isConnected || !trigger.isConnected ||
        !avatar.isConnected || identity !== email(avatar.ariaLabel) || operation.changed ||
        location.pathname.split('/')[2] !== project) return fail('SETTINGS_UNVERIFIED');
    operation.settings = { editor, composer, trigger, project: id, href: location.href, overlay, reopened: !!track };
    return ok;
  }
  if (track && ['image', 'resolution', 'count', 'ratio', 'choose', 'check', 'submit'].includes(action)) {
    if (!sameSource() || track.closed || one(overlays()) !== track.overlay ||
        all('flow-prompt-box').length !== 1) return fail('SETTINGS_UNVERIFIED');
    if (['image', 'resolution', 'count', 'ratio'].includes(action) &&
        !track.overlay.contains({ image, resolution, count, ratio }[action])) return fail('SETTINGS_UNVERIFIED');
  }
  if (action === 'image') return selected(image) ? ok : click(image);
  if (action === 'resolution') return !resolution || selected(resolution) ? ok : click(resolution);
  if (action === 'count') return selected(count) ? ok : click(count);
  if (action === 'ratio') return correctRatio ? ok : click(ratio);
  if (action === 'choose') return correctRatio ? ok :
    click(one(all('[role=menuitemradio]').filter(b => text(b).split(' ')[0] === aspectRatio)));
  const submit = label('Start generation') || label('開始生成');
  if (action === 'check' || action === 'submit') {
    const price = one(all('flow-credit-cost-label'));
    const controls = trigger?.getAttribute?.('aria-controls');
    const settings = controls && document.getElementById(controls);
    const content = track && one(all('.settings-content', track.overlay));
    if (track && (!content || !resolution || (controls && !settings?.contains(track.overlay)) ||
        (track.reopened && (cost === undefined || expectedQuote === undefined)) ||
        (action === 'submit' && (!track.reopened || track.price !== price)))) return fail('SETTINGS_UNVERIFIED');
    const belongs = e => e && (track ? content.contains(e) :
      composer.contains(e) || (settings && visible(settings) && settings.contains(e)));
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
    if (action === 'check') {
      if (track) {
        if (track.reopened !== (prompt !== undefined)) return fail('SETTINGS_UNVERIFIED');
        track.price = price;
        track.closed = !track.reopened;
      }
      return { ...(prompt === undefined ? click(trigger) : ok), credits, quote };
    }
    if (!submit || !composer.contains(submit) || cost !== credits || quote !== expectedQuote) return fail('COST_CHANGED');
    const current = entitlement(document);
    if (operation?.header) {
      if (!shared || !Number.isFinite(oneCheckedAt) || Date.now() < oneCheckedAt || Date.now() - oneCheckedAt > 2500 ||
          credits !== 0 || all(currentSelector).length || !track?.reopened) return fail('ULTRA_UNCONFIRMED');
    } else if (current.status !== 'OK') return current;
    if (credits && (!Number.isSafeInteger(current.planBalance) || current.planBalance < credits)) return fail('PLAN_CREDITS_UNVERIFIED');
  }
  const media = all('img').filter(e => e.naturalWidth >= 256 && e.naturalHeight >= 256 &&
    !operation?.reference?.mounted?.some(m => m.thumb === e && m.src === e.currentSrc &&
      operation.reference.root.contains(e) && m.item === e.closest('flow-reference-image,[data-reference-image]')) &&
    !e.closest('header,[role=dialog],a[aria-label^="Google Account"]'));
  if (action === 'insert' || action === 'submit') {
    const icon = aspectRatio === '1:1' ? /\bcrop_(?:square|1_1)\b/ : new RegExp('\\bcrop_' + aspectRatio.replace(':', '_') + '\\b');
    if (!editor || !standard() || !/\bx\s*1$/i.test(text(trigger)) || !icon.test(text(trigger)) ||
        media.length || all('video,[role=progressbar]').length ||
        !/Start creating or drop media|開始建立或將媒體拖曳到這裡/i.test(document.body.innerText)) return fail('SETTINGS_UNVERIFIED');
    if (action === 'insert') {
      if (track && (!sameSource() || !track.closed || track.overlay.isConnected ||
          overlays().length || all('flow-credit-cost-label').length)) return fail('SETTINGS_UNVERIFIED');
      if (editor.textContent.trim()) return fail('UNSENT_DRAFT');
      editor.focus();
      return document.activeElement === editor && document.execCommand('insertText', false, prompt)
        ? ok : fail('CONTROL_UNAVAILABLE');
    }
    if (editor.innerText.trim() !== prompt || editor.querySelector('img,video,[contenteditable=false]')) return fail('INPUT_INCOMPLETE');
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > maxPlanCredits || (cost > 0 &&
        (!Number.isSafeInteger(planBalance) || planBalance < cost))) return fail('PLAN_CREDITS_UNVERIFIED');
    if (ego || state.references) {
      if (!track?.reopened || !track.price || maxPlanCredits !== 0 || cost !== 0 ||
          !submit.isConnected || !editor.isConnected || !track.price.isConnected ||
          (track.target && (track.target !== submit || track.avatar !== avatar))) return fail('SUBMIT_CHANGED');
      track.target = submit;
      track.avatar = avatar;
    }
    return click(submit, 'SUBMIT_DISABLED', true);
  }
  if (media.length > 1 || all('video').length) return fail('AMBIGUOUS_RESULT');
  const img = one(media);
  if (!img || !img.complete) return { status: 'PENDING', draftStillVisible: editor?.innerText.trim() === prompt,
    emptyGallery: /Start creating or drop media|開始建立或將媒體拖曳到這裡/i.test(document.body.innerText) };
  const tile = img.closest('flow-grid-tile-container');
  const card = tile || img.closest('[data-tile-id],[data-media-id],[data-asset-id],article,[role=listitem],flow-media-tile');
  const key = tile ? img.dataset.mediaId : card?.dataset.tileId || card?.dataset.mediaId || card?.dataset.assetId || img.currentSrc;
  if (!card || !key || (tile && (!operation || one(all('flow-grid-tile-container')) !== tile))) return fail('RESULT_UNVERIFIED');
  const fingerprint = await digest(key);
  if (!img.isConnected || (asset && asset !== fingerprint)) return fail('RESULT_CHANGED');
  if (tile) {
    // Flow shows a generated title, not the prompt, on the grid. Require a
    // fresh info panel opened by this exact tile and match its full prompt.
    const panels = all('flow-info-panel');
    if (action === 'result') {
      if (panels.length || !prompt) return fail('RESULT_UNVERIFIED');
      operation.tile = tile;
    } else {
      if (operation.tile !== tile || asset !== fingerprint) return fail('RESULT_CHANGED');
      if (action === 'info') {
        const button = one(all('button.footer-left[aria-haspopup]', tile));
        if (panels.length || button?.ariaExpanded !== 'false') return fail('RESULT_UNVERIFIED');
        operation.info = button;
        return click(button, 'RESULT_UNVERIFIED');
      }
      if (action === 'details') {
        const panel = one(panels);
        const field = panel && one(all('flow-expandable-prompt .prompt-text', panel));
        if (operation.info?.ariaExpanded !== 'true' || !tile.contains(operation.info) ||
            !field || field.innerText.trim() !== prompt) return fail('RESULT_UNVERIFIED');
        operation.confirmed = fingerprint;
        return ok;
      }
      if (operation.confirmed !== fingerprint || panels.length) return fail('RESULT_UNVERIFIED');
    }
  } else if (operation?.tile || ![img.alt, img.title, card.ariaLabel, ...all('[data-prompt],p,span', card)
    .map(el => el.dataset.prompt || el.innerText)].some(s => s?.trim() === prompt)) return fail('RESULT_UNVERIFIED');
  if (action === 'result') {
    const r = img.getBoundingClientRect();
    return { ...ok, asset: fingerprint, needsDetails: !!tile, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }
  if (action === 'more') return click(one(all('button', card).filter(b =>
    /^more_vert$/.test(text(b)) || /^(?:More (?:options|actions)|更多選項|更多操作)$/i.test(b.ariaLabel))), 'DOWNLOAD_UNAVAILABLE');
  const options = all('[role=menuitem],[role=menuitemradio],[role=menu] button');
  if (tile && !options.length) return fail('MENU_LOADING');
  if (action === 'download') return click(one(options.filter(b => /^(?:download )?(?:Download|下載)(?: (?:chevron_right|arrow_right))?$/i.test(text(b)))), 'DOWNLOAD_UNAVAILABLE');
  if (action === 'original') {
    const originals = options.filter(b =>
      /^(?:download |1K )?(?:original(?: size| resolution| quality)?|原图|原圖|原始大小|原始解析度|原始畫質|原始檔案)(?: \(1K\))?$/i.test(text(b)));
    if (tile && !originals.length && all('[role=menu]').length === 1) return fail('MENU_LOADING');
    return click(one(originals), 'ORIGINAL_UNAVAILABLE');
  }
  return fail('CONTROL_UNAVAILABLE');
}
