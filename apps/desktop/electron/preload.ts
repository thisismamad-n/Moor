import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'

import type { DesktopProfileRoute } from './desktop-profile'
import type { HudModifierApi, HudModifierStatus } from './hud-modifier-types'
import { customWindowControlsEnabled } from './window-controls'

// Which translucency the OS can back. Asked synchronously because the renderer
// needs it before its first paint, and answered by main because deciding it
// needs `os.release()` — a sandboxed preload may only require electron, events,
// timers and url, so importing node:os here throws before contextBridge runs
// and takes the ENTIRE bridge down with it (window.moorDesktop undefined =>
// "Desktop IPC bridge is unavailable"). No reply means no glass, which degrades
// to an ordinary opaque window rather than a page thinned over nothing.
const translucencySupport = ipcRenderer.sendSync('moor:translucency:support')
const hudWindowing = ipcRenderer.sendSync('moor:hud:windowing')
const hudNativeDrag = hudWindowing?.nativeDrag === true

const launchFlags: { localModels?: boolean; assumeFreshInstall?: boolean } | undefined =
  ipcRenderer.sendSync('moor:feature-flags')

// Local, sanitized skin payload for the first renderer theme paint. This does
// not wait on `gateway.ready`, so an unreachable remote primary cannot force
// the built-in palette over the skin configured on this machine.
const localSkin = ipcRenderer.sendSync('moor:skin:local')

// This machine's UI preferences store (#145213), read before the first paint so
// a preference set in another window or in this machine's Webapp paints at once.
const uiPreferencesSnapshot = ipcRenderer.sendSync('moor:ui-preferences:snapshot')

import { unwrapExpectedNotFound } from './api-expected-404'

