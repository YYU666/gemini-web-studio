// Minimal pinned project DOM for the protocol fixtures' last read.
// Supply original expectations, so a changed button or editor cannot become the new baseline.
export function submitDom({ header, button, prompt, href, price, document }) {
  const node = (innerText, ariaLabel) => ({ innerText, ariaLabel, isConnected: true,
    getClientRects: () => [{}], checkVisibility: () => true, closest: () => null, contains: () => true });
  const trigger = node('Nano Banana 3 crop_square x 1', 'Settings trigger');
  const ratio = node('1:1', 'Aspect ratio: 1:1');
  const radio = ['Image', '1k', 'x 1'].map(name => ({ ...node(name), ariaChecked: 'true' }));
  const composer = node();
  const editor = { ...node(prompt), closest: q => q === 'flow-prompt-box' ? composer : null, querySelector: () => null };
  const overlay = { ...node(), querySelectorAll: q => q === '.settings-content' ? [node()] : [] };
  const elements = {
    'button,[role=button],a': [header, trigger, button, ratio],
    '[role=textbox][contenteditable=true]': [editor], 'flow-prompt-box': [composer],
    '.cdk-overlay-pane > flow-prompt-box-settings.settings-content-overlay': [overlay],
    '[role=radio]': radio, 'flow-credit-cost-label': price === undefined ? [] : [node('Generating will use ' + price + ' credits')],
  };
  const settings = { editor, composer, trigger, project: href.split('/').at(-1), href, overlay, checked: true, reopened: true };
  return { document: { ...document, body: node('Start creating or drop media'),
    querySelectorAll: q => elements[q] ?? document.querySelectorAll(q) },
    object: { header, href, settings, submission: { button, avatar: header, editor, composer, trigger, href } } };
}
