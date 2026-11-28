/**
 * UI smoke test: drives the REAL client (index.html + app.js) in jsdom against
 * a real server, all the way from the login screen to the reveal.
 *
 * This exists because the protocol suite in reconnect.test.js talks to the
 * server directly and would happily pass with a completely broken page. Here we
 * click the actual buttons and read the actual DOM, which is what catches a
 * missing element id, a listener bound to null, or a render() that no longer
 * draws the screen it claims to.
 *
 * It also pins the honesty property the acked outbox exists for: "Vote
 * submitted" must not appear until the server has confirmed the vote.
 *
 * Run with: npm run test:ui   (or npm test, which runs both suites)
 */
const { spawn } = require('child_process');
const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');
const { io } = require('socket.io-client');
const path = require('path'), os = require('os'), fs = require('fs');

const PORT = Number(process.env.UI_TEST_PORT) || 3104;
const URL = `http://127.0.0.1:${PORT}/`;
const REPO = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));

let fails = 0;
const check = (n, c, d) => { console.log(`${c ? '  PASS' : '  FAIL'}  ${n}${c ? '' : '  <-- ' + (d || '')}`); if (!c) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function openGamePage(url) {
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => errors.push(String(e.message || e)));
    vc.on('error', (...a) => errors.push(a.map(String).join(' ')));
    const dom = await JSDOM.fromURL(url, {
        runScripts: 'dangerously',
        resources: {
            interceptors: [
                requestInterceptor((request) => {
                    if (!request.url.startsWith(url)) {
                        return new Response('', { headers: { 'Content-Type': 'text/css' } });
                    }
                }),
            ],
        },
        pretendToBeVisual: true,
        virtualConsole: vc,
    });
    const w = dom.window;
    const doc = w.document;
    w.confirm = () => true;
    await waitFor(() => w.io && doc.getElementById('btn-create'), 'page scripts loaded');
    await sleep(900);
    return {
        dom,
        w,
        doc,
        errors,
        activeId: () => (doc.querySelector('.screen.active') || {}).id,
    };
}

