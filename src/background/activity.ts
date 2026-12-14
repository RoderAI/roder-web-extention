const actions: Record<string, string> = {
  'tabs/list': 'Checking open tabs',
  'tab/open': 'Opening a tab',
  'tab/activate': 'Switching tabs',
  'tab/close': 'Closing a tab',
  'tabs/group': 'Organizing tabs',
  'tab/navigate': 'Navigating to a page',
  'page/snapshot': 'Inspecting the page',
  'page/getText': 'Reading page text',
  'page/screenshot': 'Capturing the visible tab',
  'page/highlight': 'Highlighting an element',
  'page/click': 'Clicking an element',
  'page/type': 'Entering text',
  'page/keypress': 'Pressing a key',
  'page/select': 'Choosing an option',
  'page/scroll': 'Scrolling the page',
  'page/eval': 'Running a script',
  'debug/attach': 'Starting diagnostics',
  'debug/detach': 'Stopping diagnostics',
  'debug/console/read': 'Reading the console',
  'debug/network/read': 'Checking network activity',
  'recording/start': 'Starting a recording',
  'recording/stop': 'Stopping the recording',
};
export function actionLabel(kind: string) {
  return Object.hasOwn(actions, kind) ? actions[kind] : undefined;
}
