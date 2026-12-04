/**
 * Browser-based Scraper & Interactive Automation using Chrome DevTools Protocol
 *
 * Zero-dependency browser automation using only Bun native APIs.
 * Communicates directly with Chrome/Chromium/Dia/Arc/Brave/Edge via CDP over WebSocket.
 */

import type { Document } from './web-scraper'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseHTML } from './web-scraper'

export interface StorageStateCookie {
  name: string
  value: string
  domain: string
  path?: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

export interface StorageStateOrigin {
  origin: string
  localStorage: Record<string, string>
}

export interface StorageState {
  cookies: StorageStateCookie[]
  origins: StorageStateOrigin[]
}

export interface BrowserOptions {
  /** Path to Chrome/Chromium/Dia executable */
  executablePath?: string
  /** Run in headless mode (default: true; ignored when connecting via cdpUrl) */
  headless?: boolean
  /** Additional browser CLI arguments */
  args?: string[]
  /** Default timeout in milliseconds */
  timeout?: number
  /** Custom User-Agent override (omitted by default when reusing a user profile or cdpUrl) */
  userAgent?: string
  /** Viewport width */
  viewportWidth?: number
  /** Viewport height */
  viewportHeight?: number
  /** Persistent Chrome profile directory (--user-data-dir) to preserve user sessions */
  userDataDir?: string
  /** Connect to an already-running Chrome/Dia CDP endpoint (http://127.0.0.1:9222 or ws://...) */
  cdpUrl?: string
  /** When connecting via cdpUrl, prefer an existing page target whose URL includes this substring */
  targetUrlIncludes?: string
  /** Directory where browser downloads (including blob: downloads) are saved automatically */
  downloadDir?: string
  /** Pre-authenticated storage state (path to JSON file, JSON string, or StorageState object) for headless reuse */
  storageState?: string | StorageState
}

export interface PageOptions {
  /** Wait for this selector before returning */
  waitForSelector?: string
  /** Wait for network to be idle */
  waitForNetworkIdle?: boolean
  /** Maximum wait time in milliseconds */
  timeout?: number
  /** Delay after page load in milliseconds */
  delay?: number
  /** Wait until this event */
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2'
}

export interface BrowserScrapeResult<T = any> {
  success: boolean
  url: string
  html: string
  document: Document
  data?: T
  error?: string
}

export interface ElementLocatorObject {
  /** CSS selector */
  selector?: string
  /** Visible text / aria-label / value to match */
  text?: string
  /** Require exact normalized text match (default: false -> case-insensitive substring) */
  exact?: boolean
  /** Explicit or implicit ARIA role (button, link, textbox, checkbox, radio, combobox, option, tab, menuitem) */
  role?: string
  /** Match form control associated with this label or aria-label */
  label?: string
  /** Match input/textarea placeholder */
  placeholder?: string
  /** Zero-based match index when multiple elements match */
  index?: number
  /** Only match visible elements (default: true) */
  visible?: boolean
}

export type ElementLocator = string | ElementLocatorObject

export interface ClickOptions {
  timeout?: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
}

export interface FillOptions {
  timeout?: number
  clear?: boolean
}

export interface DownloadResult {
  filename: string
  path: string
  guid?: string
  size: number
}

export interface ScreenshotOptions {
  fullPage?: boolean
  format?: 'png' | 'jpeg'
  quality?: number
}

export interface WaitForAuthOptions {
  /** Optional URL to navigate to before checking authentication */
  url?: string
  /** Return true once the user's session is authenticated */
  isAuthenticated: () => Promise<boolean>
  /** Maximum wait time for user sign-in (default: 5 minutes) */
  timeout?: number
  /** Poll interval in milliseconds (default: 1500) */
  pollMs?: number
  /** Invoked once if the user needs to sign in manually in the browser window */
  onAuthRequired?: (currentUrl: string) => void | Promise<void>
  /** Immediately throw if not authenticated instead of waiting for manual login (default: true when headless) */
  failFast?: boolean
  /** Custom error message used when failFast triggers */
  failFastMessage?: string
}

export interface CDPTarget {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

interface CDPMessage {
  id?: number
  method?: string
  params?: Record<string, any>
  result?: any
  error?: { code: number, message: string }
}

interface ResolvedElementBox {
  found: boolean
  x: number
  y: number
  width: number
  height: number
  tagName: string
  type: string
  disabled: boolean
  checked: boolean
  value: string
  text: string
  role: string
}

const KEY_DEFINITIONS: Record<string, { key: string, code: string, keyCode: number, text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
}

function normalizeLocator(locator: ElementLocator): ElementLocatorObject {
  return typeof locator === 'string' ? { selector: locator } : locator
}

/**
 * Build a self-contained page expression that locates an element (including
 * across open Shadow DOM trees), scrolls it into view, and returns its layout box.
 */
function buildFindElementExpression(locator: ElementLocator, scrollIntoView = true): string {
  const spec = JSON.stringify(normalizeLocator(locator))
  return `(() => {
    const spec = ${spec};
    const requireVisible = spec.visible !== false;
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const normLower = (s) => norm(s).toLowerCase();

    const roleSelectorMap = {
      button: 'button, [role="button"], input[type="submit"], input[type="button"]',
      link: 'a[href], [role="link"]',
      textbox: 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, [role="textbox"], [contenteditable="true"]',
      checkbox: 'input[type="checkbox"], [role="checkbox"], [role="switch"]',
      radio: 'input[type="radio"], [role="radio"]',
      combobox: 'select, [role="combobox"], [aria-haspopup="listbox"]',
      option: 'option, [role="option"], [role="menuitem"], [role="menuitemradio"]',
      menuitem: '[role="menuitem"], [role="menuitemradio"], [role="option"]',
      tab: '[role="tab"]',
      dialog: 'dialog, [role="dialog"], [role="alertdialog"]',
    };

    const collectRoots = (root, out = []) => {
      out.push(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        if (node.shadowRoot) collectRoots(node.shadowRoot, out);
        node = walker.nextNode();
      }
      return out;
    };

    const queryAllDeep = (selector) => {
      const results = [];
      const seen = new Set();
      for (const root of collectRoots(document)) {
        try {
          for (const el of root.querySelectorAll(selector)) {
            if (!seen.has(el)) {
              seen.add(el);
              results.push(el);
            }
          }
        } catch {}
      }
      return results;
    };

    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const labelTextFor = (el) => {
      const parts = [];
      const aria = el.getAttribute('aria-label');
      if (aria) parts.push(aria);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\\s+/)) {
          const ref = document.getElementById(id);
          if (ref) parts.push(ref.textContent || '');
        }
      }
      if (el.id) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) parts.push(lbl.textContent || '');
      }
      const parentLabel = el.closest('label');
      if (parentLabel) parts.push(parentLabel.textContent || '');
      return norm(parts.join(' '));
    };

    const matchesText = (candidate, wanted, exact) => {
      const a = normLower(candidate);
      const b = normLower(wanted);
      if (!b) return true;
      return exact ? a === b : a.includes(b);
    };

    const baseSelector = spec.selector
      || (spec.role && roleSelectorMap[spec.role.toLowerCase()])
      || (spec.role ? '[role="' + spec.role + '"]' : null)
      || (spec.label || spec.placeholder ? 'input, textarea, select, [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], button, [role="button"]' : '*');

    let candidates = queryAllDeep(baseSelector);

    if (spec.selector && spec.role) {
      const roleSel = roleSelectorMap[spec.role.toLowerCase()] || '[role="' + spec.role + '"]';
      candidates = candidates.filter((el) => el.matches(roleSel));
    }

    if (requireVisible) {
      candidates = candidates.filter((el) => isVisible(el));
    }

    if (spec.label) {
      candidates = candidates.filter((el) => matchesText(labelTextFor(el), spec.label, Boolean(spec.exact)));
    }

    if (spec.placeholder) {
      candidates = candidates.filter((el) => matchesText(el.getAttribute('placeholder') || '', spec.placeholder, Boolean(spec.exact)));
    }

    if (spec.text) {
      const matched = candidates.filter((el) => {
        const text = norm(el.innerText || el.textContent || '');
        const aria = norm(el.getAttribute('aria-label') || '');
        const val = typeof el.value === 'string' ? norm(el.value) : '';
        return matchesText(text, spec.text, Boolean(spec.exact))
          || matchesText(aria, spec.text, Boolean(spec.exact))
          || matchesText(val, spec.text, Boolean(spec.exact));
      });
      // Prefer the deepest/most specific element when matching by generic '*' + text
      candidates = matched.filter((el) => !matched.some((other) => other !== el && el.contains(other)));
    }

    const idx = spec.index ?? 0;
    const el = candidates[idx];
    if (!el) {
      return { found: false, x: 0, y: 0, width: 0, height: 0, tagName: '', type: '', disabled: false, checked: false, value: '', text: '', role: '' };
    }

    ${scrollIntoView ? `try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch { try { el.scrollIntoView(true); } catch {} }` : ''}
    const rect = el.getBoundingClientRect();
    const checked = Boolean(el.checked) || el.getAttribute('aria-checked') === 'true';
    const disabled = Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true';
    window.__tsWebScraperLastElement = el;
    return {
      found: true,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      width: rect.width,
      height: rect.height,
      tagName: el.tagName || '',
      type: (el.getAttribute('type') || '').toLowerCase(),
      disabled,
      checked,
      value: typeof el.value === 'string' ? el.value : '',
      text: norm(el.innerText || el.textContent || ''),
      role: (el.getAttribute('role') || '').toLowerCase(),
    };
  })()`
}

/**
 * Lightweight interactive browser controller using Chrome DevTools Protocol
 */
export class Browser {
  private process: ReturnType<typeof Bun.spawn> | null = null
  private ws: WebSocket | null = null
  private messageId = 0
  private pendingMessages = new Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>()
  private eventListeners = new Map<string, Set<(params: any) => void>>()
  private options: BrowserOptions & {
    headless: boolean
    args: string[]
    timeout: number
    viewportWidth: number
    viewportHeight: number
  }

