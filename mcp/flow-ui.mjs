// Executed only on the Flow page. Return decisions, never account labels, signed
// URLs, prompts, body text or account chooser contents to MCP.
export async function flowUI(action, { account, project, prompt, aspectRatio, asset } = {}) {
  const fail = status => ({ status });
  if (location.origin === 'https://accounts.google.com') {
    return fail(/challenge|verify/i.test(location.pathname) ? 'VERIFICATION_REQUIRED' : 'AUTH_REQUIRED');
  }
  if (location.origin !== 'https://flow.google.com' || location.protocol !== 'https:') {
    return fail(location.href === 'about:blank' ? 'LOADING' : 'UNAVAILABLE');
  }
  if (!document.body) return fail('LOADING');
  const visible = el => el.getClientRects().length && !el.closest('[inert],[aria-hidden=true]') &&
    getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).display !== 'none';
  const all = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const one = list => list.length === 1 ? list[0] : null;
  const text = el => el?.innerText?.trim().replace(/\s+/g, ' ') || '';
  const usable = el => el && !el.disabled && el.ariaDisabled !== 'true';
  const click = (el, status = 'CONTROL_UNAVAILABLE') => {
    if (!usable(el)) return fail(status);
    const r = el.getBoundingClientRect();
    if (!el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return fail('MANUAL_REQUIRED');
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
  if (dialogs.some(d => d !== panel)) return fail('MANUAL_REQUIRED');
  if (/generation failed|failed to generate|couldn.t generate|blocked by|生成失败/i.test(alerts)) return fail('GENERATION_FAILED');

  const newProject = one(buttons.filter(b => /^(add )?(New project|新建项目|新增專案)$/i.test(text(b))));
  const id = location.pathname.match(/^\/project\/([\w-]+)\/?$/)?.[1];
  if (project && id !== project) return fail('PROJECT_CHANGED');
  const editor = one(all('[role=textbox][contenteditable=true]'));
  const avatar = one(buttons.filter(b => /^Google (Account|帐号|帳戶)/i.test(b.ariaLabel || '')));
  const email = value => one(value?.toLowerCase().match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/g) || []);
  const identity = email(avatar?.ariaLabel);
  const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(value))), n => n.toString(16).padStart(2, '0')).join('');
  const signedIn = !!(newProject || (id && editor) || identity || panel);
  if (action === 'status') {
    if (!signedIn) return fail(document.readyState === 'complete' && screen.trim() ? 'REACHABLE' : 'LOADING');
    if (identity && account && await digest(identity) !== account) return fail('ACCOUNT_MISMATCH');
    return { status: 'SIGNED_IN', loggedIn: true, bound: !!account, identityMatched: !!(identity && account) };
  }
  if (!account || !identity) return fail('ACCOUNT_UNCONFIRMED');
  if (await digest(identity) !== account) return fail('ACCOUNT_MISMATCH');
  if (!avatar.isConnected || identity !== email(avatar.ariaLabel)) return fail('ACCOUNT_UNCONFIRMED');
  if (action === 'account') return panel ? { status: 'OK' } : click(avatar, 'ACCOUNT_UNCONFIRMED');
  if (action === 'verify') {
    if (!panel) return fail('ACCOUNT_UNCONFIRMED');
    const current = email(panel.innerText);
    if (!current) return fail('ACCOUNT_UNCONFIRMED');
    if (current !== identity) return fail('ACCOUNT_MISMATCH');
    if (!/^\s*(?:Google AI )?ULTRA\s*$/im.test(panel.innerText) ||
        /^\s*(?:Google AI )?(?:PRO|PLUS|FREE)\s*$/im.test(panel.innerText)) return fail('ULTRA_UNCONFIRMED');
    return click(one(all('button', panel).filter(b => /^close$/i.test(text(b)))), 'MANUAL_REQUIRED');
  }
  if (panel) return fail('MANUAL_REQUIRED');
  if (action === 'new') {
    if (location.pathname !== '/') return fail('PROJECT_CHANGED');
    const existing = all('a[href^="/project/"]').map(a => a.pathname.split('/')[2]);
    return { ...click(newProject), existing };
  }
  if (action === 'project') {
    if (!id || !editor) return fail('LOADING');
    if (!/Start creating or drop media/i.test(screen) || editor.textContent.trim()) return fail('PROJECT_NOT_EMPTY');
    return { status: 'OK', project: id };
  }
  if (!project || id !== project) return fail('PROJECT_CHANGED');
  const agent = label('Flow Agent');
  const trigger = label('Settings trigger');
  const radio = re => one(all('[role=radio]').filter(e => re.test(text(e))));
  const image = radio(/^(?:image )?Image$/i);
  const count = radio(/^x1$/i);
  const resolution = radio(/^1k$/i);
  const selected = el => el?.ariaChecked === 'true';
  const ratio = one(buttons.filter(b => b.ariaLabel?.startsWith('Aspect ratio: ')));
  const correctRatio = ratio?.ariaLabel === 'Aspect ratio: ' + aspectRatio;
  const standard = () => trigger && (!agent || text(agent) === 'spark_off') && /Nano Banana/i.test(text(trigger));
  const ok = { status: 'OK' };
  if (action === 'sidebar') {
    const close = buttons.find(b => b.ariaLabel === 'Close' && text(b) === 'right_panel_close');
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
  if (action === 'check') {
    const cost = all('span,p,div').filter(el => !el.children.length && !el.closest('[contenteditable]') &&
      /^Generating will use /i.test(text(el)));
    if (!selected(image) || !selected(count) || !correctRatio || (resolution && !selected(resolution)) ||
        !standard() || !/^Generating will use 0 credits\.?$/i.test(text(one(cost)))) return fail('SETTINGS_UNVERIFIED');
    return click(trigger);
  }
  const media = all('img').filter(e => e.naturalWidth >= 256 && e.naturalHeight >= 256 &&
    !e.closest('header,[role=dialog],a[aria-label^="Google Account"]'));
  if (action === 'insert' || action === 'submit') {
    const icon = aspectRatio === '1:1' ? /\bcrop_(?:square|1_1)\b/ : new RegExp('\\bcrop_' + aspectRatio.replace(':', '_') + '\\b');
    if (!editor || !standard() || !/\bx1$/i.test(text(trigger)) || !icon.test(text(trigger)) ||
        media.length || all('video,[role=progressbar]').length ||
        !/Start creating or drop media/i.test(document.body.innerText)) return fail('SETTINGS_UNVERIFIED');
    if (action === 'insert') {
      if (editor.textContent.trim()) return fail('UNSENT_DRAFT');
      editor.focus();
      return document.activeElement === editor && document.execCommand('insertText', false, prompt)
        ? ok : fail('CONTROL_UNAVAILABLE');
    }
    if (editor.innerText.trim() !== prompt || editor.querySelector('img,video,[contenteditable=false]')) return fail('INPUT_INCOMPLETE');
    return click(label('Start generation'), 'SUBMIT_DISABLED');
  }
  if (media.length > 1 || all('video').length) return fail('AMBIGUOUS_RESULT');
  const img = one(media);
  if (!img || !img.complete) return fail('PENDING');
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
    /^more_vert$/.test(text(b)) || /^More (?:options|actions)$/i.test(b.ariaLabel))), 'DOWNLOAD_UNAVAILABLE');
  const options = all('[role=menuitem],[role=menuitemradio],[role=menu] button');
  if (action === 'download') return click(one(options.filter(b => /^(?:download )?Download(?: (?:chevron_right|arrow_right))?$/i.test(text(b)))), 'DOWNLOAD_UNAVAILABLE');
  if (action === 'original') return click(one(options.filter(b =>
    /^(?:download )?(?:original(?: size| resolution| quality)?|原图|原始大小)(?: \(\d+K\))?$/i.test(text(b)))), 'ORIGINAL_UNAVAILABLE');
  return fail('CONTROL_UNAVAILABLE');
}