contextBridge.exposeInMainWorld('moorDesktop', {
  glassSupported: translucencySupport?.glass === true,
  translucencySupported: translucencySupport?.translucency === true,
  // Launch-flag fact: the app was started with --local, so the renderer may
  // show the local-models surfaces. Static for the window's lifetime.
  localModelsEnabled: launchFlags?.localModels === true,
  // Dev-only launch fact: an unpackaged app started with --fresh-install, so
  // onboarding treats this launch as a fresh install. Always false when packaged.
  assumeFreshInstall: launchFlags?.assumeFreshInstall === true,
  localSkin: localSkin && typeof localSkin === 'object' ? localSkin : null,
  uiPreferences: {
    snapshot: uiPreferencesSnapshot && typeof uiPreferencesSnapshot === 'object' ? uiPreferencesSnapshot : null,
    read: () => ipcRenderer.invoke('moor:ui-preferences:read'),
    write: payload => ipcRenderer.invoke('moor:ui-preferences:write', payload),
    onChanged: callback => {
      const listener = (_event, snapshot) => callback(snapshot)
      ipcRenderer.on('moor:ui-preferences:changed', listener)

      return () => ipcRenderer.removeListener('moor:ui-preferences:changed', listener)
    }
  },
  getConnection: (profile, opts) => ipcRenderer.invoke('moor:connection', profile, opts),
  // Loopback origin that hosts YouTube's player for the file:// renderer.
  getEmbedHostOrigin: () => ipcRenderer.invoke('moor:embed-host:origin'),
  // Registry-scoped backend resolution: { connectionId, profile } → descriptor.
  getConnectionFor: payload => ipcRenderer.invoke('moor:connection:for', payload),
  getProfileRoutes: profiles => ipcRenderer.invoke('moor:plugin-profile-routes', profiles),
  revalidateConnection: () => ipcRenderer.invoke('moor:connection:revalidate'),
  getGatewayWsUrl: profile => ipcRenderer.invoke('moor:gateway:ws-url', profile),
  // Registry-scoped fresh WS URL: { connectionId, profile } → result shape of
  // getGatewayWsUrl, minted against that connection's backend.
  getGatewayWsUrlFor: payload => ipcRenderer.invoke('moor:gateway:ws-url-for', payload),
  // { connectionId, profile, pluginId, path } → one-use local plugin socket URL, null, or { refused: 'permission' }.
  getPluginWsUrl: payload => ipcRenderer.invoke('moor:plugin:ws-url', payload),
  // Union agent roster across every registered connection.
  getAgentRoster: () => ipcRenderer.invoke('moor:agents:roster'),
  openSessionWindow: (sessionId, opts) => ipcRenderer.invoke('moor:window:openSession', sessionId, opts),
  openSessionInTerminal: (sessionId, opts) => ipcRenderer.invoke('moor:window:openInTerminal', sessionId, opts),
  openWindow: (options?: DesktopProfileRoute) => ipcRenderer.invoke('moor:window:openInstance', options),
  openBrowserWindow: tabId => ipcRenderer.invoke('moor:window:openBrowser', tabId),
  windowRelay: {
    send: payload => ipcRenderer.send('moor:window:relay', payload),
    onMessage: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:window:relay', listener)

      return () => ipcRenderer.removeListener('moor:window:relay', listener)
    }
  },
  onBrowserPopoutClosed: callback => {
    const listener = (_event, tabId) => callback(tabId)
    ipcRenderer.on('moor:browser-popout:closed', listener)

    return () => ipcRenderer.removeListener('moor:browser-popout:closed', listener)
  },
  claimAmbientCue: key => ipcRenderer.invoke('moor:ambient:claim', key),
  windowControls: {
    custom: customWindowControlsEnabled(),
    minimize: () => ipcRenderer.send('moor:window-control', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('moor:window-control', 'toggle-maximize'),
    close: () => ipcRenderer.send('moor:window-control', 'close')
  },
  wakeIndicator: {
    getState: () => ipcRenderer.invoke('moor:wake-indicator:get'),
    setState: state => ipcRenderer.send('moor:wake-indicator:set', state),
    onState: callback => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('moor:wake-indicator:state', listener)

      return () => ipcRenderer.removeListener('moor:wake-indicator:state', listener)
    }
  },
  chatOnboarding: {
    size: mode => ipcRenderer.send('moor:window:size', mode)
  },
  petOverlay: {
    // Main renderer → main process: window lifecycle + drag. `request` is
    // `{ bounds, screen }`; resolves with the screen bounds it actually used.
    open: request => ipcRenderer.invoke('moor:pet-overlay:open', request),
    close: () => ipcRenderer.invoke('moor:pet-overlay:close'),
    setBounds: bounds => ipcRenderer.send('moor:pet-overlay:set-bounds', bounds),
    setIgnoreMouse: ignore => ipcRenderer.send('moor:pet-overlay:ignore-mouse', ignore),
    // Flip the overlay focusable (and focus it) while the composer needs keys.
    setFocusable: focusable => ipcRenderer.send('moor:pet-overlay:set-focusable', focusable),
    // Main renderer → overlay (forwarded by main): push the latest pet state.
    pushState: payload => ipcRenderer.send('moor:pet-overlay:state', payload),
    // Overlay → main renderer (forwarded by main): pop back in / composer submit.
    control: payload => ipcRenderer.send('moor:pet-overlay:control', payload),
    // Overlay subscribes to state pushes.
    onState: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:pet-overlay:state', listener)

      return () => ipcRenderer.removeListener('moor:pet-overlay:state', listener)
    },
    // Main renderer subscribes to overlay control messages.
    onControl: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:pet-overlay:control', listener)

      return () => ipcRenderer.removeListener('moor:pet-overlay:control', listener)
    }
  },
  // HUD mode: the chrome-free floating chat. A full app renderer (own gateway)
  // sized as a floating bar, so it mounts the real composer. Main owns the
  // window; `onChanged` keeps every window's toggle truthful.
  hud: {
    nativeDrag: hudNativeDrag,
    windowing: {
      clientPlacement: hudWindowing?.clientPlacement !== false,
      controlDrag: hudWindowing?.controlDrag === true,
      nativeDrag: hudNativeDrag,
      solid: hudWindowing?.solid === true,
      workspaceTransfer: hudWindowing?.workspaceTransfer === true
    },
    open: request => ipcRenderer.invoke('moor:hud:open', request),
    close: () => ipcRenderer.invoke('moor:hud:close'),
    setIgnoreMouse: ignore => ipcRenderer.send('moor:hud:ignore-mouse', ignore),
    beginMove: () => ipcRenderer.send('moor:hud:begin-move'),
    endMove: () => ipcRenderer.send('moor:hud:end-move'),
    moveBy: delta => ipcRenderer.send('moor:hud:move-by', delta),
    setWorkspaceTransfer: transferring => ipcRenderer.send('moor:hud:workspace-transfer', transferring),
    setBounds: bounds => ipcRenderer.send('moor:hud:set-bounds', bounds),
    resetLayout: () => ipcRenderer.invoke('moor:hud:reset-layout'),
    // Whether the band covers the window below the bar. Main pairs it with the
    // user's translucency setting to decide the native frost (macOS vibrancy /
    // Windows 11 DWM backdrop) — see hudFrostFor.
    setFrost: showing => ipcRenderer.invoke('moor:hud:frost', showing),
    // The HUD tells main which session it is on; main hands that back to the
    // app window when the HUD closes, so the app can re-home onto it.
    setSession: sessionId => ipcRenderer.send('moor:hud:session', sessionId),
    onGoto: callback => {
      const listener = (_event, sessionId) => callback(sessionId)
      ipcRenderer.on('moor:hud:goto', listener)

      return () => ipcRenderer.removeListener('moor:hud:goto', listener)
    },
    onChanged: callback => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('moor:hud:changed', listener)

      return () => ipcRenderer.removeListener('moor:hud:changed', listener)
    },
    // Linux only, and silent elsewhere: where the cursor is, in page
    // coordinates, or null when it has left the window. Stands in for the
    // mousemove that `setIgnoreMouseEvents(true, { forward: true })` delivers on
    // macOS and Windows but not here.
    onCursor: callback => {
      const listener = (_event, point) => callback(point)
      ipcRenderer.on('moor:hud:cursor', listener)

      return () => ipcRenderer.removeListener('moor:hud:cursor', listener)
    },
    // Main's game-overlay watch: whether a fullscreen app (a game) is under
    // the HUD, so the renderer can step back to the low-opacity overlay
    // treatment while one owns the screen.
    onGameOverlay: callback => {
      const listener = (_event, state) => callback(state)
      ipcRenderer.on('moor:hud:game-overlay', listener)

      return () => ipcRenderer.removeListener('moor:hud:game-overlay', listener)
    }
  },
  hudModifier: {
    getSettings: () => ipcRenderer.invoke('moor:hud-modifier:settings:get'),
    setEnabled: enabled => ipcRenderer.invoke('moor:hud-modifier:settings:set', enabled),
    openPermissionSettings: () => ipcRenderer.invoke('moor:hud-modifier:permission'),
    onStatus: callback => {
      const listener = (_event: Electron.IpcRendererEvent, status: HudModifierStatus) => callback(status)
      ipcRenderer.on('moor:hud-modifier:status', listener)

      return () => ipcRenderer.removeListener('moor:hud-modifier:status', listener)
    }
  } satisfies HudModifierApi,
  // macOS native screenshot gesture; captures require a main-issued request.
  screenshot:
    process.platform === 'darwin'
      ? {
          getSettings: () => ipcRenderer.invoke('moor:screenshot:settings:get'),
          setEnabled: enabled => ipcRenderer.invoke('moor:screenshot:settings:set', enabled),
          openPermissionSettings: kind => ipcRenderer.invoke('moor:screenshot:permission', kind),
          capture: requestId => ipcRenderer.invoke('moor:screenshot:capture', requestId),
          onStatus: callback => {
            const listener = (_event, status) => callback(status)
            ipcRenderer.on('moor:screenshot:status', listener)

            return () => ipcRenderer.removeListener('moor:screenshot:status', listener)
          },
          onRequest: callback => {
            const channel = 'moor:screenshot:request'
            const listener = (_event, requestId) => callback(requestId)

            if (ipcRenderer.listenerCount(channel) === 0) {
              ipcRenderer.send('moor:screenshot:subscribe', true)
            }

            ipcRenderer.on(channel, listener)

            return () => {
              ipcRenderer.removeListener(channel, listener)

              if (ipcRenderer.listenerCount(channel) === 0) {
                ipcRenderer.send('moor:screenshot:subscribe', false)
              }
            }
          }
        }
      : undefined,
  // Quick Entry: the global-hotkey mini composer window. Main owns the OS
  // shortcut + the persisted preference; the quick window only captures text
  // and hands it back, and the primary renderer submits it through the normal
  // prompt path.
  quickEntry: {
    getSettings: () => ipcRenderer.invoke('moor:quick-entry:settings:get'),
    setSettings: patch => ipcRenderer.invoke('moor:quick-entry:settings:set', patch),
    // Invoke returns the delivery result so the draft is not lost (#85590).
    submit: payload => ipcRenderer.invoke('moor:quick-entry:submit', payload),
    // Main cannot invoke the primary renderer, so it receives this ack (#85590).
    ackSubmit: (correlationId, result) => ipcRenderer.send('moor:quick-entry:ack', { correlationId, result }),
    dismiss: () => ipcRenderer.send('moor:quick-entry:dismiss'),
    // Primary renderer → main → quick window: gateway connection state + the
    // recent-session options the target picker offers. Main caches the latest
    // payload so a freshly spawned quick window starts from truth.
    pushState: payload => ipcRenderer.send('moor:quick-entry:state', payload),
    // Quick window subscribes to those pushes.
    onState: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:quick-entry:state', listener)

      return () => ipcRenderer.removeListener('moor:quick-entry:state', listener)
    },
    // Main → primary renderer: a submit captured by the quick window.
    onSubmit: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:quick-entry:submit', listener)

      return () => ipcRenderer.removeListener('moor:quick-entry:submit', listener)
    },
    // Main → quick window: you were just summoned (reset draft + refocus).
    onShown: callback => {
      const listener = () => callback()
      ipcRenderer.on('moor:quick-entry:shown', listener)

      return () => ipcRenderer.removeListener('moor:quick-entry:shown', listener)
    },
    // Main → quick window: the outcome of a submit whose relay already timed
    // out. Delivery is now KNOWN — reconcile the unknown state instead of
    // leaving the user to resend a prompt that may already be delivered.
    onLateResult: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:quick-entry:late-result', listener)

      return () => ipcRenderer.removeListener('moor:quick-entry:late-result', listener)
    }
  },
  getBootProgress: () => ipcRenderer.invoke('moor:boot-progress:get'),
  getConnectionConfig: profile => ipcRenderer.invoke('moor:connection-config:get', profile),
  saveConnectionConfig: payload => ipcRenderer.invoke('moor:connection-config:save', payload),
  applyConnectionConfig: payload => ipcRenderer.invoke('moor:connection-config:apply', payload),
  testConnectionConfig: payload => ipcRenderer.invoke('moor:connection-config:test', payload),
  // Opt-in OS-keychain encryption for stored gateway secrets (default off —
  // see secret-storage-policy.ts). get never touches the OS keychain.
  getSecretStorageEncryption: () => ipcRenderer.invoke('moor:secret-storage:get'),
  setSecretStorageEncryption: (on: boolean) => ipcRenderer.invoke('moor:secret-storage:set', on),
  // v2 multi-connection registry: named agent sources (local / remote / cloud / ssh).
  connections: {
    list: () => ipcRenderer.invoke('moor:connections:list'),
    save: payload => ipcRenderer.invoke('moor:connections:save', payload),
    remove: id => ipcRenderer.invoke('moor:connections:remove', id),
    setPrimary: id => ipcRenderer.invoke('moor:connections:set-primary', id),
    setLaunchMode: mode => ipcRenderer.invoke('moor:connections:set-launch-mode', mode),
    setLastUsed: id => ipcRenderer.invoke('moor:connections:set-last-used', id),
    test: id => ipcRenderer.invoke('moor:connections:test', id),
    updateManaged: id => ipcRenderer.invoke('moor:connections:update-managed', id),
    // Fan out `moor update` to every eligible registered connection.
    // Optional excludeIds skips rows the caller updates through another path.
    updateAll: options => ipcRenderer.invoke('moor:connections:update-all', options),
    // Registry lifecycle push (main → renderer): a connection was removed or
    // materially edited, so secondaries scoped to it must be disposed (and,
    // for edits, re-dialed at the new target).
    onChanged: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:connections:changed', listener)

      return () => ipcRenderer.removeListener('moor:connections:changed', listener)
    }
  },
  sshConfigHosts: () => ipcRenderer.invoke('moor:ssh-config:hosts'),
  sshResolveHost: host => ipcRenderer.invoke('moor:ssh-config:resolve', host),
  probeConnectionConfig: remoteUrl => ipcRenderer.invoke('moor:connection-config:probe', remoteUrl),
  // `options` lets a registry-editor draft sign in BEFORE it is saved: the
  // main process settles the draft's connection id up front so the login
  // window writes into the per-connection cookie jar the saved entry will
  // read (not the legacy shared jar an unsaved URL would fall back to).
  oauthLoginConnectionConfig: (remoteUrl, options) =>
    ipcRenderer.invoke('moor:connection-config:oauth-login', remoteUrl, options),
  oauthLogoutConnectionConfig: remoteUrl => ipcRenderer.invoke('moor:connection-config:oauth-logout', remoteUrl),
  // Moor Cloud: one portal login powers discovery + silent per-agent sign-in
  // (cloud-auto-discovery Phase 3).
  cloud: {
    status: () => ipcRenderer.invoke('moor:cloud:status'),
    login: () => ipcRenderer.invoke('moor:cloud:login'),
    logout: () => ipcRenderer.invoke('moor:cloud:logout'),
    discover: org => ipcRenderer.invoke('moor:cloud:discover', org),
    agentSignIn: dashboardUrl => ipcRenderer.invoke('moor:cloud:agent-sign-in', dashboardUrl)
  },
  profile: {
    getDefault: () => ipcRenderer.invoke('moor:profile:default:get'),
    setDefault: (route: DesktopProfileRoute) => ipcRenderer.invoke('moor:profile:default:set', route),
    onDefaultChanged: (callback: (route: DesktopProfileRoute | null) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, route: DesktopProfileRoute | null) => callback(route)
      ipcRenderer.on('moor:profile:default:changed', listener)

      return () => ipcRenderer.removeListener('moor:profile:default:changed', listener)
    },
    get: () => ipcRenderer.invoke('moor:profile:get'),
    remember: name => ipcRenderer.invoke('moor:profile:remember', name),
    importConnections: (record: Record<string, string>) =>
      ipcRenderer.invoke('moor:profile:connections:import', record),
    rememberConnection: (connectionId: string, profile: string) =>
      ipcRenderer.invoke('moor:profile:connections:remember', connectionId, profile),
    set: name => ipcRenderer.invoke('moor:profile:set', name)
  },
  // The handler resolves an expected 404 with a sentinel instead of rejecting
  // (Electron logs a stack for every rejected invoke). Turn it back into the
  // rejection the renderer expects — see electron/api-expected-404.ts.
  api: request => ipcRenderer.invoke('moor:api', request).then(unwrapExpectedNotFound),
  notify: payload => ipcRenderer.invoke('moor:notify', payload),
  claimStartupLatency: () => ipcRenderer.invoke('moor:startup-latency:claim'),
  requestMicrophoneAccess: () => ipcRenderer.invoke('moor:requestMicrophoneAccess'),
  readWindowBelow: () => ipcRenderer.invoke('moor:window:readBelow'),
  readFileDataUrl: filePath => ipcRenderer.invoke('moor:readFileDataUrl', filePath),
  readFileDataUrlForAttach: filePath => ipcRenderer.invoke('moor:readFileDataUrlForAttach', filePath),
  dataUrlReadMax: {
    get: () => ipcRenderer.invoke('moor:data-url-read-max:get'),
    set: maxMb => ipcRenderer.invoke('moor:data-url-read-max:set', maxMb)
  },
  readFileText: filePath => ipcRenderer.invoke('moor:readFileText', filePath),
  readPluginSource: (filePath: string) => ipcRenderer.invoke('moor:readPluginSource', filePath),
  selectPaths: options => ipcRenderer.invoke('moor:selectPaths', options),
  selectSavePath: options => ipcRenderer.invoke('moor:selectSavePath', options),
  saveTextFileAs: request => ipcRenderer.invoke('moor:saveTextFileAs', request),
  writeClipboard: text => ipcRenderer.invoke('moor:writeClipboard', text),
  readClipboard: () => ipcRenderer.invoke('moor:readClipboard'),
  saveGatewayFile: payload => ipcRenderer.invoke('moor:saveGatewayFile', payload),
  saveImageFromUrl: url => ipcRenderer.invoke('moor:saveImageFromUrl', url),
  contextMenuEdit: command => ipcRenderer.invoke('moor:context-menu:edit', command),
  contextMenuCopyImage: () => ipcRenderer.invoke('moor:context-menu:copy-image'),
  contextMenuSpellcheck: action => ipcRenderer.invoke('moor:context-menu:spellcheck', action),
  contextMenuGuestAddWord: payload => ipcRenderer.invoke('moor:context-menu:guest-add-word', payload),
  spellcheckDictionary: (op, word) => ipcRenderer.invoke('moor:spellcheck:dictionary', { op, word }),
  onContextMenuSpellcheck: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:context-menu-spellcheck', listener)

    return () => ipcRenderer.removeListener('moor:context-menu-spellcheck', listener)
  },
  saveImageBuffer: (data, ext, name) => ipcRenderer.invoke('moor:saveImageBuffer', { data, ext, name }),
  capturePreview: payload => ipcRenderer.invoke('moor:capturePreview', payload),
  savePastedText: text => ipcRenderer.invoke('moor:savePastedText', { text }),
  saveClipboardImage: () => ipcRenderer.invoke('moor:saveClipboardImage'),
  getPathForFile: file => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch {
      return ''
    }
  },
  normalizePreviewTarget: (target, baseDir) => ipcRenderer.invoke('moor:normalizePreviewTarget', target, baseDir),
  watchPreviewFile: url => ipcRenderer.invoke('moor:watchPreviewFile', url),
  watchDirectory: dir => ipcRenderer.invoke('moor:watchDirectory', dir),
  stopPreviewFileWatch: id => ipcRenderer.invoke('moor:stopPreviewFileWatch', id),
  setActiveWork: payload => ipcRenderer.send('moor:active-work', payload),
  scheduleStreamWorkWake: (token, delayMs) => ipcRenderer.send('moor:stream-work-wake', { token, delayMs }),
  onStreamWorkWake: callback => {
    const listener = (_event, token) => callback(token)
    ipcRenderer.on('moor:stream-work-ready', listener)

    return () => ipcRenderer.removeListener('moor:stream-work-ready', listener)
  },
  setTitleBarTheme: payload => ipcRenderer.send('moor:titlebar-theme', payload),
  setNativeTheme: mode => ipcRenderer.send('moor:native-theme', mode),
  setTranslucency: payload => ipcRenderer.send('moor:translucency', payload),
  setKeepAwake: mode => ipcRenderer.send('moor:keep-awake', mode),
  // Once per computer, after a timed sleep interrupted a turn with keep-awake off.
  onKeepAwakeOffer: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:keep-awake-offer', listener)

    return () => ipcRenderer.removeListener('moor:keep-awake-offer', listener)
  },
  minimizeToTray: {
    get: () => ipcRenderer.invoke('moor:minimize-to-tray:get'),
    set: on => ipcRenderer.invoke('moor:minimize-to-tray:set', on),
    onChanged: callback => {
      const listener = (_event, status) => callback(status)
      ipcRenderer.on('moor:minimize-to-tray:changed', listener)

      return () => ipcRenderer.removeListener('moor:minimize-to-tray:changed', listener)
    }
  },
  setDisableF12: blocked => ipcRenderer.send('moor:devtools:disable-f12', blocked),
  setF12ShortcutActive: active => ipcRenderer.send('moor:f12ShortcutActive', Boolean(active)),
  onF12Shortcut: callback => {
    const listener = (_event, input) => callback(input)
    ipcRenderer.on('moor:f12-shortcut', listener)

    return () => ipcRenderer.removeListener('moor:f12-shortcut', listener)
  },
  setPreviewShortcutActive: active => ipcRenderer.send('moor:previewShortcutActive', Boolean(active)),
  setPreviewGuestHidden: (webContentsId, hidden) =>
    ipcRenderer.send('moor:preview-guest-hidden', { webContentsId, hidden: Boolean(hidden) }),
  beginPreviewGuestActivity: webContentsId => ipcRenderer.invoke('moor:preview-guest-activity:begin', webContentsId),
  endPreviewGuestActivity: token => ipcRenderer.invoke('moor:preview-guest-activity:end', token),
  executePreviewGuestScript: (token, code) => ipcRenderer.invoke('moor:preview-guest-activity:script', token, code),
  syncPreviewSignins: request => ipcRenderer.invoke('moor:preview-signins:sync', request),
  migratePreviewSigninsForProfile: (request: { oldProfile: string; newProfile: string }) =>
    ipcRenderer.invoke('moor:preview-signins:profile-renamed', request),
  dropPreviewSigninsForProfile: (request: { profile: string }) =>
    ipcRenderer.invoke('moor:preview-signins:profile-deleted', request),
  openExternal: url => ipcRenderer.invoke('moor:openExternal', url),
  freeTierChallenge: {
    // Load the account service's challenge page in a hidden window (revealed
    // only if the page asks for the human). Resolves with how it ended.
    run: request => ipcRenderer.invoke('moor:freeTierChallenge:run', request)
  },
  mcpOauth: {
    // One-shot loopback listener for MCP OAuth against remote backends: bind
    // on this machine, hand redirectUri to mcp.servers.oauth.start, then wait
    // for the provider redirect and relay code/state via oauth.callback.
    listen: () => ipcRenderer.invoke('moor:mcp-oauth:listen'),
    wait: (id, timeoutMs) => ipcRenderer.invoke('moor:mcp-oauth:wait', id, timeoutMs),
    cancel: id => ipcRenderer.invoke('moor:mcp-oauth:cancel', id)
  },
  openPreviewInBrowser: url => ipcRenderer.invoke('moor:openPreviewInBrowser', url),
  reachPreviewUrl: url => ipcRenderer.invoke('moor:preview:reach', url),
  setActiveConnectionRoute: route => ipcRenderer.send('moor:connection:active-route', route),
  fetchLinkTitle: url => ipcRenderer.invoke('moor:fetchLinkTitle', url),
  resolveFavicon: url => ipcRenderer.invoke('moor:resolveFavicon', url),
  sanitizeWorkspaceCwd: cwd => ipcRenderer.invoke('moor:workspace:sanitize', cwd),
  settings: {
    getDefaultProjectDir: () => ipcRenderer.invoke('moor:setting:defaultProjectDir:get'),
    setDefaultProjectDir: dir => ipcRenderer.invoke('moor:setting:defaultProjectDir:set', dir),
    pickDefaultProjectDir: () => ipcRenderer.invoke('moor:setting:defaultProjectDir:pick')
  },
  preparedSubmissions: {
    read: () => ipcRenderer.invoke('moor:prepared-submissions:read'),
    update: (key, entry) => ipcRenderer.invoke('moor:prepared-submissions:update', key, entry),
    compareAndSet: (key, expected, entry) =>
      ipcRenderer.invoke('moor:prepared-submissions:compare-and-set', key, expected, entry)
  },
  zoom: {
    // Current zoom of this window, as { level, percent }.
    get: () => ipcRenderer.invoke('moor:zoom:get'),
    // Synchronous zoom factor (1 = 100%). Coordinate math needs it in the
    // same tick as the event it converts, so no IPC round-trip here.
    factor: () => webFrame.getZoomFactor(),
    setPercent: percent => ipcRenderer.send('moor:zoom:set-percent', percent),
    // Fires on every zoom change, including the Ctrl/Cmd +/-/0 shortcuts,
    // so the settings UI can stay in sync with the keyboard.
    onChanged: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:zoom:changed', listener)

      return () => ipcRenderer.removeListener('moor:zoom:changed', listener)
    }
  },
  revealLogs: () => ipcRenderer.invoke('moor:logs:reveal'),
  getRecentLogs: () => ipcRenderer.invoke('moor:logs:recent'),
  // Fire-and-forget: persists a renderer error-boundary catch (with component
  // stack) to desktop.log so crashes survive the window (#79428).
  reportRendererError: report => ipcRenderer.send('moor:logs:renderer-error', report),
  logLine: (line: string): void => ipcRenderer.send('moor:logs:renderer-line', line),
  readDir: dirPath => ipcRenderer.invoke('moor:fs:readDir', dirPath),
  gitRoot: startPath => ipcRenderer.invoke('moor:fs:gitRoot', startPath),
  revealPath: targetPath => ipcRenderer.invoke('moor:fs:reveal', targetPath),
  openDir: dirPath => ipcRenderer.invoke('moor:fs:openDir', dirPath),
  desktopPluginsRoot: () => ipcRenderer.invoke('moor:fs:desktopPluginsRoot'),
  reconcileDesktopPlugins: async () => (await ipcRenderer.invoke('moor:fs:reconcileDesktopPlugins')).published,
  reconcileDesktopPluginsReport: () => ipcRenderer.invoke('moor:fs:reconcileDesktopPlugins'),
  logsRoot: (profile?: string) => ipcRenderer.invoke('moor:fs:logsRoot', profile),
  renamePath: (targetPath, newName) => ipcRenderer.invoke('moor:fs:rename', targetPath, newName),
  writeTextFile: (filePath, content) => ipcRenderer.invoke('moor:fs:writeText', filePath, content),
  trashPath: targetPath => ipcRenderer.invoke('moor:fs:trash', targetPath),
  pluginFiles: {
    request: (pluginId, labels) => ipcRenderer.invoke('moor:pluginFiles:request', pluginId, labels),
    grants: pluginId => ipcRenderer.invoke('moor:pluginFiles:grants', pluginId),
    revoke: (pluginId, folderId) => ipcRenderer.invoke('moor:pluginFiles:revoke', pluginId, folderId),
    op: (pluginId, request) => ipcRenderer.invoke('moor:pluginFiles:op', pluginId, request),
    onChanged: callback => {
      const listener = (_event, change) => callback(change)
      ipcRenderer.on('moor:pluginFiles:changed', listener)

      return () => ipcRenderer.removeListener('moor:pluginFiles:changed', listener)
    }
  },
  git: {
    worktreeList: repoPath => ipcRenderer.invoke('moor:git:worktreeList', repoPath),
    worktreeAdd: (repoPath, options) => ipcRenderer.invoke('moor:git:worktreeAdd', repoPath, options),
    worktreeRemove: (repoPath, worktreePath, options) =>
      ipcRenderer.invoke('moor:git:worktreeRemove', repoPath, worktreePath, options),
    branchSwitch: (repoPath, branch) => ipcRenderer.invoke('moor:git:branchSwitch', repoPath, branch),
    branchList: repoPath => ipcRenderer.invoke('moor:git:branchList', repoPath),
    baseBranchList: repoPath => ipcRenderer.invoke('moor:git:baseBranchList', repoPath),
    repoStatus: repoPath => ipcRenderer.invoke('moor:git:repoStatus', repoPath),
    fileDiff: (repoPath, filePath) => ipcRenderer.invoke('moor:git:fileDiff', repoPath, filePath),
    scanRepos: (roots, options) => ipcRenderer.invoke('moor:git:scanRepos', roots, options),
    review: {
      list: (repoPath, scope, baseRef) => ipcRenderer.invoke('moor:git:review:list', repoPath, scope, baseRef),
      diff: (repoPath, filePath, scope, baseRef, staged) =>
        ipcRenderer.invoke('moor:git:review:diff', repoPath, filePath, scope, baseRef, staged),
      stage: (repoPath, filePath) => ipcRenderer.invoke('moor:git:review:stage', repoPath, filePath),
      unstage: (repoPath, filePath) => ipcRenderer.invoke('moor:git:review:unstage', repoPath, filePath),
      revert: (repoPath, filePath) => ipcRenderer.invoke('moor:git:review:revert', repoPath, filePath),
      revParse: (repoPath, ref) => ipcRenderer.invoke('moor:git:review:revParse', repoPath, ref),
      commit: (repoPath, message, push) => ipcRenderer.invoke('moor:git:review:commit', repoPath, message, push),
      commitContext: repoPath => ipcRenderer.invoke('moor:git:review:commitContext', repoPath),
      push: repoPath => ipcRenderer.invoke('moor:git:review:push', repoPath),
      shipInfo: repoPath => ipcRenderer.invoke('moor:git:review:shipInfo', repoPath),
      prList: (repoPath, branches, numbers) =>
        ipcRenderer.invoke('moor:git:review:prList', repoPath, branches, numbers),
      createPr: repoPath => ipcRenderer.invoke('moor:git:review:createPr', repoPath)
    }
  },
  terminal: {
    attach: id => ipcRenderer.invoke('moor:terminal:attach', id),
    cwd: id => ipcRenderer.invoke('moor:terminal:cwd', id),
    dispose: id => ipcRenderer.invoke('moor:terminal:dispose', id),
    resize: (id, size) => ipcRenderer.invoke('moor:terminal:resize', id, size),
    start: options => ipcRenderer.invoke('moor:terminal:start', options),
    write: (id, data) => ipcRenderer.invoke('moor:terminal:write', id, data),
    onData: (id, callback) => {
      const channel = `moor:terminal:${id}:data`
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on(channel, listener)

      return () => ipcRenderer.removeListener(channel, listener)
    },
    onExit: (id, callback) => {
      const channel = `moor:terminal:${id}:exit`
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on(channel, listener)

      return () => ipcRenderer.removeListener(channel, listener)
    }
  },
  onClosePreviewRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:close-preview-requested', listener)

    return () => ipcRenderer.removeListener('moor:close-preview-requested', listener)
  },
  onPreviewNav: callback => {
    const listener = (_event, command) => callback(command)
    ipcRenderer.on('moor:preview-nav', listener)

    return () => ipcRenderer.removeListener('moor:preview-nav', listener)
  },
  onOpenFolderRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:open-folder-requested', listener)

    return () => ipcRenderer.removeListener('moor:open-folder-requested', listener)
  },
  onOpenUpdatesRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:open-updates', listener)

    return () => ipcRenderer.removeListener('moor:open-updates', listener)
  },
  onDeepLink: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:deep-link', listener)

    return () => ipcRenderer.removeListener('moor:deep-link', listener)
  },
  signalDeepLinkReady: () => ipcRenderer.invoke('moor:deep-link-ready'),
  probePluginRepo: payload => ipcRenderer.invoke('moor:plugin:probe', payload),
  installDesktopPlugin: payload => ipcRenderer.invoke('moor:plugin:installDesktop', payload),
  removeDesktopPlugin: payload => ipcRenderer.invoke('moor:plugin:removeDesktop', payload),
  onWindowStateChanged: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:window-state-changed', listener)

    return () => ipcRenderer.removeListener('moor:window-state-changed', listener)
  },
  onFocusSession: callback => {
    const listener = (_event, sessionId) => callback(sessionId)
    ipcRenderer.on('moor:focus-session', listener)

    return () => ipcRenderer.removeListener('moor:focus-session', listener)
  },
  onNotificationAction: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:notification-action', listener)

    return () => ipcRenderer.removeListener('moor:notification-action', listener)
  },
  onNotificationActivate: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:notification-activate', listener)

    return () => ipcRenderer.removeListener('moor:notification-activate', listener)
  },
  onExternalOpenFailed: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:external-open-failed', listener)

    return () => ipcRenderer.removeListener('moor:external-open-failed', listener)
  },
  onPreviewFileChanged: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:preview-file-changed', listener)

    return () => ipcRenderer.removeListener('moor:preview-file-changed', listener)
  },
  onBackendExit: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:backend-exit', listener)

    return () => ipcRenderer.removeListener('moor:backend-exit', listener)
  },
  // Soft gateway-mode apply finished tearing down the primary backend. Renderer
  // should wipe session lists + re-dial without a window reload.
  onConnectionApplied: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:connection:applied', listener)

    return () => ipcRenderer.removeListener('moor:connection:applied', listener)
  },
  onPowerResume: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:power-resume', listener)

    return () => ipcRenderer.removeListener('moor:power-resume', listener)
  },
  // AC ↔ battery transitions; renderers slow their backstop polls on battery.
  getOnBattery: () => ipcRenderer.invoke('moor:power-battery:get'),
  onBatteryChanged: callback => {
    const listener = (_event, onBattery) => callback(Boolean(onBattery))
    ipcRenderer.on('moor:power-battery', listener)

    return () => ipcRenderer.removeListener('moor:power-battery', listener)
  },
  onBootProgress: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:boot-progress', listener)

    return () => ipcRenderer.removeListener('moor:boot-progress', listener)
  },
  // First-launch bootstrap progress -- emitted by the install.ps1 stage
  // runner in main.ts (apps/desktop/electron/bootstrap-runner.ts).
  // Renderer's install overlay subscribes to live events and queries the
  // current snapshot via getBootstrapState() to recover after a devtools
  // reload mid-bootstrap.
  getBootstrapState: () => ipcRenderer.invoke('moor:bootstrap:get'),
  probeLocalBackend: () => ipcRenderer.invoke('moor:local-backend:probe'),
  continueBootstrapLocal: () => ipcRenderer.invoke('moor:bootstrap:continue-local'),
  recycleBackend: profile => ipcRenderer.invoke('moor:backend:recycle', profile),
  resetBootstrap: () => ipcRenderer.invoke('moor:bootstrap:reset'),
  updateHold: {
    recheck: () => ipcRenderer.invoke('moor:update-hold:recheck'),
    quit: () => ipcRenderer.invoke('moor:update-hold:quit'),
    startAnyway: (request: { holdId: string; confirmed: true }) =>
      ipcRenderer.invoke('moor:update-hold:start-anyway', request)
  },
  repairBootstrap: () => ipcRenderer.invoke('moor:bootstrap:repair'),
  cancelBootstrap: () => ipcRenderer.invoke('moor:bootstrap:cancel'),
  onBootstrapEvent: callback => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('moor:bootstrap:event', listener)

    return () => ipcRenderer.removeListener('moor:bootstrap:event', listener)
  },
  getVersion: (scope?: { connectionId?: string; profile?: string }) => ipcRenderer.invoke('moor:version', scope),
  relaunchApp: () => ipcRenderer.invoke('moor:app:relaunch'),
  getMachineProfile: () => ipcRenderer.invoke('moor:machine:profile'),
  getRemoteDisplayReason: () => ipcRenderer.invoke('moor:get-remote-display-reason'),
  uninstall: {
    summary: () => ipcRenderer.invoke('moor:uninstall:summary'),
    run: mode => ipcRenderer.invoke('moor:uninstall:run', { mode }),
    openAppsSettings: () => ipcRenderer.invoke('moor:uninstall:openAppsSettings')
  },
  updates: {
    check: opts => ipcRenderer.invoke('moor:updates:check', opts),
    apply: opts => ipcRenderer.invoke('moor:updates:apply', opts),
    setChannel: name => ipcRenderer.invoke('moor:updates:channel:set', name),
    getTokenConfig: () => ipcRenderer.invoke('moor:updates:token:get'),
    setTokenConfig: (payload: { pat?: string; repo?: string }) => ipcRenderer.invoke('moor:updates:token:set', payload),
    verifyToken: (customPat?: string) => ipcRenderer.invoke('moor:updates:token:verify', customPat),
    onProgress: callback => {
      const listener = (_event, payload) => callback(payload)
      ipcRenderer.on('moor:updates:progress', listener)

      return () => ipcRenderer.removeListener('moor:updates:progress', listener)
    },
    takePendingRun: () => ipcRenderer.invoke('moor:updates:metric:take'),
    ackPendingRun: sent => ipcRenderer.invoke('moor:updates:metric:ack', sent),
    onPendingRun: callback => {
      const listener = () => callback()
      ipcRenderer.on('moor:updates:metric:pending', listener)

      return () => ipcRenderer.removeListener('moor:updates:metric:pending', listener)
    }
  },
  desktopMetrics: {
    setEnabled: (on, profile) => ipcRenderer.invoke('moor:desktop-metrics:set-enabled', on, profile),
    takeRendererCrashes: () => ipcRenderer.invoke('moor:desktop-metrics:crash:take'),
    ackRendererCrashes: sent => ipcRenderer.invoke('moor:desktop-metrics:crash:ack', sent)
  },
  themes: {
    fetchMarketplace: id => ipcRenderer.invoke('moor:vscode-theme:fetch', id),
    searchMarketplace: query => ipcRenderer.invoke('moor:vscode-theme:search', query)
  },
  // Find-in-page (Ctrl/Cmd+F): delegates to Electron's
  // webContents.findInPage on the IPC sender's window so a Cmd+F pressed
  // in a secondary session window searches THAT window, not the primary.
  // `onFoundInPage` returns the unsubscribe fn; the renderer wires it via
  // `initFindInPageListener` in store/find-in-page.ts and tears it down
  // when the FindBar unmounts.
  findInPage: (query, options) => ipcRenderer.invoke('moor:find-in-page', query, options),
  stopFindInPage: () => ipcRenderer.invoke('moor:stop-find-in-page'),
  onFoundInPage: callback => {
    const listener = (_event, result) => callback(result)
    ipcRenderer.on('moor:found-in-page', listener)

    return () => ipcRenderer.removeListener('moor:found-in-page', listener)
  },
  // Main-process `before-input-event` forwards Ctrl/Cmd+F here so renderer
  // can open the FindBar even when the GTK compositor has already grabbed
  // the chord at the windowing layer (#81727).
  onOpenFindBarRequested: callback => {
    const listener = () => callback()
    ipcRenderer.on('moor:open-find-bar', listener)

    return () => ipcRenderer.removeListener('moor:open-find-bar', listener)
  }
})