  private debuggerUrl: string | null = null
  private httpBase: string | null = null
  private attached = false
  private downloadDir: string | null = null
  private ephemeralProfileDir: string | null = null

  constructor(options: BrowserOptions = {}) {
    this.options = {
      ...options,
      headless: options.headless ?? true,
      args: options.args || [],
      timeout: options.timeout ?? 30000,
      viewportWidth: options.viewportWidth ?? 1440,
      viewportHeight: options.viewportHeight ?? 900,
    }
    if (options.downloadDir) {
      this.downloadDir = resolve(options.downloadDir)
    }
  }

  /**
   * Find Chrome/Chromium/Dia/Arc/Brave/Edge executable path
   */
  private findChrome(): string {
    const paths = [
      // macOS Chrome/Chromium & Chromium-based browsers
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Dia.app/Contents/MacOS/Dia',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Arc.app/Contents/MacOS/Arc',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      // Linux
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome-stable',
      '/snap/bin/chromium',
      // Windows (common paths)
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]

    for (const candidate of paths) {
      try {
        const result = Bun.spawnSync(['test', '-x', candidate])
        if (result.exitCode === 0) {
          return candidate
        }
      }
      catch {
        // Continue searching
      }
    }

    for (const bin of ['google-chrome', 'chromium', 'chromium-browser']) {
      try {
        const result = Bun.spawnSync(['which', bin])
        if (result.exitCode === 0) {
          const found = result.stdout.toString().trim()
          if (found) return found
        }
      }
      catch {
        // Ignore
      }
    }

    throw new Error('Chrome/Chromium not found. Please install Chrome or specify executablePath.')
  }

