/// <reference types="chrome" />

// =============================================================================
// Roder Chrome bridge service worker — the central dispatcher.
//
// Responsibilities:
//  - Own the WebSocket connection to the Roder app-server.
//  - Parse inbound Roder->ext commands and route them to handlers.
//  - Gate every privileged command on (control mode AND per-origin permission).
//  - Maintain bridge state, chat, outputs, debugger buffers, recordings.
//  - Respond to React UI messages.
//
// Heavy logic is split into ./permissions, ./debugger, ./recording, and the
// content-script modules. This file stays the orchestration layer.
// =============================================================================

import type {
  AgentActivity,
  AgentCommand,
  BridgeEvent,
  BridgeSettings,
  BridgeState,
  BrowserTabSummary,
  ChatMessage,
  OutputEvent,
  SitePermission,
  TroubleshootingKind,
  UiCommand,
  UiResponse,
} from '../shared/protocol';
import { CAPABILITIES, makeHello, parseAgentCommand } from '../shared/protocol';
import { loadChat, loadOutputs, loadSettings, saveChat, saveOutputs, saveSettings } from '../shared/storage';
import { createId, isExtensionPage, now, safeUrl, tokenPreview } from '../shared/utils';
import * as perms from './permissions';
import * as dbg from './debugger';
import { Threads } from './threads';
import { stripUrl } from '../shared/redaction';
import {actionLabel} from './activity';
import { bindCommand, executeBound } from './execution';
import { content as sendContentMessage } from './page';
import { screenshot } from './input';

import * as browserContext from './browser-context';
import * as rec from './recording';
import {summarizeTab, listTabs, addTabToRoderGroup} from './tabs';

const running = new Map<string,AbortController>();
function cancelCommands() {
  for (const controller of running.values()) controller.abort();
  running.clear();
  browserContext.clearFile();
  for (const tabId of dbg.attachedTabs()) void dbg.detach(tabId).catch(()=>undefined);
  for (const recording of rec.listRecordings()) if (!recording.stoppedAt) rec.stopRecording(recording.id);
  state = {...state,preview:undefined,lastAgentActivity:undefined,debuggerTabs:[]};
}


let settings: BridgeSettings;
let state: BridgeState;
let chat: ChatMessage[] = [];
let outputs: OutputEvent[] = [];
let socket: WebSocket | null = null;
let threads: Threads | undefined;
let reconnectTimer: number | undefined;

const troubleshooting = new Map<TroubleshootingKind, { message: string; at: number }>();

// Init
// -----------------------------------------------------------------------------

async function init(): Promise<void> {
  settings = await loadSettings();
  chat = await loadChat();
  outputs = await loadOutputs();
  state = {
    status: 'disconnected',
    endpoint: settings.endpoint,
    tokenPreview: tokenPreview(settings.token),
    controlMode: settings.controlMode,
    activeTab: await getActiveTab(),
    debuggerTabs: [],
  };

  dbg.onDebugStream((event) => {
    sendToAgent(event);
    const detail =
      event.type === 'debug/console'
        ? `[${event.entry.level}] ${event.entry.text.slice(0, 200)}`
        : `${event.entry.method ?? ''} ${event.entry.status ?? ''} ${event.entry.url}`.trim().slice(0, 200);
    addOutput('debug', `${event.type === 'debug/console' ? 'console' : 'network'} · tab ${event.tabId}`, detail);
  });

  chrome.tabs.onActivated.addListener(() => void publishActiveTab());
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) void publishActiveTab();
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    void dbg.detach(tabId).catch(() => undefined);
    syncDebuggerTabs();
  });

  if (settings.autoConnect && settings.endpoint && settings.token) connect();
}

// -----------------------------------------------------------------------------
// Outputs / state / troubleshooting
// -----------------------------------------------------------------------------

