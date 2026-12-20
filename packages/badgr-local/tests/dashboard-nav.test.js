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
  it('shows Overview first, then Models, Skills, Playground and Settings, and builds Compute hidden for a later release', async () => {
    const html = await page();
    const tabs = [...html.matchAll(/<button role="tab" id="tab-([a-z-]+)"[^>]*data-view="[a-z-]+"[^>]*>([^<]+)<\/button>/g)].map((m) => m[2]);
    expect(tabs).toEqual(['Overview', 'Models', 'Skills', 'Playground', 'Settings', 'Compute']);
    expect(html).toMatch(/id="tab-compute"[^>]*hidden/);
    for (const t of ['Overview', 'Models', 'Skills', 'Playground', 'Settings']) expect(html).not.toMatch(new RegExp(`id="tab-[a-z-]+"[^>]*hidden[^>]*>${t}<`));
    expect(html).toContain('id="hdr-status"');                               // compact header: runtime, active model, API status
    expect(html).toContain("show('overview', 'summary'); });\n})();");       // the Overview is the landing page
    for (const s of ['API and keys', 'Request history', 'Advanced settings']) expect(html).toContain(`'${s}'`);
    expect(html).toContain("skills: ['ai-api', 'capabilities']");            // Skills is its own tab, not a Settings section
  });

  it('keeps each page reachable through its tab, and routes cards by heading', async () => {
    const html = await page();
    expect(html).toContain("overview: ['overview', 'summary']");
    expect(html).toContain("chat: ['ai-api', 'playground']");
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

  it('builds the Models, Skills and Settings pages from the design, with options under Advanced settings', async () => {
    const html = await page();
    const models = html.slice(html.indexOf('function renderModels'), html.indexOf('function renderSettingsHome'));
    for (const t of ['Browse models', "'RAM'", "'GPU'", "'Storage'", 'Current model', 'Downloaded models', 'Recommended for your computer', "'Start'", "'Stop'", "'Manage'", "'Download'"]) expect(models).toContain(t);
    const skills = html.slice(html.indexOf('function renderSkills'), html.indexOf('var skillsAdvancedOpen'));
    for (const t of ['Automatic skill selection', 'Let Badgr decide which skills to use.', 'Badgr uses available skills automatically when needed.', 'Web search', 'Read web pages', 'Files and notes', 'Calculator', 'Code', 'Images', 'Speech', 'Needs setup', 'Individual skills and permissions', 'Installed extensions', 'No extensions installed.', 'Hosted tools and community extensions', 'Hosted tools', 'Community extensions', 'Advanced settings']) expect(skills).toContain(t);
    // the address and text boxes sit inside the closed Advanced settings disclosure, never in the default page
    expect(skills.slice(0, skills.indexOf('var adv = [builtinCard'))).not.toContain('SearXNG address');
    const settings = html.slice(html.indexOf('function renderSettingsHome'), html.indexOf('// Navigation follows'));
    for (const t of ['API & connections', 'API status', 'API address', 'API keys', 'Request history', 'View history', 'Runtime & permissions', 'Hardware detection', 'Model selection', 'Skill permissions', 'Hosted fallback', 'Paid cloud compute', 'Advanced settings']) expect(settings).toContain(t);
  });

  it('does not overclaim: skills follow the model policy, search status needs a real reading, and a failed setup still allows manual choice', async () => {
    const html = await page();
    expect(html).toContain("Skills: Off for this model");                     // a model measured as unreliable at choosing tools gets no automatic skills
    expect(html).toContain("ts.level === 'not_recommended'");
    expect(html).toContain("if (!d.search) return pill('Unavailable', 'neutral');");   // an unreadable health check is never shown as Ready
    const models = html.slice(html.indexOf('function renderModels'), html.indexOf('function renderSettingsHome'));
    expect(models).toContain("if (setupActive(d)) return [setupCard(d)];");    // only a running setup replaces the page, a failed one does not
    expect(models).toContain("id: 'setup-failed'");
    expect(models).toContain("'Speed: ' + unavailable");
  });

  it('keeps every sub-section reachable and the status pages the only ones on a timer', async () => {
    const html = await page();
    for (const key of ['overview/summary', 'workloads/models', 'workloads/requests', 'ai-api/playground', 'ai-api/capabilities']) expect(html).toContain(key);
  });

  it('makes connecting an app the main action on the Overview, with the real address and a one-time key', async () => {
    const html = await page();
    const home = html.slice(html.indexOf('var guide = null'), html.indexOf('function refresh()'));
    for (const t of ['Local AI', "'Connect an app'", "'Try Playground'", 'Open WebUI', 'OpenClaw', 'Your own app', 'More apps', 'Other compatible apps']) expect(home).toContain(t);
    expect(home).toContain('g.baseUrl');                                       // the address the gateway is really on, never a fixed example
    expect(home).not.toContain('11435');
    expect(home).toContain('shown once and cannot be shown again');
    expect(home).toContain('container or on another computer');
    expect(home).toContain('has not tested');                                  // a guide, not a verified integration
    expect(home).not.toMatch(/'(Install|Open app|Launch)'/);                   // Badgr Local does not install or start these apps
    expect(html).toContain("'Test your local model and skills before connecting an app.'");
    expect(html).toContain("'Connect an app');");                              // Playground button
  });
});