  /**
   * Launch a browser (or attach to an existing CDP endpoint if cdpUrl is set)
   */
  async launch(): Promise<void> {
    if (this.options.cdpUrl) {
      await this.attach(this.options.cdpUrl)
      return
    }

    const executablePath = this.options.executablePath || this.findChrome()
    const isPersistentHeaded = Boolean(this.options.userDataDir && !this.options.headless)

    // Chrome 136+ and Dia require a non-default --user-data-dir to enable
    // --remote-debugging-port and to avoid handing off to an already-open browser.
    let profileDir: string
    if (this.options.userDataDir) {
      profileDir = resolve(this.options.userDataDir)
      mkdirSync(profileDir, { recursive: true })
    }
    else {
      profileDir = mkdtempSync(join(tmpdir(), 'ts-web-scraper-profile-'))
      this.ephemeralProfileDir = profileDir
    }

    const args = [
      this.options.headless ? '--headless=new' : '',
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      `--window-size=${this.options.viewportWidth},${this.options.viewportHeight}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      '--disable-prompt-on-repost',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-hang-monitor',
      ...(this.options.headless
        ? [
            '--disable-gpu',
            '--disable-dev-shm-usage',
            '--disable-setuid-sandbox',
            '--no-sandbox',
            '--disable-background-networking',
            '--disable-breakpad',
            '--disable-component-extensions-with-background-pages',
            '--disable-component-update',
            '--disable-default-apps',
            '--disable-extensions',
            '--disable-features=TranslateUI',
            '--disable-ipc-flooding-protection',
            '--disable-sync',
            '--force-color-profile=srgb',
            '--metrics-recording-only',
            '--password-store=basic',
            '--use-mock-keychain',
            '--export-tagged-pdf',
            '--hide-scrollbars',
            '--mute-audio',
          ]
        : isPersistentHeaded
          ? []
          : ['--disable-sync']),
      ...this.options.args,
    ].filter(Boolean)

    this.process = Bun.spawn([executablePath, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    })

    if (!this.process.stderr || typeof this.process.stderr === 'number') {
      throw new Error('Failed to capture browser stderr')
    }
    const reader = this.process.stderr.getReader()
    const decoder = new TextDecoder()
    let output = ''
    const startTime = Date.now()

    while (Date.now() - startTime < this.options.timeout) {
      const { value, done } = await reader.read()
      if (done)
        break

      output += decoder.decode(value)
      const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) {
        this.debuggerUrl = match[1]
        break
      }
    }

    reader.releaseLock()

    if (!this.debuggerUrl) {
      await this.close()
      throw new Error(`Failed to get Chrome DevTools URL${output ? `: ${output.slice(0, 400)}` : ''}`)
    }

    const { host } = new URL(this.debuggerUrl.replace(/^ws:/, 'http:'))
    this.httpBase = `http://${host}`

    await new Promise(r => setTimeout(r, 300))
    await this.selectInitialPageTarget()
    await this.connect()
    await this.configureSession()
  }

  /**
   * Attach to an already-running Chromium/Chrome/Dia CDP debugging endpoint
   * without launching or shutting down the user's browser process.
   */
  async attach(cdpUrl: string): Promise<void> {
    this.attached = true
    if (cdpUrl.startsWith('ws://') || cdpUrl.startsWith('wss://')) {
      const parsed = new URL(cdpUrl.replace(/^ws/, 'http'))
      this.httpBase = `${parsed.protocol}//${parsed.host}`
      if (cdpUrl.includes('/devtools/page/')) {
        this.debuggerUrl = cdpUrl
      }
      else {
        await this.selectInitialPageTarget()
      }
    }
    else {
      const normalized = cdpUrl.replace(/\/+$/, '')
      this.httpBase = normalized
      await this.selectInitialPageTarget()
    }

    await this.connect()
    await this.configureSession()
  }

  private async selectInitialPageTarget(): Promise<void> {
    if (!this.httpBase) throw new Error('No CDP HTTP endpoint available')
    const targets = await this.listTargets()
    const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl)
    const preferred = this.options.targetUrlIncludes
      ? pages.find(t => t.url.includes(this.options.targetUrlIncludes!))
      : undefined
    const pageTarget = preferred ?? pages[0]
    if (!pageTarget?.webSocketDebuggerUrl) {
      // `/json/new` requires PUT; Chrome has rejected GET on it since 111.
      const newPageResponse = await fetch(`${this.httpBase}/json/new`, { method: 'PUT' })
      const newPage = await newPageResponse.json() as { webSocketDebuggerUrl: string }
      this.debuggerUrl = newPage.webSocketDebuggerUrl
    }
    else {
      this.debuggerUrl = pageTarget.webSocketDebuggerUrl
    }
  }

