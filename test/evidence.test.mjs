// Phase 5: evidence quality for two checks whose confidence must not be inflated by generic or navigation text.
//   agents      -> confidence comes from named people in the page content, never from repeated "Estate Agent" wording
//   newPatient  -> wording found only in menus is low confidence at most; page prose earns medium/high
// Confidence is a label only: status and points are unaffected. Local fixture servers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { analyzeSite } from '../app/analysis.mjs';
import { proseMention, mainContentText } from '../app/checks/helpers.mjs';

const para = (s) => `<p>${s.repeat(Math.ceil(450 / s.length))}</p>`;
const page = (body) => `<!doctype html><html><head><title>Fixture</title><meta name="viewport" content="width=device-width"></head><body>${body}<footer>&copy; 2026 Fixture Co</footer></body></html>`;

async function withSite(t, routes) {
  const srv = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow:'); }
    const body = routes[p];
    if (body === undefined) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('nope'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return `http://127.0.0.1:${srv.address().port}/`;
}
const run = (url, niche) => analyzeSite(url, { niches: [niche], crawlDelayMs: 0 });

const agents = async (t, teamPage) => {
  const url = await withSite(t, { '/': page(`${para('Estate agents in Manchester. ')}<a href="/estate-agents/">Contact</a>`), '/estate-agents/': page(teamPage) });
  return (await run(url, 'real_estate')).nicheChecks.real_estate.agents;
};
const newPatient = async (t, home, extra = {}) => {
  const url = await withSite(t, { '/': page(home), ...extra });
  return (await run(url, 'dental')).nicheChecks.dental.newPatient;
};

// ---------------- agents ----------------

test('agents: a branch page full of generic "Estate Agent" text (Peter Anthony) is low confidence and says no named people were found', async (t) => {
  // Mirrors /estate-agents/ on peteranthony.co.uk: a branch finder whose navigation, listings and footer repeat "Estate Agent".
  const branch = '<nav><a href="/">Estate Agents</a> <a href="/lettings">Letting Agents</a> <a href="/sellers">Estate Agent Services</a></nav>'
    + '<h1>Contact Us</h1><p>We offer everything you need in an Estate Agent, including Sales, Lettings and Property Management across the city.</p>'
    + Array.from({ length: 12 }, () => '<h3>Estate Agents in Manchester</h3><p>Your local Estate Agent and Letting Agent branch, open six days a week.</p>').join('')
    + '<footer>Estate Agent Manchester | Estate Agent Salford | Estate Agent Stockport</footer>';
  const a = await agents(t, branch);
  assert.equal(a.status, 'pass'); assert.equal(a.confidence, 'low');
  assert.match(a.evidence, /0 named profile\(s\)/); assert.match(a.evidence, /may not be a team page/);
});

test('agents: repeated generic role text in the body, navigation or footer never reaches medium or high', async (t) => {
  const body = Array.from({ length: 40 }, () => '<p>Our estate agent team and real estate agent network.</p>').join('');
  assert.equal((await agents(t, `<h1>Estate Agent</h1>${body}`)).confidence, 'low');
  const navOnly = '<nav><a href="/b">Our Brokers</a> <a href="/t">Senior Directors</a> <a href="/p">Associates</a> <a href="/m">Managers</a></nav>'
    + `<h1>Branch information</h1>${para('Opening hours and parking details for our branch. ')}<footer>Realtor Broker Associate Director</footer>`;
  const a = await agents(t, navOnly);
  assert.equal(a.confidence, 'low'); assert.match(a.evidence, /0 named profile/);
});

test('agents: named profiles raise confidence (one named person is medium; several named staff with roles are high)', async (t) => {
  const one = `<h1>Meet the team</h1><h3>Maria Lopez</h3><p>Maria is our senior negotiator.</p>${para('Contact the branch for opening hours. ')}`;
  const a1 = await agents(t, one);
  assert.equal(a1.confidence, 'medium'); assert.match(a1.evidence, /1 named profile/);
  const many = '<h1>Our people</h1>' + ['Maria Lopez', 'James Carter', 'Priya Shah'].map((n) => `<h3>${n}</h3><p>Licensed broker and valuer, with fifteen years in the industry.</p>`).join('');
  const a3 = await agents(t, many);
  assert.equal(a3.confidence, 'high'); assert.match(a3.evidence, /3 named profile/);
  const generic = '<h3>Contact Us</h3><h3>Our Branches</h3><h3>Request Valuation</h3><h3>Estate Agents</h3><p>Broker and director team information for you.</p>' + para('Find your nearest branch here. ');
  assert.equal((await agents(t, generic)).confidence, 'low'); // two capitalised words in a heading are not automatically a person
});

test('agents: confidence is a label only; the status stays "pass" at every level', async (t) => {
  const low = await agents(t, `<h1>Branch</h1><p>Our estate agent and broker.</p>${para('Branch details. ')}`);
  const high = await agents(t, '<h1>Team</h1>' + ['Maria Lopez', 'James Carter', 'Priya Shah'].map((n) => `<h3>${n}</h3><p>Licensed broker and agent.</p>`).join('') + para('Visit the branch to meet the people who will look after you. '));
  assert.equal(low.status, 'pass'); assert.equal(high.status, 'pass');
  assert.notEqual(low.confidence, high.confidence);
});

// ---------------- new patient ----------------

test('new patient: wording that appears only in navigation or menus is low confidence at most', async (t) => {
  const a = await newPatient(t, `${para('Dental practice. ')}<a href="/welcome">Welcome</a>`, {
    '/welcome': page(`<nav><a href="/new-patients">New Patients</a> <a href="/fees">Fees</a></nav><h1>Parking</h1>${para('There is free parking behind the building and a bus stop outside. ')}`),
  });
  assert.equal(a.status, 'pass'); assert.equal(a.confidence, 'low'); assert.match(a.evidence, /only in navigation or menus/);
  // a menu built from <div>s (no <nav> tag) is recognised by its run of Title Case labels
  const divMenu = await newPatient(t, `${para('Dental practice. ')}<a href="/welcome">Welcome</a>`, {
    '/welcome': page(`<div class="menu">Home Our Practice Meet Our Team New Patients Treatments Fees Contact Us</div>${para('Opening hours are nine to five on weekdays and by appointment at weekends. ')}`),
  });
  assert.equal(divMenu.confidence, 'low');
});

test('new patient: substantive page content about registering or a first appointment is medium; explicit new-patient prose is high', async (t) => {
  const reg = await newPatient(t, `${para('Dental practice. ')}<a href="/register">Register</a>`, {
    '/register': page(`<h1>Register</h1>${para('To register as a private patient with the practice, please complete the registration form and bring photo identification. ')}`),
  });
  assert.equal(reg.status, 'pass'); assert.equal(reg.confidence, 'medium');
  const first = await newPatient(t, `${para('Dental practice. ')}<a href="/first-appointment">Your first appointment</a>`, {
    '/first-appointment': page(`<h1>Your first appointment</h1>${para('At your first appointment we will review your medical history, take any X-rays needed and discuss a plan. ')}`),
  });
  assert.equal(first.confidence, 'medium');
  const explicit = await newPatient(t, `${para('Dental practice. ')}<a href="/new-patients">New Patients</a>`, {
    '/new-patients': page(`<h1>New patients</h1>${para('We are always pleased to welcome new patients to the practice. ')}`),
  });
  assert.equal(explicit.confidence, 'high');
});

test('new patient: when both the menu and the page mention it, the evidence quotes the page prose', async (t) => {
  const a = await newPatient(t, `${para('Dental practice. ')}<a href="/new-patients">New Patients</a>`, {
    '/new-patients': page(`<nav><a href="/x">New Patients</a></nav><h1>Joining us</h1>${para('We are always pleased to welcome new patients to the practice. ')}`),
  });
  assert.equal(a.confidence, 'high'); assert.match(a.evidence, /welcome new patients to the practice/);
});

test('helpers: mainContentText drops nav/header/footer/aside; proseMention ignores Title Case menu runs', () => {
  assert.doesNotMatch(mainContentText('<nav>New Patients</nav><header>Menu</header><main><p>Hello there</p></main><footer>Foot</footer>'), /New Patients|Menu|Foot/);
  assert.equal(proseMention('Home Our Practice Meet Our Team New Patients Treatments Fees Contact Us Blog', /new patients/i), null);
  assert.match(proseMention('We are always pleased to welcome new patients to the practice and look forward to meeting you.', /new patients/i), /welcome new patients/);
});
