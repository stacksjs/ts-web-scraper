import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectBrowser, createBrowser } from '../src/browser'

const HTML = `<!doctype html>
<html>
<head><title>Store Console Mock</title></head>
<body>
  <h1>Create New App</h1>
  <form id="app-form">
    <label for="app-name">App Name</label>
    <input id="app-name" name="name" type="text" placeholder="Enter app name" />

    <label for="bundle-id">Bundle ID</label>
    <select id="bundle-id">
      <option value="">Choose...</option>
      <option value="com.stacksjs.vpn">com.stacksjs.vpn</option>
      <option value="com.stacksjs.remote-desk">com.stacksjs.remote-desk</option>
    </select>

    <div role="combobox" aria-label="Primary Language" id="lang-combo" tabindex="0">Select language</div>
    <div id="lang-menu" style="display:none">
      <div role="option" data-val="en-US">English (U.S.)</div>
      <div role="option" data-val="de-DE">German</div>
    </div>

    <label>
      <input id="agree-terms" type="checkbox" />
      Accept developer agreement
    </label>

    <div id="shadow-host"></div>

    <button id="download-key" type="button">Create JSON Key</button>
    <div id="status"></div>
  </form>

  <script>
    const combo = document.getElementById('lang-combo');
    const menu = document.getElementById('lang-menu');
    combo.addEventListener('click', () => { menu.style.display = 'block'; });
    menu.querySelectorAll('[role="option"]').forEach((opt) => {
      opt.addEventListener('click', () => {
        combo.textContent = opt.textContent;
        combo.dataset.selected = opt.dataset.val;
        menu.style.display = 'none';
      });
    });

    const host = document.getElementById('shadow-host');
    const shadow = host.attachShadow({ mode: 'open' });
    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.textContent = 'Create App';
    submitBtn.addEventListener('click', () => {
      const payload = {
        name: document.getElementById('app-name').value,
        bundleId: document.getElementById('bundle-id').value,
        lang: combo.dataset.selected || '',
        agreed: document.getElementById('agree-terms').checked,
      };
      sessionStorage.setItem('createdApp', JSON.stringify(payload));
      window.location.href = '/apps/6842707625?name=' + encodeURIComponent(payload.name) + '&bundle=' + encodeURIComponent(payload.bundleId);
    });
    shadow.appendChild(submitBtn);

    document.getElementById('download-key').addEventListener('click', () => {
      const json = JSON.stringify({ type: 'service_account', client_email: 'pantry@stacksjs-publishing.iam.gserviceaccount.com' });
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'stacksjs-publishing-test.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 500);
    });
  </script>
</body>
</html>`

let server: ReturnType<typeof Bun.serve>
let baseUrl = ''
let tempDir = ''

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ts-web-scraper-browser-test-'))
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.startsWith('/apps/')) {
        const id = url.pathname.split('/')[2]
        return new Response(`<!doctype html><html><body><h1>App ${id} Ready</h1><p>${url.searchParams.get('name')} (${url.searchParams.get('bundle')})</p></body></html>`, {
          headers: { 'Content-Type': 'text/html' },
        })
      }
      return new Response(HTML, { headers: { 'Content-Type': 'text/html' } })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server?.stop()
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

describe('Browser interactive CDP automation', () => {
  it('fills forms, selects native & ARIA options, clicks inside Shadow DOM, captures blob downloads, and takes screenshots', async () => {
    const downloadDir = join(tempDir, 'downloads')
    const shotPath = join(tempDir, 'screen.png')
    const browser = await createBrowser({ headless: true, downloadDir, timeout: 20000 })

    try {
      await browser.goto(baseUrl, { waitForSelector: '#app-name' })
      expect(await browser.title()).toBe('Store Console Mock')

      await browser.fill({ label: 'App Name' }, 'Remote Desk by Stacks')
      await browser.select({ label: 'Bundle ID' }, 'com.stacksjs.remote-desk')
      await browser.select({ role: 'combobox', label: 'Primary Language' }, 'English (U.S.)')
      await browser.check({ label: 'Accept developer agreement' }, true)

      // Test blob: download capture (identical to GCP Console JSON key download)
      const download = await browser.waitForDownload(async () => {
        await browser.click({ role: 'button', text: 'Create JSON Key' })
      }, { timeout: 10000 })

      expect(existsSync(download.path)).toBe(true)
      expect(download.size).toBeGreaterThan(20)
      const keyData = JSON.parse(readFileSync(download.path, 'utf8'))
      expect(keyData.type).toBe('service_account')
      expect(keyData.client_email).toBe('pantry@stacksjs-publishing.iam.gserviceaccount.com')

      // Capture screenshot
      const png = await browser.screenshot(shotPath)
      expect(png.length).toBeGreaterThan(1000)
      expect(existsSync(shotPath)).toBe(true)

      // Click submit button inside open Shadow DOM and wait for redirect URL + text
      await browser.click({ role: 'button', text: 'Create App' })
      const nextUrl = await browser.waitForUrl(/\/apps\/6842707625/, { timeout: 10000 })
      expect(nextUrl).toContain('com.stacksjs.remote-desk')
      await browser.waitForText('App 6842707625 Ready', { timeout: 10000 })

      // Verify attach via connectBrowser works and close() does not kill the host browser
      const targets = await browser.listTargets()
      const pageTarget = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
      expect(pageTarget?.webSocketDebuggerUrl).toBeTruthy()
      const attached = await connectBrowser(pageTarget!.webSocketDebuggerUrl!)
      expect(await attached.url()).toContain('/apps/6842707625')
      await attached.close()
      // Original browser is still alive after attached.close()
      expect(await browser.url()).toContain('/apps/6842707625')
    }
    finally {
      await browser.close()
    }
  }, 30000)
})