  private async configureSession(): Promise<void> {
    await this.send('Page.enable')
    await this.send('Network.enable')
    await this.send('Runtime.enable')

    if (this.options.userAgent) {
      await this.send('Network.setUserAgentOverride', {
        userAgent: this.options.userAgent,
      })
    }
    else if (this.options.headless && !this.attached && !this.options.userDataDir) {
      await this.send('Network.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      })
    }

    if (!this.attached && this.options.headless) {
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: this.options.viewportWidth,
        height: this.options.viewportHeight,
        deviceScaleFactor: 1,
        mobile: false,
      })
    }

    if (this.downloadDir) {
      await this.setDownloadDirectory(this.downloadDir)
    }

    if (this.options.storageState) {
      await this.importStorageState(this.options.storageState)
    }
  }

  /**
   * List open CDP targets (tabs, service workers, etc.)
   */
  async listTargets(): Promise<CDPTarget[]> {
    if (!this.httpBase) throw new Error('Browser is not connected to a CDP HTTP endpoint')
    const response = await fetch(`${this.httpBase}/json/list`)
    if (!response.ok) throw new Error(`Failed to list CDP targets (${response.status})`)
    return await response.json() as CDPTarget[]
  }

  /**
   * Open a new tab and switch this Browser instance to control it
   */
  async newTab(url = 'about:blank'): Promise<CDPTarget> {
    if (!this.httpBase) throw new Error('Browser is not connected to a CDP HTTP endpoint')
    const targetUrl = `${this.httpBase}/json/new?${encodeURIComponent(url)}`
    const response = await fetch(targetUrl, { method: 'PUT' })
    if (!response.ok) throw new Error(`Failed to open new tab (${response.status})`)
    const target = await response.json() as CDPTarget
    await this.switchToTarget(target)
    return target
  }

  /**
   * Switch this Browser controller to an existing CDP page target
   */
  async switchToTarget(target: Pick<CDPTarget, 'webSocketDebuggerUrl'>): Promise<void> {
    if (!target.webSocketDebuggerUrl) throw new Error('Target has no webSocketDebuggerUrl')
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    this.debuggerUrl = target.webSocketDebuggerUrl
    await this.connect()
    await this.configureSession()
  }

  /**
   * Connect to CDP WebSocket
   */
  private async connect(): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      if (!this.debuggerUrl) {
        reject(new Error('No debugger URL'))
        return
      }

      this.ws = new WebSocket(this.debuggerUrl)

      this.ws.onopen = () => resolvePromise()
      this.ws.onerror = (e) => reject(new Error(`WebSocket error: ${e}`))
      this.ws.onclose = () => {
        this.ws = null
      }