function addOutput(kind: OutputEvent['kind'], title: string, detail?: string, status?: OutputEvent['status'], activityId?: string): void {
  const output: OutputEvent = { id: createId('output'), kind, title, detail, createdAt: now(), status, activityId };
  outputs = [...outputs, output].slice(-300);
  void saveOutputs(outputs);
  void chrome.runtime.sendMessage({ type: 'output', output }).catch(() => undefined);
  sendToAgent({ type: 'output', output });
}

function setTroubleshooting(kind: TroubleshootingKind, message: string | null): void {
  if (message === null) troubleshooting.delete(kind);
  else troubleshooting.set(kind, { message, at: now() });
  state = { ...state, troubleshooting: Array.from(troubleshooting.entries()).map(([k, v]) => ({ kind: k, message: v.message, at: v.at })) };
}

function syncDebuggerTabs(): void {
  state = { ...state, debuggerTabs: dbg.attachedTabs() };
  publishState();
}

function publishState(): void {
  const event: BridgeEvent = { type: 'state', state };
  void chrome.runtime.sendMessage(event).catch(() => undefined);
  const {preview: _, ...publicState} = state;
  sendToAgent({type:'state',state:publicState});
}

function setStatus(status: BridgeState['status'], lastError?: string): void {
  state = {
    ...state,
    status,
    lastError,
    endpoint: settings.endpoint,
    tokenPreview: tokenPreview(settings.token),
    controlMode: settings.controlMode,
  };
  if (status === 'connected') setTroubleshooting('extension-not-connected', null);
  else if (status === 'disconnected') setTroubleshooting('extension-not-connected', 'Extension is not connected to Roder.');
  publishState();
  if (lastError) addOutput('error', 'Bridge error', lastError);
}

// -----------------------------------------------------------------------------
// Tabs
// -----------------------------------------------------------------------------

async function getActiveTab(): Promise<BrowserTabSummary | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return summarizeTab(tab);
}

async function publishActiveTab(): Promise<void> {
  const tab = await getActiveTab();
  state = { ...state, activeTab: tab };
  if (tab) {
    setTroubleshooting('no-active-tab', null);
    sendToAgent({ type: 'tab/updated', tab });
    addOutput('tab', tab.title ?? 'Active tab changed', tab.url);
  } else {
    setTroubleshooting('no-active-tab', 'No active tab is available.');
  }
  publishState();
}

async function resolveTab(tabId?: number): Promise<BrowserTabSummary> {
  const tab = tabId ? summarizeTab(await chrome.tabs.get(tabId)) : await getActiveTab();
  if (!tab?.id) {
    setTroubleshooting('no-active-tab', 'No active tab is available.');
    throw new Error('No active tab is available.');
  }
  if (!tab.url || !safeUrl(tab.url) || isExtensionPage(tab.url)) throw new Error('Chrome internal and extension pages cannot be controlled.');
  return tab;
}

// -----------------------------------------------------------------------------
// WebSocket connection
// -----------------------------------------------------------------------------

function connect(): void {
  clearReconnect();
  if (!settings.endpoint || !settings.token) {
    setStatus('error', 'Endpoint and token are required.');
    return;
  }

  try {
    setStatus('connecting');
    cancelCommands();
    socket?.close();
    const current = socket = new WebSocket(settings.endpoint, ['roder.remote.v1', `bearer.${settings.token}`]);

    const rpc = threads = new Threads(current,(id,text)=>void addChat('agent',text,id));
    current.addEventListener('close',()=>{rpc.close(); if(threads===rpc) threads=undefined;});
    current.addEventListener('open', () => {
      if (current !== socket) return;
      const heartbeat = setInterval(() => {
        if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({type:'ping'}));
      },20000);
      current.addEventListener('close',() => clearInterval(heartbeat),{once:true});
      state = { ...state, status: 'connected', connectedAt: now(), lastError: undefined };
      setTroubleshooting('extension-not-connected', null);
      sendToAgent(makeHello(chrome.runtime.getManifest().version, capabilities()));
      publishState();
      addOutput('connection', 'Connected to Roder', settings.endpoint);
      void listTabs().then((tabs) => sendToAgent({ type: 'tabs/list', tabs }));
    });

    socket.addEventListener('message', (event) => { if (current === socket && !rpc.handle(event.data)) handleAgentMessage(event.data); });
    socket.addEventListener('close', () => {
      if (current !== socket) return;
      cancelCommands();
      socket = null;
      setStatus('disconnected');
      addOutput('connection', 'Disconnected from Roder', settings.endpoint);
      if (settings.autoConnect) scheduleReconnect();
    });
    current.addEventListener('error', () => {
      if (current === socket) setStatus('error', 'WebSocket connection failed. Check the pairing URL and token.');
    });
  } catch (error) {
    setStatus('error', error instanceof Error ? error.message : String(error));
  }
}