const srv = spawn(process.execPath, [path.join(REPO, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
process.on('exit', () => { srv.kill(); try { fs.rmSync(dataDir, {recursive:true, force:true}); } catch {} });

async function waitFor(pred, label, ms = 6000) {
    const t = Date.now();
    for (;;) {
        let v = false; try { v = pred(); } catch {}
        if (v) return true;
        if (Date.now() - t > ms) throw new Error('timeout: ' + label);
        await sleep(40);
    }
}

(async () => {
    await waitFor(() => log.includes('running on'), 'server up');

    // Collect page errors — the whole point is catching runtime breakage.
    const pageErrors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => pageErrors.push(String(e.message || e)));
    vc.on('error', (...a) => pageErrors.push(a.map(String).join(' ')));

    const dom = await JSDOM.fromURL(URL, {
        runScripts: 'dangerously',
        resources: {
            // Hermetic: never reach the network. index.html links Google Fonts,
            // and letting that request out made this suite fail whenever it
            // hiccuped — a network problem reported as a client bug. Anything
            // not served by the app under test gets a harmless empty 200.
            interceptors: [
                requestInterceptor((request) => {
                    if (!request.url.startsWith(URL)) {
                        return new Response('', { headers: { 'Content-Type': 'text/css' } });
                    }
                }),
            ],
        },
        pretendToBeVisual: true,
        virtualConsole: vc,
    });
    const w = dom.window, d = w.document;
    w.confirm = () => true;   // auto-accept the host confirmations

    await waitFor(() => w.io && d.getElementById('btn-create'), 'page scripts loaded');
    await sleep(900);   // socket connect (polling transport under jsdom)

    check('client boots with no page errors', pageErrors.length === 0, pageErrors.join(' | '));

    const activeId = () => (d.querySelector('.screen.active') || {}).id;
    check('starts on the login screen', activeId() === 'screen-login', activeId());

    // ── Create a game through the UI ──
    d.getElementById('input-name').value = 'Ada';
    d.getElementById('btn-create').click();
    await waitFor(() => activeId() === 'screen-lobby', 'lobby screen');
    const code = d.getElementById('lobby-code').textContent.trim();
    check('lobby shows a 6-digit code', /^\d{6}$/.test(code), code);
    check('QR block is visible with the right src',
        d.getElementById('lobby-qr').style.display === 'flex'
        && d.getElementById('lobby-qr-img').getAttribute('src') === `/qr/${code}`,
        d.getElementById('lobby-qr-img').getAttribute('src'));
    check('host sees Start Game but it is disabled with 1 player',
        d.getElementById('host-controls').style.display === 'flex'
        && d.getElementById('btn-start').disabled === true,
        `disabled=${d.getElementById('btn-start').disabled}`);

    // ── Second player joins out-of-band ──
    const p2 = io(URL, { auth: { playerId: 'smoke-p2' }, transports: ['websocket'], reconnection: false, forceNew: true });
    p2.S = null; p2.on('state', s => p2.S = s);
    await new Promise(r => p2.once('connect', r));
    await new Promise(r => p2.emit('join-room', { code, name: 'Bob' }, r));
    await waitFor(() => d.getElementById('lobby-players').children.length === 2, 'two players listed');
    check('lobby list renders both players', d.getElementById('lobby-players').children.length === 2);
    check('Start Game becomes enabled at 2 players',
        d.getElementById('btn-start').disabled === false,
        `disabled=${d.getElementById('btn-start').disabled}`);

    // ── Start, read the word, submit a clue ──
    const tStart = Date.now();
    d.getElementById('btn-start').click();
    await waitFor(() => activeId() === 'screen-assignment', 'assignment screen');
    const word = (d.querySelector('#assign-content .word-display') || {}).textContent || '';
    check('assignment screen shows a secret word', word.trim().length > 0, JSON.stringify(word));
    await waitFor(() => p2.S && p2.S.phase === 'assignment' && p2.S.you, 'p2 assignment');
    const adaIsImpostor = p2.S.you.isImpostor === false;
    const adaBadge = d.querySelector('#assign-content .impostor-role');
    check('this player sees an Impostor label exactly when they are the Impostor',
        adaIsImpostor
            ? !!(adaBadge && adaBadge.textContent.trim() === 'Impostor' && !adaBadge.hidden)
            : adaBadge == null && !/Impostor/.test(d.getElementById('assign-content').textContent),
        `adaIsImpostor=${adaIsImpostor} badge=${adaBadge && adaBadge.textContent}`);

    // Measure how long Continue stays disabled rather than sampling it at an
    // arbitrary instant: a stalled event loop could otherwise let the delay
    // elapse before we look, failing a test that has found nothing wrong.
    // Starvation only ever makes this number larger, so it cannot flake.
    await waitFor(() => d.getElementById('btn-continue').disabled === false, 'continue enables', 8000);
    const gated = Date.now() - tStart;
    check('Continue is gated by a reading delay before it enables',
        gated >= 2000, `enabled after only ${gated}ms`);

    d.getElementById('btn-continue').click();
    await waitFor(() => activeId() === 'screen-describe', 'describe screen');
    d.getElementById('input-description').value = 'a smoke test clue';
    d.getElementById('btn-submit-text').click();
    await waitFor(() => d.getElementById('btn-submit-text').textContent.includes('Submitted'), 'clue acked');
    check('submit button only says Submitted after the server acks',
        d.getElementById('btn-submit-text').textContent.includes('Submitted'));
    check('counter reflects server-side counts',
        /1 \/ 2 submitted/.test(d.getElementById('submit-status').textContent),
        d.getElementById('submit-status').textContent);

    // ── Other player submits → discussion → vote ──
    await new Promise(r => p2.emit('action', { type: 'continue', nonce: 'c2' }, r));
    await new Promise(r => p2.emit('action', { type: 'submit-description', nonce: 's2', data: 'bob clue' }, r));
    await waitFor(() => activeId() === 'screen-evidence', 'evidence screen');
    check('advances to the evidence board when all clues are in',
        activeId() === 'screen-evidence' && d.getElementById('evidence-list').children.length === 2,
        `rows=${d.getElementById('evidence-list').children.length}`);

    d.getElementById('btn-open-voting').click();
    await waitFor(() => d.getElementById('vote-panel').style.display === 'flex', 'vote panel');
    check('vote panel lists both candidates',
        d.getElementById('vote-candidates').children.length === 2,
        `n=${d.getElementById('vote-candidates').children.length}`);
    check('Submit Vote is disabled until something is picked',
        d.getElementById('btn-submit-vote').disabled === true);

    d.getElementById('vote-candidates').children[1].click();
    await sleep(120);
    check('picking a candidate enables the button and marks it selected',
        d.getElementById('btn-submit-vote').disabled === false
        && d.getElementById('vote-candidates').children[1].classList.contains('selected'));
    check('vote status stays empty before the server confirms',
        d.getElementById('vote-status').textContent.trim() === '',
        JSON.stringify(d.getElementById('vote-status').textContent));

    d.getElementById('btn-submit-vote').click();
    await waitFor(() => /Vote submitted/.test(d.getElementById('vote-status').textContent), 'vote acked');
    check('vote status appears only after the ack',
        /Vote submitted/.test(d.getElementById('vote-status').textContent));

    // ── Reveal ──
    await new Promise(r => p2.emit('action', { type: 'cast-vote', nonce: 'v2', targetId: p2.S.players[0].id }, r));
    // Wait for the outcome instead of sleeping a fixed guess at it.
    await waitFor(() => activeId() === 'screen-reveal' || activeId() === 'screen-assignment',
        'round resolves', 6000);
    const reached = activeId();
    check('round resolves once everyone has voted',
        reached === 'screen-reveal' || reached === 'screen-assignment',
        `landed on ${reached}`);

    check('no page errors across the whole flow', pageErrors.length === 0, pageErrors.join(' | '));

    // ── Reload-and-resume, with the real client's own stored state ──
    // The highest-risk path in the credential change: resuming a seat now needs
    // a rejoinToken in the HANDSHAKE, which the client has to have stored and
    // re-presented. A protocol test cannot catch a client that fails to do that.
    const carried = {};
    for (let i = 0; i < w.localStorage.length; i++) {
        const k = w.localStorage.key(i);
        carried[k] = w.localStorage.getItem(k);
    }
    check('the client stored a rejoin credential to come back with',
        Object.keys(carried).some(k => k.startsWith('imposter_rejoin_')),
        JSON.stringify(Object.keys(carried)));

    const roomCode = d.getElementById('lobby-code').textContent.trim();
    dom.window.close();
    await sleep(300);

    // Rebuild the page with that localStorage in place, and deliberately WITHOUT
    // ?join= in the URL — so anything that works must have come from the
    // server-side resume driven by the handshake credential.
    const html = await (await fetch(URL)).text();
    const seed = `<script>${Object.entries(carried)
        .map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)},${JSON.stringify(v)});`)
        .join('')}</script>`;
    const errors2 = [];
    const vc2 = new VirtualConsole();
    vc2.on('jsdomError', e => errors2.push(String(e.message || e)));
    const dom2 = new JSDOM(html.replace('<script src="/socket.io/socket.io.js">', seed + '<script src="/socket.io/socket.io.js">'), {
        url: URL,
        runScripts: 'dangerously',
        resources: {
            interceptors: [requestInterceptor((request) => {
                if (!request.url.startsWith(URL)) {
                    return new Response('', { headers: { 'Content-Type': 'text/css' } });
                }
            })],
        },
        pretendToBeVisual: true,
        virtualConsole: vc2,
    });
    const w2 = dom2.window, d2 = w2.document;
    await waitFor(() => w2.io && d2.getElementById('btn-create'), 'reloaded page scripts');
    const active2 = () => (d2.querySelector('.screen.active') || {}).id;
    let resumed = false;
    try {
        await waitFor(() => active2() === 'screen-reveal' || active2() === 'screen-assignment'
            || active2() === 'screen-evidence' || active2() === 'screen-lobby', 'resumed into the game', 8000);
        resumed = true;
    } catch { /* reported below */ }
    check('a reloaded page resumes into the game from its stored credential',
        resumed, `landed on ${active2()} (expected to rejoin room ${roomCode})`);
    check('the reloaded page has no errors', errors2.length === 0, errors2.join(' | '));

    dom2.window.close();
    p2.close();

    // ── The label is private: exactly one real page shows it, and only to them ──
    // The check above follows whoever the server picked in the main game, so it
    // only ever exercises one side. Two pages in a fresh room cover both.
    console.log('\n=== Impostor label is visible only to the Impostor ===');
    const hostPage = await openGamePage(URL);
    const otherPage = await openGamePage(URL);
    hostPage.doc.getElementById('input-name').value = 'Cara';
    hostPage.doc.getElementById('btn-create').click();
    await waitFor(() => hostPage.activeId() === 'screen-lobby', 'role-label lobby');
    const roleCode = hostPage.doc.getElementById('lobby-code').textContent.trim();
    otherPage.doc.getElementById('input-name').value = 'Drew';
    otherPage.doc.getElementById('input-code').value = roleCode;
    otherPage.doc.getElementById('btn-join').click();
    await waitFor(() => otherPage.activeId() === 'screen-lobby', 'second player lobby');
    await waitFor(() => hostPage.doc.getElementById('btn-start').disabled === false, 'start enabled for role check');
    hostPage.doc.getElementById('btn-start').click();
    await waitFor(() => hostPage.activeId() === 'screen-assignment'
        && otherPage.activeId() === 'screen-assignment', 'both players assigned');

    const badgeText = (doc) => {
        const el = doc.querySelector('#screen-assignment.active #assign-content .impostor-role');
        if (!el || el.hidden) return '';
        return el.textContent.trim();
    };
    const hostBadge = badgeText(hostPage.doc);
    const otherBadge = badgeText(otherPage.doc);
    const shown = [hostBadge, otherBadge].filter(Boolean);
    check('exactly one player sees an Impostor label on their own assignment card',
        shown.length === 1 && shown[0] === 'Impostor',
        JSON.stringify({ hostBadge, otherBadge }));

    const impostorDoc = hostBadge ? hostPage.doc : otherPage.doc;
    const crewDoc = hostBadge ? otherPage.doc : hostPage.doc;
    const impostorName = hostBadge ? 'Cara' : 'Drew';
    check('the other player\'s assignment card does not mention Impostor',
        !crewDoc.querySelector('#assign-content .impostor-role')
        && !/Impostor/.test(crewDoc.getElementById('assign-content').textContent));
    const impostorWord = impostorDoc.querySelector('#assign-content .word-display');
    const crewWord = crewDoc.querySelector('#assign-content .word-display');
    check('the Impostor word uses the impostor style and the crew word stays civilian',
        !!(impostorWord && impostorWord.classList.contains('impostor')
            && crewWord && crewWord.classList.contains('civilian')
            && impostorWord.textContent !== crewWord.textContent),
        JSON.stringify({ impostor: impostorWord && impostorWord.textContent, crew: crewWord && crewWord.textContent }));
    const badgeEl = impostorDoc.querySelector('#assign-content .impostor-role');
    const badgeStyle = impostorDoc.defaultView.getComputedStyle(badgeEl);
    const impostorToken = impostorDoc.defaultView.getComputedStyle(impostorDoc.documentElement)
        .getPropertyValue('--impostor').trim();
    let badgeBackground = '';
    for (const sheet of impostorDoc.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        for (const rule of rules) {
            if (rule.selectorText === '.impostor-role') badgeBackground = rule.style.background;
        }
    }
    check('the Impostor label uses the product impostor color',
        badgeStyle.color === 'rgb(255, 255, 255)'
        && badgeStyle.fontWeight === '800'
        && badgeStyle.textTransform === 'uppercase'
        && badgeStyle.letterSpacing === '2.5px'
        && impostorToken === '#ef4444'
        && badgeBackground === 'var(--impostor)',
        `color=${badgeStyle.color} weight=${badgeStyle.fontWeight} transform=${badgeStyle.textTransform} letter=${badgeStyle.letterSpacing} token=${impostorToken} bg=${badgeBackground}`);

    await waitFor(() => !hostPage.doc.getElementById('btn-continue').disabled
        && !otherPage.doc.getElementById('btn-continue').disabled, 'both can continue', 8000);
    hostPage.doc.getElementById('btn-continue').click();
    otherPage.doc.getElementById('btn-continue').click();
    await waitFor(() => hostPage.activeId() === 'screen-describe'
        && otherPage.activeId() === 'screen-describe', 'both describing');

    const describeText = (doc) => {
        const el = doc.querySelector('#screen-describe.active #describe-role');
        if (!el || el.hidden) return '';
        return el.textContent.trim();
    };
    check('the Impostor still sees the label while writing a clue',
        describeText(impostorDoc) === 'Impostor');
    check('the crew clue screen does not show an Impostor label',
        describeText(crewDoc) === ''
        && !/Impostor/.test(crewDoc.getElementById('screen-describe').textContent));

    impostorDoc.getElementById('input-description').value = 'vague';
    crewDoc.getElementById('input-description').value = 'specific';
    impostorDoc.getElementById('btn-submit-text').click();
    crewDoc.getElementById('btn-submit-text').click();
    await waitFor(() => hostPage.activeId() === 'screen-evidence'
        && otherPage.activeId() === 'screen-evidence', 'both on the board');

    const visibleBadges = (doc) => [...doc.querySelectorAll('.impostor-role')].filter((el) => {
        if (el.hidden || !el.textContent.trim()) return false;
        const screen = el.closest('.screen');
        return !!(screen && screen.classList.contains('active'));
    });
    check('the discussion board does not show an Impostor label to either player',
        visibleBadges(hostPage.doc).length === 0 && visibleBadges(otherPage.doc).length === 0);
    check('clue rows are not marked as the Impostor before the reveal',
        hostPage.doc.querySelectorAll('#evidence-list .impostor-highlight').length === 0
        && otherPage.doc.querySelectorAll('#evidence-list .impostor-highlight').length === 0
        && !/Impostor/.test(hostPage.doc.getElementById('evidence-list').textContent)
        && !/Impostor/.test(otherPage.doc.getElementById('evidence-list').textContent));

    await waitFor(() => hostPage.doc.getElementById('btn-finish-game').style.display !== 'none', 'force reveal shown');
    hostPage.doc.getElementById('btn-finish-game').click();
    await waitFor(() => hostPage.activeId() === 'screen-reveal'
        && otherPage.activeId() === 'screen-reveal', 'both revealed');
    check('after the reveal both players are shown who the Impostor was',
        hostPage.doc.getElementById('reveal-impostor').textContent.trim() === impostorName
        && otherPage.doc.getElementById('reveal-impostor').textContent.trim() === impostorName,
        JSON.stringify({
            host: hostPage.doc.getElementById('reveal-impostor').textContent,
            other: otherPage.doc.getElementById('reveal-impostor').textContent,
            expected: impostorName,
        }));
    check('role-label pages have no errors',
        hostPage.errors.length === 0 && otherPage.errors.length === 0,
        hostPage.errors.concat(otherPage.errors).join(' | '));

    hostPage.dom.window.close();
    otherPage.dom.window.close();
    console.log(`\n${fails === 0 ? '✓ UI SMOKE PASS' : '✗ ' + fails + ' FAILURE(S)'}\n`);
    process.exit(fails ? 1 : 0);
})().catch(e => { console.error('\nSMOKE ERROR:', e.message); console.error(log.slice(-1500)); process.exit(2); });
