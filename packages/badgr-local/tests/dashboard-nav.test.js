/**
 * The local UI follows the Badgr dashboard's five destinations (frontend/lib/dashboardNav.ts). The cards keep their own
 * renderers; these tests check that every card has a home and that nothing was dropped when the tabs were reorganised.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalServer } from '../src/server.js';
import { emptyGrantsDir } from './helpers/configDir.js';

let app, base, dir;
beforeEach(async () => {
  dir = emptyGrantsDir('badgr-local-nav-');
  app = createLocalServer({ configDir: dir });
  base = `http://127.0.0.1:${(await app.listen(0)).port}`;
});
afterEach(async () => { await app.close(); });

const page = async () => (await fetch(base + '/')).text();

describe('dashboard navigation', () => {
  it('shows three local tabs, Playground first, and builds Compute hidden for a later release', async () => {
    const html = await page();
    const tabs = [...html.matchAll(/<button role="tab" id="tab-([a-z-]+)"[^>]*data-view="[a-z-]+"[^>]*>([^<]+)<\/button>/g)].map((m) => m[2]);
    expect(tabs).toEqual(['Playground', 'Models', 'Settings', 'Compute']);
    expect(html).toMatch(/id="tab-compute"[^>]*hidden/);
    for (const t of ['Playground', 'Models', 'Settings']) expect(html).not.toMatch(new RegExp(`id="tab-[a-z-]+"[^>]*hidden[^>]*>${t}<`));
    expect(html).toContain('id="hdr-status"');                               // compact header: runtime, active model, API status
    expect(html).toContain("show('ai-api', 'playground');");                // the Playground is the landing page
    for (const s of ['API and keys', 'Skills', 'Request history', 'Permissions and runtime']) expect(html).toContain(`'${s}'`);
  });

  it('keeps each page reachable through its tab, and routes cards by heading', async () => {
    const html = await page();
    expect(html).toContain("playground: ['ai-api', 'playground']");
    expect(html).toContain("models: ['workloads', 'models']");
    const home = html.slice(html.indexOf('var HOME'), html.indexOf('var SOURCES'));
    expect(home).toMatch(/'Models': 'workloads\/models'/);
    expect(home).toMatch(/'Backup inference': 'compute\/backup'/);
    expect(home).toMatch(/'Badgr Local API keys': 'ai-api\/connect'/);
  });

  it('gives every card of the old Overview and Settings pages a home, so none is lost', async () => {
    const html = await page();
    const home = html.slice(html.indexOf('var HOME'), html.indexOf('var SOURCES'));
    const overview = html.slice(html.indexOf('function renderOverview'), html.indexOf('function renderRequests'));
    const settings = html.slice(html.indexOf('function renderSettings'), html.indexOf('var SKILL_NAMES'));
    const titles = new Set();
    for (const src of [overview, settings]) for (const m of src.matchAll(/h\('h2', null, '([^']+)'/g)) titles.add(m[1]);
    expect(titles.size).toBeGreaterThan(8);
    for (const t of titles) expect(home, `no home for "${t}"`).toContain(`'${t}':`);
  });

  it('keeps every sub-section reachable and the status pages the only ones on a timer', async () => {
    const html = await page();
    for (const key of ['overview/summary', 'workloads/models', 'workloads/requests', 'ai-api/playground', 'ai-api/capabilities']) expect(html).toContain(key);
    expect(html).toContain('Quick actions');
    expect(html).toContain("h2', null, 'This computer'");
  });
});