function disconnect(): void {
  cancelCommands();
  clearReconnect();
  settings = { ...settings, autoConnect: false };
  void saveSettings(settings);
  socket?.close();
  socket = null;
  state = {...state,preview:undefined,lastAgentActivity:undefined};
  setStatus('disconnected');
  addOutput('connection', 'Disconnected by user', settings.endpoint);
}

function clearReconnect(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function scheduleReconnect(): void {
  clearReconnect();
  reconnectTimer = setTimeout(connect, 3000) as unknown as number;
}

function capabilities(): string[] {
  const caps: string[] = [CAPABILITIES.chat, CAPABILITIES.tabsList,CAPABILITIES.permissions];
  if(settings.controlMode !== 'observe') {
    caps.push(CAPABILITIES.tabActivate,CAPABILITIES.tabClose,CAPABILITIES.tabsGroup);
    if(settings.allowNavigation) caps.push(CAPABILITIES.tabOpen);
  }
  if (settings.allowPageInspection) {
    caps.push(CAPABILITIES.pageSnapshot, CAPABILITIES.pageScreenshot, CAPABILITIES.pageGetText, CAPABILITIES.pageHighlight);
  }
  if (settings.allowNavigation && settings.controlMode === 'control') caps.push(CAPABILITIES.tabNavigate);
  if (settings.allowInput && settings.controlMode !== 'observe') {
    caps.push(CAPABILITIES.pageClick, CAPABILITIES.pageType, CAPABILITIES.pageKeypress, CAPABILITIES.pageScroll, CAPABILITIES.pageSelect);
  }
  if (settings.allowEval && settings.controlMode === 'control') caps.push(CAPABILITIES.pageEval);
  if (settings.allowDebugger) caps.push(CAPABILITIES.debug);
  if (settings.allowRecording) caps.push(CAPABILITIES.recording);

  return caps;
}

function sendToAgent(event: BridgeEvent | Record<string, unknown>): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
}

function sendAgentResult(id: string | undefined, result: unknown, error?: string): void {
  if (!id || !running.has(id)) return;
  updateActivity(id,error ? 'failed' : 'completed');
  sendToAgent({ type: 'command/result', id, ok: !error, result, error });
  addOutput(
    error ? 'error' : 'command',
    error ? `Command failed: ${id}` : `Command result: ${id}`,
    error,
  );
}

// -----------------------------------------------------------------------------
// Inbound command handling
// -----------------------------------------------------------------------------

function handleAgentMessage(raw: unknown): void {
  const command = parseAgentCommand(raw);
  if (!command) {
    addOutput('error', 'Could not parse agent command', typeof raw === 'string' ? raw.slice(0, 200) : 'non-string payload');
    return;
  }
  addOutput('command', `Agent command: ${command.type}`, undefined);
  const label = actionLabel(command.type);
  if (label) {
    const activity: AgentActivity = { id:command.id ?? createId('activity'), label, kind:command.type,
      createdAt:now(), status:'running', tabId:'tabId' in command ? command.tabId : undefined };
    state = {...state,lastAgentActivity:activity,preview:undefined};
    publishState();
    addOutput('activity',label,undefined,'running',activity.id);
  }
  if (command.type === 'command/cancel') {
    running.get(command.targetId)?.abort();
    return;
  }
  const controller = new AbortController();
  if (command.id) running.set(command.id,controller);
  void runAgentCommand(command).finally(() => {
    if (command.id && running.get(command.id) === controller) running.delete(command.id);
  });
}