      this.ws.onmessage = (event) => {
        try {
          const message: CDPMessage = JSON.parse(String(event.data))
          if (message.id !== undefined) {
            const pending = this.pendingMessages.get(message.id)
            if (pending) {
              this.pendingMessages.delete(message.id)
              if (message.error) {
                pending.reject(new Error(message.error.message))
              }
              else {
                pending.resolve(message.result)
              }
            }
          }
          else if (message.method) {
            const handlers = this.eventListeners.get(message.method)
            if (handlers) {
              for (const handler of handlers) {
                try { handler(message.params ?? {}) } catch {}
              }
            }
            const wildcard = this.eventListeners.get('*')
            if (wildcard) {
              for (const handler of wildcard) {
                try { handler({ method: message.method, params: message.params ?? {} }) } catch {}
              }
            }
          }
        }
        catch {
          // Ignore parse errors
        }
      }
    })
  }

  /**
   * Subscribe to a CDP protocol event (e.g. 'Page.loadEventFired', 'Browser.downloadProgress')
   */
  on(method: string, handler: (params: any) => void): () => void {
    let set = this.eventListeners.get(method)
    if (!set) {
      set = new Set()
      this.eventListeners.set(method, set)
    }
    set.add(handler)
    return () => this.off(method, handler)
  }

  off(method: string, handler: (params: any) => void): void {
    this.eventListeners.get(method)?.delete(handler)
  }

  once(method: string, handler: (params: any) => void): () => void {
    const wrapped = (params: any) => {
      this.off(method, wrapped)
      handler(params)
    }
    return this.on(method, wrapped)
  }

  waitForEvent<T = any>(method: string, predicate?: (params: T) => boolean, timeout = this.options.timeout): Promise<T> {
    return new Promise<T>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        unsubscribe()
        reject(new Error(`Timed out waiting for CDP event: ${method}`))
      }, timeout)
      const unsubscribe = this.on(method, (params: T) => {
        if (!predicate || predicate(params)) {
          clearTimeout(timer)
          unsubscribe()
          resolvePromise(params)
        }
      })
    })
  }

  /**
   * Send a raw CDP command
   */
  async sendCommand<T = any>(method: string, params: Record<string, any> = {}): Promise<T> {
    return await this.send(method, params) as T
  }

  /**
   * Send CDP command
   */
  private async send(method: string, params: Record<string, any> = {}): Promise<any> {
    if (!this.ws) {
      throw new Error('Not connected to browser')
    }

    const id = ++this.messageId

    return new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(() => {
        this.pendingMessages.delete(id)
        reject(new Error(`CDP command timed out: ${method}`))
      }, this.options.timeout)

      this.pendingMessages.set(id, {
        resolve: (value) => {
          clearTimeout(timeout)
          resolvePromise(value)
        },
        reject: (error) => {
          clearTimeout(timeout)
          reject(error)
        },
      })

      this.ws!.send(JSON.stringify({ id, method, params }))
    })
  }

  /**
   * Navigate to URL and get rendered HTML
   */
  async goto(url: string, options: PageOptions = {}): Promise<string> {
    const timeout = options.timeout ?? this.options.timeout
    const waitUntil = options.waitUntil ?? 'load'

    const eventName = waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired'
    const eventWait = this.waitForEvent(eventName, undefined, Math.min(timeout, 15000)).catch(() => undefined)

    await this.send('Page.navigate', { url })
    await Promise.race([
      eventWait,
      new Promise(r => setTimeout(r, waitUntil === 'networkidle0' || waitUntil === 'networkidle2' ? 2000 : 1200)),
    ])

    if (waitUntil === 'networkidle0' || waitUntil === 'networkidle2' || options.waitForNetworkIdle) {
      await new Promise(r => setTimeout(r, 1200))
    }

    if (options.waitForSelector) {
      await this.waitForSelector(options.waitForSelector, timeout)
    }

    if (options.delay) {
      await new Promise(r => setTimeout(r, options.delay))
    }

    // Safely read rendered HTML, retrying briefly if an SPA redirect destroys the execution context
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const result = await this.send('Runtime.evaluate', {
          expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
          returnByValue: true,
        })
        if (!result.exceptionDetails && typeof result.result?.value === 'string') {
          return result.result.value
        }
      }
      catch {
        // Execution context may be mid-navigation; retry shortly
      }
      await new Promise(r => setTimeout(r, 250))
    }

    return ''
  }

  /**
   * Get the current page URL
   */
  async url(): Promise<string> {
    return await this.evaluate<string>('window.location.href')
  }

  /**
   * Get the current page title
   */
  async title(): Promise<string> {
    return await this.evaluate<string>('document.title')
  }

  /**
   * Get visible text of the page or a specific element
   */
  async text(selector?: string): Promise<string> {
    if (!selector) {
      return await this.evaluate<string>('document.body ? document.body.innerText : ""')
    }
    const box = await this.evaluate<ResolvedElementBox>(buildFindElementExpression(selector, false))
    return box.found ? box.text : ''
  }

  /**
   * Check whether a locator currently matches a visible element
   */
  async isVisible(locator: ElementLocator): Promise<boolean> {
    const box = await this.evaluate<ResolvedElementBox>(buildFindElementExpression(locator, false))
    return box.found
  }

  /**
   * Wait for a selector or structured locator to appear
   */
  async waitForSelector(locator: ElementLocator, timeout: number = this.options.timeout): Promise<void> {
    const startTime = Date.now()
    const expr = buildFindElementExpression(locator, false)

    while (Date.now() - startTime < timeout) {
      const box = await this.evaluate<ResolvedElementBox>(expr).catch(() => null)
      if (box?.found) {
        return
      }
      await new Promise(r => setTimeout(r, 120))
    }

    throw new Error(`Timeout waiting for element: ${typeof locator === 'string' ? locator : JSON.stringify(locator)}`)
  }

  /**
   * Wait for visible text (or RegExp) to appear on the page
   */
  async waitForText(text: string | RegExp, options: { timeout?: number, selector?: string } = {}): Promise<void> {
    const timeout = options.timeout ?? this.options.timeout
    const startTime = Date.now()

    while (Date.now() - startTime < timeout) {
      const content = await this.text(options.selector).catch(() => '')
      const matched = typeof text === 'string'
        ? content.toLowerCase().includes(text.toLowerCase())
        : text.test(content)
      if (matched) return
      await new Promise(r => setTimeout(r, 150))
    }

    throw new Error(`Timeout waiting for text: ${String(text)}`)
  }

  /**
   * Wait until window.location.href matches a substring or RegExp
   */
  async waitForUrl(pattern: string | RegExp, options: { timeout?: number } = {}): Promise<string> {
    const timeout = options.timeout ?? this.options.timeout
    const startTime = Date.now()

    while (Date.now() - startTime < timeout) {
      const current = await this.url().catch(() => '')
      const matched = typeof pattern === 'string' ? current.includes(pattern) : pattern.test(current)
      if (matched) return current
      await new Promise(r => setTimeout(r, 150))
    }

    throw new Error(`Timeout waiting for URL matching: ${String(pattern)}`)
  }

  /**
   * Poll a page JS expression until it evaluates to a truthy value
   */
  async waitForFunction<T = any>(expression: string, options: { timeout?: number, pollMs?: number } = {}): Promise<T> {
    const timeout = options.timeout ?? this.options.timeout
    const pollMs = options.pollMs ?? 150
    const startTime = Date.now()

    while (Date.now() - startTime < timeout) {
      const value = await this.evaluate<T>(expression).catch(() => undefined)
      if (value) return value
      await new Promise(r => setTimeout(r, pollMs))
    }

    throw new Error(`Timeout waiting for function: ${expression.slice(0, 120)}`)
  }

  private async resolveElementBox(locator: ElementLocator, timeout = this.options.timeout): Promise<ResolvedElementBox> {
    const startTime = Date.now()
    const expr = buildFindElementExpression(locator, true)

    while (Date.now() - startTime < timeout) {
      const box = await this.evaluate<ResolvedElementBox>(expr).catch(() => null)
      if (box?.found) {
        return box
      }
      await new Promise(r => setTimeout(r, 120))
    }

    throw new Error(`Element not found within ${timeout}ms: ${typeof locator === 'string' ? locator : JSON.stringify(locator)}`)
  }

  /**
   * Click an element using real CDP mouse input events
   */
  async click(locator: ElementLocator, options: ClickOptions = {}): Promise<void> {
    const box = await this.resolveElementBox(locator, options.timeout ?? this.options.timeout)
    const button = options.button ?? 'left'
    const clickCount = options.clickCount ?? 1

    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button })
    for (let i = 1; i <= clickCount; i++) {
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button, clickCount: i })
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button, clickCount: i })
    }
  }

  /**
   * Focus and fill an input, textarea, or contenteditable field (React/Angular-safe)
   */
  async fill(locator: ElementLocator, value: string, options: FillOptions = {}): Promise<void> {
    await this.click(locator, { timeout: options.timeout })
    const shouldClear = options.clear !== false

    if (shouldClear) {
      await this.evaluate(`(() => {
        const el = window.__tsWebScraperLastElement;
        if (!el) return;
        el.focus();
        if (el.isContentEditable) {
          el.textContent = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, '');
        else el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`)
    }

    if (value.length > 0) {
      await this.send('Input.insertText', { text: value })
      await this.evaluate(`(() => {
        const el = window.__tsWebScraperLastElement;
        if (!el) return;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
    }
  }

  /**
   * Type text into the currently focused element
   */
  async type(text: string, options: { delayMs?: number } = {}): Promise<void> {
    if (!options.delayMs) {
      await this.send('Input.insertText', { text })
      return
    }
    for (const ch of text) {
      await this.send('Input.insertText', { text: ch })
      await new Promise(r => setTimeout(r, options.delayMs))
    }
  }

  /**
   * Press a named keyboard key (Enter, Tab, Escape, Backspace, ArrowDown, etc.)
   */
  async press(key: string): Promise<void> {
    const def = KEY_DEFINITIONS[key] ?? { key, code: key, keyCode: key.length === 1 ? key.charCodeAt(0) : 0, text: key.length === 1 ? key : undefined }
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...(def.text ? { text: def.text } : {}),
    })
    if (def.text) {
      await this.send('Input.dispatchKeyEvent', {
        type: 'char',
        key: def.key,
        code: def.code,
        text: def.text,
        unmodifiedText: def.text,
      })
    }
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    })
  }

  /**
   * Select an option in a native <select> or custom ARIA combobox/listbox
   */
  async select(locator: ElementLocator, valueOrLabel: string, options: { timeout?: number } = {}): Promise<void> {
    const timeout = options.timeout ?? this.options.timeout
    const box = await this.resolveElementBox(locator, timeout)

    if (box.tagName.toUpperCase() === 'SELECT') {
      const selected = await this.evaluate<boolean>(`(() => {
        const el = window.__tsWebScraperLastElement;
        if (!el || el.tagName !== 'SELECT') return false;
        const wanted = ${JSON.stringify(valueOrLabel)}.trim().toLowerCase();
        const opts = Array.from(el.options).filter((o) => !o.disabled);
        const norm = (o) => (o.textContent || '').trim().toLowerCase();
        const opt = opts.find((o) => o.value.toLowerCase() === wanted)
          || opts.find((o) => norm(o) === wanted)
          || opts.find((o) => norm(o).endsWith(' - ' + wanted) || norm(o).endsWith(' ' + wanted))
          || opts.find((o) => norm(o).includes(wanted));
        if (!opt) return false;
        el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`)
      if (!selected) {
        throw new Error(`Option "${valueOrLabel}" not found in <select>`)
      }
      return
    }

    // Custom ARIA combobox / dropdown
    await this.click(locator, { timeout })
    await new Promise(r => setTimeout(r, 250))
    await this.click({ role: 'option', text: valueOrLabel }, { timeout })
  }

  /**
   * Set a checkbox or ARIA switch/checkbox to the requested checked state
   */
  async check(locator: ElementLocator, checked = true, options: { timeout?: number } = {}): Promise<void> {
    const timeout = options.timeout ?? this.options.timeout
    const box = await this.resolveElementBox(locator, timeout)
    if (box.checked !== checked) {
      await this.click(locator, { timeout })
    }
  }

  /**
   * Configure the browser download directory so file and blob: downloads save cleanly
   */
  async setDownloadDirectory(dir: string): Promise<string> {
    const resolvedDir = resolve(dir)
    mkdirSync(resolvedDir, { recursive: true })
    this.downloadDir = resolvedDir
    try {
      await this.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: resolvedDir,
        eventsEnabled: true,
      })
    }
    catch {
      await this.send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: resolvedDir,
      })
    }
    return resolvedDir
  }

  /**
   * Trigger a browser action that downloads a file (including in-memory blob: downloads)
   * and wait until the saved file appears cleanly on disk.
   */
  async waitForDownload(
    trigger: () => Promise<void>,
    options: { timeout?: number, dir?: string } = {},
  ): Promise<DownloadResult> {
    const dir = options.dir ? await this.setDownloadDirectory(options.dir) : (this.downloadDir ?? await this.setDownloadDirectory(join(process.cwd(), '.ts-web-scraper-downloads')))
    const timeout = options.timeout ?? this.options.timeout
    const before = new Set(existsSync(dir) ? readdirSync(dir) : [])

    let suggestedFilename = ''
    let activeGuid: string | undefined
    let eventResolved: DownloadResult | null = null

    const onBegin = (params: { guid?: string, suggestedFilename?: string }) => {
      if (params.guid) activeGuid = params.guid
      if (params.suggestedFilename) suggestedFilename = params.suggestedFilename
    }
    const onProgress = (params: { guid?: string, state?: string, filePath?: string }) => {
      if (activeGuid && params.guid && params.guid !== activeGuid) return
      if (params.state === 'completed') {
        const candidatePath = params.filePath
          || (suggestedFilename && existsSync(join(dir, suggestedFilename)) ? join(dir, suggestedFilename) : '')
          || (activeGuid && existsSync(join(dir, activeGuid)) ? join(dir, activeGuid) : '')
        if (candidatePath && existsSync(candidatePath)) {
          eventResolved = {
            filename: suggestedFilename || basename(candidatePath),
            path: candidatePath,
            guid: activeGuid,
            size: statSync(candidatePath).size,
          }
        }
      }
    }

    const unsubs = [
      this.on('Browser.downloadWillBegin', onBegin),
      this.on('Page.downloadWillBegin', onBegin),
      this.on('Browser.downloadProgress', onProgress),
      this.on('Page.downloadProgress', onProgress),
    ]

    try {
      await trigger()
      const startTime = Date.now()
      while (Date.now() - startTime < timeout) {
        if (eventResolved) return eventResolved
        const current = existsSync(dir) ? readdirSync(dir) : []
        const completedFile = current.find(name => !before.has(name) && !name.endsWith('.crdownload') && !name.endsWith('.tmp'))
        if (completedFile) {
          const fullPath = join(dir, completedFile)
          const size = statSync(fullPath).size
          if (size > 0) {
            return {
              filename: suggestedFilename || completedFile,
              path: fullPath,
              guid: activeGuid,
              size,
            }
          }
        }
        await new Promise(r => setTimeout(r, 150))
      }
      throw new Error(`Timed out waiting for browser download in ${dir}`)
    }
    finally {
      for (const unsub of unsubs) unsub()
    }
  }

  /**
   * Capture a screenshot of the current page
   */
  async screenshot(outputPath?: string, options: ScreenshotOptions = {}): Promise<Buffer> {
    const format = options.format ?? 'png'
    const result = await this.send('Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' && options.quality !== undefined ? { quality: options.quality } : {}),
      ...(options.fullPage ? { captureBeyondViewport: true } : {}),
    })
    const buffer = Buffer.from(result.data, 'base64')
    if (outputPath) {
      writeFileSync(resolve(outputPath), buffer)
    }
    return buffer
  }

  /**
   * Export browser cookies and current-origin localStorage to a portable StorageState
   * (optionally saved to disk with 0600 permissions) for headless reuse locally or in CI.
   */
  async exportStorageState(outputPath?: string): Promise<StorageState> {
    // Collect cookies across the entire browser context (Storage.getCookies covers
    // cross-domain SSO cookies like .apple.com and .google.com; merge with Network.getAllCookies).
    const cookieMap = new Map<string, any>()
    for (const method of ['Storage.getCookies', 'Network.getAllCookies']) {
      try {
        const res = await this.send(method)
        for (const c of (res.cookies ?? [])) {
          if (c && typeof c.name === 'string' && typeof c.domain === 'string') {
            cookieMap.set(`${c.domain}|${c.path || '/'}|${c.name}`, c)
          }
        }
      }
      catch {
        // Fallback to the other CDP domain
      }
    }

    const cookies: StorageStateCookie[] = Array.from(cookieMap.values()).map((c: any) => ({
      name: c.name,
      value: String(c.value ?? ''),
      domain: c.domain,
      path: c.path || '/',
      ...(typeof c.expires === 'number' && c.expires > 0 ? { expires: c.expires } : {}),
      ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
      ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
      ...(c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None' ? { sameSite: c.sameSite } : {}),
    }))

    const origins: StorageStateOrigin[] = []
    const currentStorage = await this.evaluate<{ origin: string, items: Record<string, string> }>(`(() => {
      try {
        if (!window.location.origin || window.location.origin === 'null') return { origin: '', items: {} };
        const items = {};
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k !== null) items[k] = localStorage.getItem(k) ?? '';
        }
        return { origin: window.location.origin, items };
      } catch {
        return { origin: '', items: {} };
      }
    })()`).catch(() => ({ origin: '', items: {} }))

    if (currentStorage.origin && Object.keys(currentStorage.items).length > 0) {
      origins.push({ origin: currentStorage.origin, localStorage: currentStorage.items })
    }

    const state: StorageState = { cookies, origins }
    if (outputPath) {
      const dest = resolve(outputPath)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      chmodSync(dest, 0o600)
    }
    return state
  }

  /**
   * Restore cookies and per-origin localStorage into the current browser session
   * (enables fully headless automation without re-authenticating).
   */
  async importStorageState(stateOrPath: string | StorageState): Promise<void> {
    let state: StorageState
    if (typeof stateOrPath === 'string') {
      const trimmed = stateOrPath.trim()
      const raw = trimmed.startsWith('{') ? trimmed : readFileSync(resolve(trimmed), 'utf8')
      state = JSON.parse(raw) as StorageState
    }
    else {
      state = stateOrPath
    }

    const nowSec = Math.floor(Date.now() / 1000)
    const validCookies = (state.cookies ?? [])
      .filter(c => c.name && c.domain && (!c.expires || c.expires <= 0 || c.expires > nowSec))
      .map(c => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        ...(c.expires && c.expires > 0 ? { expires: c.expires } : {}),
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(c.secure !== undefined ? { secure: c.secure } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      }))

    // Restore cookies individually via Network.setCookie so a single incompatible
    // cookie (e.g. __Host- prefix constraints) never aborts the entire session.
    for (const c of validCookies) {
      const isHostPrefix = c.name.startsWith('__Host-')
      const isSecurePrefix = c.name.startsWith('__Secure-')
      const host = c.domain.replace(/^\./, '')
      const scheme = (c.secure || isHostPrefix || isSecurePrefix) ? 'https' : 'http'
      const params: Record<string, any> = {
        name: c.name,
        value: c.value,
        url: `${scheme}://${host}${c.path || '/'}`,
        path: isHostPrefix ? '/' : (c.path || '/'),
        ...(isHostPrefix ? {} : { domain: c.domain }),
        ...(c.expires && c.expires > 0 ? { expires: c.expires } : {}),
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        secure: isHostPrefix || isSecurePrefix ? true : Boolean(c.secure),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      }
      await this.send('Network.setCookie', params).catch(() => {})
    }

    if (state.origins?.length) {
      const serialized = JSON.stringify(state.origins)
      await this.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          try {
            const entries = ${serialized};
            const match = entries.find((e) => e.origin === window.location.origin);
            if (!match || !match.localStorage) return;
            for (const [k, v] of Object.entries(match.localStorage)) {
              try { localStorage.setItem(k, String(v)); } catch {}
            }
          } catch {}
        })();`,
      })
    }
  }

  /**
   * Wait politely for an interactive user session to be signed in (never bypasses auth/2FA).
   * In headless mode (or when failFast: true), fails immediately with an actionable message
   * instead of blocking for manual login.
   */
  async waitForAuth(options: WaitForAuthOptions): Promise<void> {
    if (options.url) {
      await this.goto(options.url, { waitUntil: 'load' })
    }
    if (await options.isAuthenticated()) {
      return
    }

    const currentUrl = await this.url().catch(() => options.url ?? '')
    const shouldFailFast = options.failFast ?? this.options.headless
    if (shouldFailFast) {
      throw new Error(options.failFastMessage || `Session is not authenticated in headless mode (at ${currentUrl}). Sign in interactively once or pass a fresh storageState.`)
    }

    await options.onAuthRequired?.(currentUrl)

    const timeout = options.timeout ?? 5 * 60_000
    const pollMs = options.pollMs ?? 1500
    const startTime = Date.now()

    while (Date.now() - startTime < timeout) {
      await new Promise(r => setTimeout(r, pollMs))
      if (await options.isAuthenticated().catch(() => false)) {
        return
      }
    }

    throw new Error('Timed out waiting for interactive sign-in to complete')
  }

  /**
   * Execute JavaScript in the page context
   */
  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })

    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || 'Evaluation failed')
    }

    return result.result.value
  }

  /**
   * Scrape a page with JavaScript rendering
   */
  async scrape<T = any>(
    url: string,
    options: PageOptions & {
      extract?: (doc: Document) => T | Promise<T>
    } = {},
  ): Promise<BrowserScrapeResult<T>> {
    try {
      const html = await this.goto(url, options)
      const document = parseHTML(html)

      let data: T | undefined
      if (options.extract) {
        data = await options.extract(document)
      }

      return {
        success: true,
        url,
        html,
        document,
        data,
      }
    }
    catch (error) {
      return {
        success: false,
        url,
        html: '',
        document: parseHTML(''),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Close browser (when attached via cdpUrl, disconnects cleanly without killing the user's browser)
   */
  async close(): Promise<void> {
    for (const [id, pending] of this.pendingMessages) {
      pending.reject(new Error('Browser closed'))
      this.pendingMessages.delete(id)
    }
    this.eventListeners.clear()

    if (this.ws) {
      if (!this.attached) {
        try {
          await this.send('Browser.close')
        }
        catch {
          // Ignore close errors
        }
      }
      this.ws.close()
      this.ws = null
    }

    if (this.process && !this.attached) {
      this.process.kill()
      this.process = null
    }

    if (this.ephemeralProfileDir) {
      try {
        rmSync(this.ephemeralProfileDir, { recursive: true, force: true })
      }
      catch {
        // Ignore cleanup errors
      }
      this.ephemeralProfileDir = null
    }
  }
}

/**
 * Create a browser controller with automatic launch (or attach via cdpUrl)
 */
export async function createBrowser(options?: BrowserOptions): Promise<Browser> {
  const browser = new Browser(options)
  await browser.launch()
  return browser
}

/**
 * Attach to an already-running Chrome/Chromium/Dia CDP debugging endpoint
 */
export async function connectBrowser(cdpUrl: string, options: Omit<BrowserOptions, 'cdpUrl'> = {}): Promise<Browser> {
  return await createBrowser({ ...options, cdpUrl, headless: false })
}

/**
 * Scrape a single page with browser rendering
 */
export async function scrapeBrowser<T = any>(
  url: string,
  options: BrowserOptions & PageOptions & {
    extract?: (doc: Document) => T | Promise<T>
  } = {},
): Promise<BrowserScrapeResult<T>> {
  const browser = await createBrowser(options)
  try {
    return await browser.scrape(url, options)
  }
  finally {
    await browser.close()
  }
}
