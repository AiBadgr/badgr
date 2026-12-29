/**
 * Badgr Local is three screens (AI API, Benchmark, Compute) with Settings in a dialog; docs/badgr-local.md, "Screens".
 * These tests keep it that way: no new page or secondary navigation, every card has a home, every old address still works.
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
  it('has exactly three screens, a settings button and no secondary navigation', async () => {
    const html = await page();
    const tabs = [...html.matchAll(/<button role="tab" id="tab-([a-z-]+)"[^>]*data-view="[a-z-]+"[^>]*>([^<]+)</g)].map((m) => m[2]);
    expect(tabs).toEqual(['AI API', 'Benchmark', 'Compute']);
    expect(html).toContain("var SCREENS = ['ai-api', 'benchmark', 'compute'];");
    expect(html).toContain('id="open-settings" aria-label="Settings"');
    expect(html).toContain('<dialog id="settings-dialog"');
    for (const gone of ['id="subnav"', 'function homeCard', 'function destinations', "id: 'overview-foot'"]) expect(html).not.toContain(gone);
    expect(html).toContain("show(at[0] || 'ai-api', at[1]);");                  // AI API opens by default
  });

  it('keeps every old address, and supporting functions are sections of a screen', async () => {
    const html = await page();
    const routes = html.slice(html.indexOf('var ROUTES'), html.indexOf("// The server's defaults"));
    for (const key of ['overview', 'ai-api/playground', 'ai-api/connect', 'ai-api/capabilities', 'workloads/models', 'workloads/requests', 'benchmark', 'compute/computer', 'compute/backup', 'compute/gpu', 'settings/privacy', 'settings/advanced']) expect(routes).toMatch(new RegExp(`'?${key.replace('/', '\\/')}'?: \\[`));
    const sections = html.slice(html.indexOf('var SECTIONS'), html.indexOf('var SETTINGS'));
    for (const id of ['chat', 'connect', 'api', 'models', 'tools', 'usage', 'keys', 'bench', 'computer', 'performance', 'hardware', 'devices', 'use', 'backup', 'gpu', 'earn']) expect(sections).toContain(`id: '${id}'`);
    const home = html.slice(html.indexOf('var HOME'), html.indexOf('function placeNodes'));
    expect(home).toMatch(/'Models': 'workloads\/models'/);
    expect(home).toMatch(/'Backup inference': 'compute\/backup'/);
    expect(home).toMatch(/'Badgr Local API keys': 'ai-api\/connect'/);
  });

  it('gives every card of the old Overview and Settings pages a home, so none is lost', async () => {
    const html = await page();
    const home = html.slice(html.indexOf('var HOME'), html.indexOf('function placeNodes'));
    const overview = html.slice(html.indexOf('function renderOverview'), html.indexOf('function renderRequests'));
    const settings = html.slice(html.indexOf('function renderSettings'), html.indexOf('var SKILL_NAMES'));
    const titles = new Set();
    for (const src of [overview, settings]) for (const m of src.matchAll(/h\('h2', null, '([^']+)'/g)) titles.add(m[1]);
    expect(titles.size).toBeGreaterThan(8);
    for (const t of titles) expect(home, `no home for "${t}"`).toContain(`'${t}':`);
  });

  it('builds the Models and Tools sections and the Settings dialog, with technical options closed by default', async () => {
    const html = await page();
    const models = html.slice(html.indexOf('function renderModels'), html.indexOf('function renderSettingsHome'));
    for (const t of ['Browse models', 'Current model', 'Downloaded models', 'Recommended for your computer', "'Start'", "'Stop'", "'Manage'", "'Download'"]) expect(models).toContain(t);
    const skills = html.slice(html.indexOf('function renderSkills'), html.indexOf('var skillsAdvancedOpen'));
    for (const t of ['Automatic tool selection', 'Let Badgr decide which tools to use.', 'Badgr uses available tools automatically when needed.', 'Web search', 'Read web pages', 'Files and notes', 'Calculator', 'Code', 'Images', 'Speech', 'Needs setup', 'Individual tools and permissions', 'Installed extensions', 'No extensions installed.', 'Hosted tools and community extensions', 'Hosted tools', 'Community extensions', 'Advanced settings']) expect(skills).toContain(t);
    // the address and text boxes sit inside the closed Advanced settings disclosure, never in the default page
    expect(skills.slice(0, skills.indexOf('var adv = [builtinCard'))).not.toContain('SearXNG address');
    const settings = html.slice(html.indexOf('function renderSettingsHome'), html.indexOf('// Navigation follows'));
    for (const t of ['Runtime & permissions', 'Tool permissions', 'Hosted fallback', 'Paid cloud compute']) expect(settings).toContain(t);
    for (const t of ['API & connections', 'Request history']) expect(settings).not.toContain(t);   // those are in AI API
  });

  it('does not overclaim: tools follow the model policy, search status needs a real reading, and a failed setup still allows manual choice', async () => {
    const html = await page();
    expect(html).toContain("Tools: Off for this model");                     // a model measured as unreliable at choosing tools gets no automatic skills
    expect(html).toContain("ts.level === 'not_recommended'");
    expect(html).toContain("if (!d.search) return pill('Unavailable', 'neutral');");   // an unreadable health check is never shown as Ready
    const models = html.slice(html.indexOf('function renderModels'), html.indexOf('function renderSettingsHome'));
    expect(models).toContain("if (setupActive(d)) return [h('p'");              // only a running setup replaces the section, a failed one does not
    expect(models).toContain("id: 'setup-failed'");
    expect(models).toContain("'Speed: ' + unavailable");
  });

  it('offers connecting an app once, on AI API, with the real address and a one-time key', async () => {
    const html = await page();
    const connect = html.slice(html.indexOf('var guide = null'), html.indexOf('// ---- Benchmark'));
    for (const t of ['Connect your applications', 'OpenCode', 'Cline', 'OpenClaw', 'Open WebUI', 'Your own app', 'Other compatible apps']) expect(connect).toContain(t);
    expect(connect).toContain('g.baseUrl');                                    // the address the gateway is really on, never a fixed example
    expect(connect).not.toContain('11435');
    expect(connect).toContain('shown once and cannot be shown again');
    expect(connect).toContain('container or on another computer');
    expect(connect).toContain('has not tested');                               // a guide, not a verified integration
    expect(connect).not.toMatch(/'(Install|Open app|Launch)'/);                // Badgr Local does not install or start these apps
    expect(html.match(/id: 'connect-apps'/g)).toHaveLength(1);                // one set of app buttons
    for (const gone of ["id: 'connect-api'", "id: 'connect-app'", "'Local API'", 'Performance: hardware right now', "id: 'play-foot'"]) expect(html).not.toContain(gone);
  });

  it('keeps the three screens when the first load fails, and offers a retry', async () => {
    const html = await page();
    expect(html).toContain('var FEATURES = { localInference: true');
    expect(html).toContain("class: 'act load-retry'");
  });
});