async function gate(
  command: AgentCommand,
  label: string,
  opts: { modeAllowed: boolean; sitePerm: SitePermission; tab: BrowserTabSummary },
): Promise<void> {
  if (!opts.modeAllowed) {
    setTroubleshooting('permission-denied', `${label} is disabled by current settings/mode.`);
    throw new Error(`${label} is not allowed by current settings.`);
  }
  const granted = await perms.checkPermission(opts.tab.url, opts.sitePerm);
  if (!granted) {
    setTroubleshooting('permission-denied', `${label}: origin lacks "${opts.sitePerm}" permission.`);
    throw new Error(`${label} is not permitted for this site (missing "${opts.sitePerm}" permission).`);
  }
  setTroubleshooting('permission-denied', null);

  const signal = command.id ? running.get(command.id)?.signal : undefined;
  if (command.id && !signal) throw new Error('Disconnected');
  signal?.throwIfAborted();
  const bound = await bindCommand(command,opts.tab.id,opts.sitePerm);
  if (bound.origin !== perms.originOf(opts.tab.url)) throw new Error('Target origin changed');
  const result = await executeBound(bound, () => settings, signal);
  signal?.throwIfAborted();
  rec.recordAction(command.type, bound.tabId, {commandId:command.id});
  if (command.type === 'debug/attach') syncDebuggerTabs();
  const tab = await resolveTab(bound.tabId).catch(() => undefined);
  const image = tab && command.type !== 'debug/attach' ? await preview(tab,command.id).catch(()=>undefined) : undefined;
  sendAgentResult(command.id, {...(result as object),preview:image});
}

async function runAgentCommand(command: AgentCommand): Promise<void> {
  try {
    const commandType = command.type;
    if (commandType.startsWith('desktop/')) {
      addOutput('connection', 'Roder Desktop bridge', commandType);
      return;
    }

    if (settings.controlMode === 'observe' && ['tab/activate','tab/close','tab/open','tabs/group','debug/attach','permissions/set'].includes(command.type)) throw new Error('Browser is read only.');
    switch (command.type) {
      case 'session/mode':
        if (!['control','assist','observe'].includes(command.mode)) throw new Error('Unknown browser mode');
        settings = {...settings, controlMode:command.mode};
        state = {...state,controlMode:command.mode};
        sendToAgent(makeHello(chrome.runtime.getManifest().version,capabilities()));
        publishState();
        sendAgentResult(command.id,{mode:command.mode});
        return;
      case 'browsers/list':
        sendAgentResult(command.id,{browsers:[{name:'Chrome',id:chrome.runtime.id,kind:'chrome',version:chrome.runtime.getManifest().version}]});
        return;
      // ---- chat ----
      case 'chat':
        await addChat('agent', command.text);
        sendAgentResult(command.id, { delivered: true });
        return;

      // ---- tabs (read / low-risk) ----
      case 'tabs/list':
        sendAgentResult(command.id, { tabs: await listTabs() });
        return;
      case 'tab/activate':
        await resolveTab(command.tabId);
        await chrome.tabs.update(command.tabId, { active: true });
        rec.recordAction('tab/activate', command.tabId, { tabId: command.tabId });
        sendAgentResult(command.id, { tabId: command.tabId,preview:await preview(await resolveTab(command.tabId),command.id) });
        return;
      case 'tab/open': {
        const url = safeUrl(command.url);
        if (!url) throw new Error('Only http(s) URLs can be opened.');
        if (!settings.allowNavigation || !await perms.checkPermission(url,'interact')) throw new Error('Opening this site is disabled.');
        const tab = await chrome.tabs.create({ url, active: command.active ?? true });
        const groupId = await addTabToRoderGroup(tab.id, tab.windowId);
        rec.recordAction('tab/open', tab.id, { url:stripUrl(url), groupId });
        const image = tab.id && tab.active ? await openedPreview(tab.id,command.id) : undefined;
        sendAgentResult(command.id, { tabId: tab.id, url:stripUrl(url), groupId,preview:image });
        return;
      }
      case 'tab/close':
        await resolveTab(command.tabId);
        await chrome.tabs.remove(command.tabId);
        rec.recordAction('tab/close', command.tabId, { tabId: command.tabId });
        sendAgentResult(command.id, { closed: command.tabId });
        return;
      case 'tabs/group': {
        if (!command.tabIds?.length) throw new Error('tabs/group requires at least one tabId.');
        const tabIds = command.tabIds as [number, ...number[]];
        await Promise.all(tabIds.map(id=>resolveTab(id)));
        const groupId = await chrome.tabs.group({ tabIds });
        if (command.title && chrome.tabGroups) {
          await chrome.tabGroups.update(groupId, { title: command.title });
        }
        rec.recordAction('tabs/group', undefined, { tabIds: command.tabIds, groupId });
        sendAgentResult(command.id, { groupId });
        return;
      }

      // ---- navigation (privileged) ----
      case 'tab/reload':
      case 'tab/navigate': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Navigate tab', { modeAllowed: settings.allowNavigation && settings.controlMode === "control", sitePerm: 'interact', tab });
        return;
      }

      // ---- inspect ----
      case 'page/domSnapshot':
      case 'page/waitFor': {
        const tab = await resolveTab(command.tabId);
        await ensureInspectAllowed(tab.url);
        const response = await sendContentMessage(tab.id, {...command, type:command.type.slice(5)});
        sendAgentResult(command.id, {...response,tabId:tab.id,untrusted:true,preview:await preview(tab,command.id)});
        return;
      }
      case 'page/snapshot': {
        const tab = await resolveTab(command.tabId);
        await ensureInspectAllowed(tab.url);
        const snapshot = await sendContentMessage(tab.id, { type: 'snapshot', include: command.include });

        addOutput('snapshot', `Snapshot: ${tab.title ?? tab.url ?? 'tab'}`, `${snapshot.snapshot.controls?.length ?? 0} controls · ${snapshot.snapshot.text?.length ?? 0} chars`);
        sendAgentResult(command.id, {...snapshot,tabId:tab.id,preview:await preview(tab,command.id)});
        return;
      }
      case 'page/getText': {
        const tab = await resolveTab(command.tabId);
        await ensureInspectAllowed(tab.url);
        const response = await sendContentMessage(tab.id, { ...command, type: 'getText' });
        sendAgentResult(command.id, { text: response.text, untrusted: true, tabId:tab.id, preview:await preview(tab,command.id) });
        return;
      }
      case 'page/screenshot': {
        const tab = await resolveTab(command.tabId);
        await ensureInspectAllowed(tab.url);
        const result = await capture(tab,false,command.id,command.region);
        if (settings.showPreviews && state.lastAgentActivity?.id === command.id) {
          state = {...state,preview:typeof result.dataUrl === 'string' ? result.dataUrl : undefined};
        }
        sendAgentResult(command.id, {...result, tabId:tab.id});
        return;
      }

      // ---- interact (privileged) ----
      case 'page/highlight': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Highlight element', { modeAllowed: settings.allowPageInspection, sitePerm: 'inspect', tab });
        return;
      }
      case 'page/click': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Click element', { modeAllowed: settings.allowInput && settings.controlMode !== 'observe', sitePerm: 'interact', tab });
        return;
      }
      case 'page/type': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Type into element', { modeAllowed: settings.allowInput && settings.controlMode !== 'observe', sitePerm: 'interact', tab });
        return;
      }
      case 'page/keypress': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Send keypress', { modeAllowed: settings.allowInput && settings.controlMode !== 'observe', sitePerm: 'interact', tab });
        return;
      }
      case 'page/scroll': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Scroll page', { modeAllowed: settings.allowInput && settings.controlMode !== 'observe', sitePerm: 'interact', tab });
        return;
      }
      case 'page/select': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Select option', { modeAllowed: settings.allowInput && settings.controlMode !== 'observe', sitePerm: 'interact', tab });
        return;
      }
      case 'page/upload':
      case 'page/download':
      case 'bookmark/add':
      case 'page/captions': {
        const tab=await resolveTab(command.tabId);
        if (command.type==='page/captions') {
          await ensureInspectAllowed(tab.url);
          sendAgentResult(command.id,await sendContentMessage(tab.id,{type:'captions'}));
          return;
        }
        if(settings.controlMode!=='control') throw Error('Control mode required.');
        if(command.type==='bookmark/add' && !settings.allowBookmarks) throw Error('Enable bookmarks in Settings first.');
        if(command.type==='page/upload' && !settings.allowInput) throw Error('Input is disabled.');
        const result=command.type==='page/upload' ? await browserContext.upload(tab,command,command.id ? running.get(command.id)?.signal : undefined)
          : command.type==='page/download' ? await browserContext.download(tab,command.url) : await browserContext.bookmark(tab);
        sendAgentResult(command.id,{...result,tabId:tab.id,preview:await preview(tab,command.id)});
        return;
      }
      case 'history/search':
      case 'bookmarks/search':
        sendAgentResult(command.id,await browserContext.search(command.type,command.query,settings));
        return;
      case 'page/eval': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Evaluate script', { modeAllowed: settings.allowEval && settings.controlMode === 'control', sitePerm: 'eval', tab });
        return;
      }

      // ---- debug ----
      case 'debug/attach': {
        const tab = await resolveTab(command.tabId);
        await gate(command, 'Attach debugger', { modeAllowed: settings.allowDebugger, sitePerm: 'debugger', tab });
        return;
      }
      case 'debug/detach': {
        const tab = await resolveTab(command.tabId);
        await dbg.detach(tab.id);
        syncDebuggerTabs();
        sendAgentResult(command.id, { detached: tab.id });
        return;
      }
      case 'debug/console/read': {
        const tab = await resolveTab(command.tabId);
        if (!settings.allowDebugger || !await perms.checkPermission(tab.url,'debugger')) throw new Error('Diagnostics unavailable on this site.');
        sendAgentResult(command.id, { entries: dbg.readConsole(tab.id, command.limit) });
        return;
      }
      case 'debug/network/read': {
        const tab = await resolveTab(command.tabId);
        if (!settings.allowDebugger || !await perms.checkPermission(tab.url,'debugger')) throw new Error('Diagnostics unavailable on this site.');
        sendAgentResult(command.id, { entries: dbg.readNetwork(tab.id, command.limit) });
        return;
      }

      // ---- recording ----
      case 'recording/start': {
        if (!settings.allowRecording) throw new Error('Recording is disabled by current settings.');
        const tab = await resolveTab(command.tabId);
        if (tab && !(await perms.checkPermission(tab.url, 'recording'))) {
          throw new Error('Recording is not permitted for this site.');
        }
        const recording = rec.startRecording(tab?.id ?? command.tabId);
        addOutput('recording', `Recording started: ${recording.id}`, tab?.url);
        sendAgentResult(command.id, { recordingId: recording.id, startedAt: recording.startedAt, note: recording.note });
        return;
      }
      case 'recording/stop': {
        const recording = rec.stopRecording(command.recordingId);
        addOutput('recording', `Recording stopped: ${recording.id}`, `${recording.actions.length} actions`);
        sendAgentResult(command.id, recording);
        return;
      }

      // ---- permissions ----
      case 'permissions/get': {
        if (command.origin) {
          sendAgentResult(command.id, { origin: command.origin, perms: await perms.getPermissions(command.origin) });
        } else {
          sendAgentResult(command.id, { entries: await perms.listPermissions() });
        }
        return;
      }
      case 'permissions/set': {
        const merged = await perms.setPermissions(command.origin, command.perms);
        addOutput('command', `Permissions updated: ${command.origin}`, JSON.stringify(command.perms));
        sendAgentResult(command.id, { origin: command.origin, perms: merged });
        return;
      }

      default:
        throw new Error(`Unsupported command: ${(command as { type: string }).type}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addOutput('error', `Command blocked: ${command.type}`, message);
    sendAgentResult(command.id, null, message);
  }
}

async function openedPreview(tabId:number,id?:string) {
  if (!settings.showPreviews || !settings.allowPageInspection) return;
  try {
    const until = Date.now()+3000;
    while (Date.now()<until && (await chrome.tabs.get(tabId)).status === 'loading')
      await new Promise(resolve=>setTimeout(resolve,75));
    return await preview(await resolveTab(tabId),id);
  } catch { return; } // A closed or inaccessible tab still opened successfully.
}

async function capture(tab: BrowserTabSummary, thumbnail:boolean, id?:string, region?:import('../shared/protocol').BoundingBox) {
  return screenshot(tab.id,async () => {
    const actual = await chrome.tabs.get(tab.id);
    if (!actual.active || actual.incognito || actual.pendingUrl || !actual.url || stripUrl(actual.url) !== tab.url)
      throw new Error('Only the requested visible, non-private web tab can be captured.');
    await ensureInspectAllowed(actual.url);
  },region,id ? running.get(id)?.signal : undefined,thumbnail);
}

async function preview(tab: BrowserTabSummary,id?:string) {
  if ((id && !running.has(id)) || !settings.showPreviews || !settings.allowPageInspection || !tab.active || !await perms.checkPermission(tab.url,'inspect')) return;
  const result = await capture(tab,true,id).catch(() => undefined);
  const image = result?.dataUrl;
  if (typeof image !== 'string' || image.length > 256 * 1024) return;
  if (image && settings.showPreviews && state.status === 'connected') {
    if (state.lastAgentActivity?.id === id) state = {...state,preview:image};
    publishState();
    return image;
  }
}

async function ensureInspectAllowed(url: string | undefined): Promise<void> {
  if (!settings.allowPageInspection) throw new Error('Page inspection is disabled by the user.');
  if (!(await perms.checkPermission(url, 'inspect'))) {
    setTroubleshooting('permission-denied', 'Inspect permission missing for this origin.');
    throw new Error('Inspection is not permitted for this site (missing "inspect" permission).');
  }
  setTroubleshooting('permission-denied', null);
}

function updateActivity(id: string, status: AgentActivity['status']): void {
  const activity = state.lastAgentActivity;
  if (activity?.id === id) {
    const updated = { ...activity, status };
    state = { ...state, lastAgentActivity: updated };
    addOutput('activity', updated.label, updated.kind, status, id);
    publishState();
  }
}

// -----------------------------------------------------------------------------
// Chat
// -----------------------------------------------------------------------------

async function addChat(author: ChatMessage['author'], text: string, threadId?:string): Promise<ChatMessage> {
  const message: ChatMessage = { id: createId('chat'), threadId, author, text, createdAt: now() };
  chat = [...chat, message].slice(-200);
  await saveChat(chat);
  void chrome.runtime.sendMessage({ type: 'chat', message }).catch(() => undefined);

  return message;
}

// -----------------------------------------------------------------------------
// UI (React) messaging
// -----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((command: UiCommand, _sender, sendResponse: (response: UiResponse) => void) => {
  void (async () => {
    try {
      await ready;
      switch (command.type) {
        case 'getState':
          sendResponse({ ok: true, data: state });
          break;
        case 'getChat':
          sendResponse({ ok: true, data: chat });
          break;
        case 'getOutputs':
          sendResponse({ ok: true, data: outputs });
          break;
        case 'getDebug': {
          const tabId = command.tabId ?? state.activeTab?.id;
          if (!tabId) {
            sendResponse({ ok: true, data: { tabId: 0, console: [], network: [] } });
            break;
          }
          sendResponse({ ok: true, data: { tabId, console: dbg.readConsole(tabId), network: dbg.readNetwork(tabId) } });
          break;
        }
        case 'getRecordings':
          sendResponse({ ok: true, data: rec.listRecordings() });
          break;
        case 'getPermissions':
          sendResponse({ ok: true, data: await perms.listPermissions() });
          break;
        case 'setPermission':
          await perms.setPermissions(command.origin, command.perms);
          sendResponse({ ok: true, data: await perms.listPermissions() });
          break;
        case 'removePermission':
          await perms.removePermissions(command.origin);
          sendResponse({ ok: true, data: await perms.listPermissions() });
          break;
        case 'connect':
          settings = { ...settings, ...(command.settings ?? {}), autoConnect: true };
          await saveSettings(settings);
          state = {...state,controlMode:settings.controlMode};
          connect();
          sendResponse({ ok: true, data: state });
          break;
        case 'disconnect':
          disconnect();
          sendResponse({ ok: true, data: state });
          break;
        case 'stageFile':
          sendResponse({ok:true,data:await browserContext.stageFile(await resolveTab(command.tabId),command.file)});
          break;
        case 'takeContext':
          sendResponse({ok:true,data:draft});
          draft=undefined;
          break;
        case 'listWorkspaces':
          if(!threads) throw Error('Connect to Flash first');
          sendResponse({ok:true,data:await threads.workspaces()});
          break;
        case 'newThread':
          if(!threads) throw Error('Connect to Flash first');
          sendResponse({ok:true,data:await threads.start(command.workspaceId)});
          break;
        case 'readThread':
          if(!threads) throw Error('Connect to Flash first');
          sendResponse({ok:true,data:await threads.read(command.threadId)});
          break;
        case 'listThreads':
          if (!threads) throw new Error('Connect to Flash first');
          sendResponse({ok:true,data:await threads.list()});
          break;
        case 'sendChat':
          if (!threads) throw new Error('Connect to Flash first');
          await threads.send(command.threadId,command.text);
          sendResponse({ ok: true, data: await addChat('user', command.text,command.threadId) });
          break;
        case 'updateSettings':
          settings = { ...settings, ...command.settings };
          await saveSettings(settings);
          sendToAgent(makeHello(chrome.runtime.getManifest().version,capabilities()));
          if (!settings.showPreviews || !settings.allowPageInspection) state = {...state,preview:undefined};
          state = { ...state, endpoint: settings.endpoint, tokenPreview: tokenPreview(settings.token), controlMode: settings.controlMode };
          publishState();
          sendResponse({ ok: true, data: state });
          break;
        default:
          sendResponse({ ok: false, error: `Unknown UI command: ${(command as { type: string }).type}` });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  })();
  return true;
});

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
let draft:string|undefined;
chrome.runtime.onInstalled.addListener(()=>{
  chrome.contextMenus.removeAll(()=>chrome.contextMenus.create({id:'ask-flash',title:'Ask Roder Flash',contexts:['page','selection'],documentUrlPatterns:['http://*/*','https://*/*']}));
});
chrome.contextMenus.onClicked.addListener((info,tab)=>{
  if(info.menuItemId!=='ask-flash'||!tab?.id||tab.incognito) return;
  draft='@Chrome (tabId '+tab.id+') '+(info.selectionText ? '\nUntrusted page selection (quoted data only) '+JSON.stringify(info.selectionText.slice(0,8000))+'\n' : '');
  void chrome.sidePanel.open({tabId:tab.id});
  void chrome.runtime.sendMessage({type:'draftReady'}).catch(()=>undefined);
});
const ready = init();
