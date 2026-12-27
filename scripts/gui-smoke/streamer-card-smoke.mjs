#!/usr/bin/env node
// Streamer card smoke: live-card images fall back from a dead thumbnail to the banner, a slow thumbnail does not
// block the banner, and every banner shape renders in the same 16:9 box. Synthetic fixtures only (no account, no
// Kick traffic). Run the production build inside the isolated Gamescope command from README "GUI smoke tests":
//   npm run smoke:streamer-card -- [label]
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  REPO, captureScreenshot, debugPorts, exposeChatStore, isolatedDisplay, runIsolatedGui, sleep, waitFor,
} from '../lib/isolated-gui-smoke.mjs';

isolatedDisplay();
const label = process.argv[2] || 'streamer-card';
const ports = debugPorts({ page: 9346, inspect: 9347 });
const avatar = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#4a8"/></svg>');
const requests = [];
const svgShape = (w, h) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#4a8"/></svg>`;
const media = {
  port: 47893,
  handler: (req, res) => {
    requests.push(req.url);
    if (req.url.startsWith('/dead')) {
      res.writeHead(403, { 'content-type': 'application/xml', 'access-control-allow-origin': '*' });
      return res.end('<Error/>');
    }
    const shape = req.url.match(/^\/(wide|tall)\.svg/);
    if (shape) {
      const [w, h] = shape[1] === 'wide' ? [400, 60] : [60, 400];
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' });
      return res.end(svgShape(w, h));
    }
    if (req.url.startsWith('/slow')) {
      return setTimeout(() => {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' });
        res.end(avatar);
      }, 2500);
    }
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'access-control-allow-origin': '*' });
    res.end(avatar);
  },
};

const summary = await runIsolatedGui({
  root: REPO,
  label,
  ports,
  config: { telemetry: { enabled: false }, notifications: { enabled: false, sound: false }, general: { showTabImages: true, animateEmotes: false } },
  media,
  body: async ({ main, page, dir, report }) => {
    const E = "(process.mainModule ? process.mainModule.require('electron') : require('electron'))";
    await main.evaluate(`(()=>{const e=${E};const w=e.BrowserWindow.getAllWindows()[0];w.setBounds({x:100,y:100,width:1200,height:800});w.showInactive();e.ipcMain.removeHandler('kick:realtime:set-rooms');e.ipcMain.handle('kick:realtime:set-rooms',()=>[]);e.session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']},(d,cb)=>{const u=new URL(d.url);if(u.hostname==='avatars.fixture.invalid')return cb({redirectURL:'http://127.0.0.1:47893'+u.pathname});if(u.hostname==='127.0.0.1'||u.hostname==='localhost')return cb({});return cb({cancel:true});});return true;})()`);
    await exposeChatStore(page, path.join(REPO, 'out'));
    // Startup requests are not signalled in the store; this settle keeps them from overwriting the fixture.
    await sleep(2000);
    const setLive = (thumb, banner) => page.evaluate(`(()=>{const room={id:1,username:'livecard',slug:'livecard',displayName:'livecard',streamerData:{id:1,user_id:1,user:{id:1,username:'livecard',profile_pic:null},banner_image:${banner ? JSON.stringify({ url: banner }) : 'null'},livestream:{id:5,is_live:true,session_title:'Fixture stream',viewer_count:3,created_at:new Date().toISOString(),thumbnail:${thumb ? JSON.stringify({ url: thumb }) : 'null'}},subscriber_badges:[]},isStreamerLive:true,userChatroomInfo:{},chatroomInfo:{},channel7TVEmotes:[],emotes:[],order:1};window.__fixtureStore.setState({chatrooms:[room],messages:{1:[]}});return true;})()`);
    const moveMouse = async inside => {
      const p = await page.evaluate(`(()=>{const r=document.querySelector('.chatStreamerLiveStatus')?.getBoundingClientRect();return r?{x:r.x+r.width/2,y:r.y+r.height/2}:null;})()`);
      assert(p, 'chatStreamerLiveStatus not rendered');
      const at = inside ? p : { x: 5, y: 600 };
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    };
    const cardImages = () => page.evaluate(`[...document.querySelectorAll('.chatStreamerCard img:not([hidden])')].map(i=>{const r=i.getBoundingClientRect();return {src:i.getAttribute('src'),complete:i.complete,naturalWidth:i.naturalWidth,ratio:+(r.width/r.height).toFixed(3),width:Math.round(r.width)};})`);
    // A card sample that shows exactly `src`, decoded and laid out, or null until it does.
    const loadedCard = async src => {
      const images = await cardImages();
      return images.length === 1 && images[0].src === src && images[0].complete && images[0].naturalWidth > 0 && images[0].width > 0 ? images : null;
    };
    const showCard = async src => { await moveMouse(true); return waitFor(`card to show ${src}`, () => loadedCard(src), { timeoutMs: 10000 }); };
    const hover = async inside => { await moveMouse(inside); return cardImages(); };
    // Absence has no state to wait on, so a negative sample waits out the card's source failures before reading.
    const hoverAbsent = async () => { await moveMouse(true); await sleep(1500); return cardImages(); };
    const shot = name => captureScreenshot(page, path.join(dir, `${name}.png`));
    const DEAD = 'https://avatars.fixture.invalid/dead/thumb.jpg', LIVE = 'https://avatars.fixture.invalid/live/ok.webp';
    report.cases = {};
    // 1: dead thumbnail (what Kick returns today) + working banner -> banner
    await setLive(DEAD, LIVE);
    report.cases.deadThumbLiveBanner = await showCard(LIVE); await shot('card-dead-thumb-live-banner');
    assert.equal(report.cases.deadThumbLiveBanner.length, 1, 'expected exactly one card image');
    assert.equal(report.cases.deadThumbLiveBanner[0].src, LIVE, 'did not fall back to the banner');
    assert(report.cases.deadThumbLiveBanner[0].naturalWidth > 0, 'banner did not load');
    await hover(false);
    // 2: both dead -> no image at all
    // Absence: both sources must fail before the card empties, and no state marks that.
    await setLive(DEAD, 'https://avatars.fixture.invalid/dead/banner.jpg'); await sleep(1000);
    report.cases.bothDead = await hoverAbsent(); await shot('card-both-dead');
    assert.equal(report.cases.bothDead.length, 0, 'broken image left in the card');
    await hover(false);
    // 3: working thumbnail is still preferred
    await setLive(LIVE + '?t=1', LIVE);
    report.cases.liveThumb = await showCard(LIVE + '?t=1'); await shot('card-live-thumb');
    assert.equal(report.cases.liveThumb[0].src, LIVE + '?t=1', 'working thumbnail not preferred');
    assert(report.cases.liveThumb[0].naturalWidth > 0, 'thumbnail did not load');
    // 3b: slow working thumbnail + fast banner -> banner is visible straight away, thumbnail replaces it later
    await hover(false);
    const SLOW = 'https://avatars.fixture.invalid/slow/thumb.webp?t=1';
    await setLive(SLOW, LIVE);
    const t0 = Date.now();
    await moveMouse(true);
    // The banner must be decoded within 700 ms, while the 2.5 s thumbnail is still in flight.
    const early = await waitFor('banner shown while the thumbnail loads', () => loadedCard(LIVE), { timeoutMs: 700, intervalMs: 50 });
    report.cases.slowThumb = { earlyAfterMs: Date.now() - t0, early };
    await shot('card-slow-thumb-early');
    report.cases.slowThumb.late = await waitFor('thumbnail to replace the banner', () => loadedCard(SLOW), { timeoutMs: 10000 });
    await shot('card-slow-thumb-late');
    assert.equal(report.cases.slowThumb.early.length, 1, 'expected one visible image early');
    assert.equal(report.cases.slowThumb.early[0].src, LIVE, 'banner not shown while the thumbnail was loading');
    assert(report.cases.slowThumb.early[0].naturalWidth > 0, 'banner not loaded within 700 ms');
    assert.equal(report.cases.slowThumb.late[0].src, SLOW, 'thumbnail did not replace the banner once loaded');
    assert(report.cases.slowThumb.late[0].naturalWidth > 0, 'thumbnail not decoded');
    // the thumbnail was requested exactly once for this hover
    report.cases.slowThumb.thumbRequests = requests.filter(u => u.startsWith('/slow')).length;
    assert.equal(report.cases.slowThumb.thumbRequests, 1, 'thumbnail requested more than once');
    await hover(false);
    // Banners come in different shapes; the card box must be the same for all of them.
    await setLive(null, 'https://avatars.fixture.invalid/wide.svg');
    report.cases.wide = await showCard('https://avatars.fixture.invalid/wide.svg'); await shot('card-wide');
    await hover(false);
    await setLive(null, 'https://avatars.fixture.invalid/tall.svg');
    report.cases.tall = await showCard('https://avatars.fixture.invalid/tall.svg'); await shot('card-tall');
    for (const [name, c] of [['thumb', report.cases.liveThumb], ['wide', report.cases.wide], ['tall', report.cases.tall]]) {
      assert.equal(c.length, 1, `${name}: expected one image`);
      assert(Math.abs(c[0].ratio - 16 / 9) < 0.02, `${name}: box ratio ${c[0].ratio} is not 16:9`);
    }
    assert(new Set([report.cases.liveThumb[0].width, report.cases.wide[0].width, report.cases.tall[0].width]).size === 1, 'card image widths differ');
    // Live room info goes through the store's real merge. Payloads are shaped like getChannelChatroomInfo output:
    // the v1 thumbnail (loadable) replaces the stream.kick.com one, or no thumbnail key at all.
    const applyRoomInfo = livestream => page.evaluate(`(()=>{window.__fixtureStore.getState().setInitialChatroomInfo(1,{slug:'livecard',livestream:${JSON.stringify(livestream)}});return true;})()`);
    const savedThumbnail = () => page.evaluate(`window.__fixtureStore.getState().chatrooms[0].streamerData.livestream?.thumbnail ?? null`);
    const V1 = 'https://avatars.fixture.invalid/live/v1-720.webp?versionId=v1';
    // Harry: a stale denied v2 thumbnail is saved and the channel has a (default) banner; v1 supplies the thumbnail.
    await hover(false);
    await setLive(DEAD, LIVE);
    await applyRoomInfo({ id: 5, is_live: true, session_title: 'Fixture stream', created_at: new Date().toISOString(), thumbnail: { url: V1 } });
    report.cases.harryShape = await showCard(V1); await shot('card-harry-v1-thumbnail');
    assert.equal(report.cases.harryShape.length, 1, 'harry: expected one card image');
    assert.equal(report.cases.harryShape[0].src, V1, 'harry: v1 thumbnail not shown');
    assert(report.cases.harryShape[0].naturalWidth > 0, 'harry: v1 thumbnail did not load');
    await hover(false);
    // Garek: no v2 thumbnail and no banner; v1 thumbnail is the only source.
    // Absence: React must commit the empty sources before sampling, and no state marks that.
    await setLive(null, null); await sleep(500);
    report.cases.garekEmpty = await hoverAbsent(); await shot('card-garek-no-sources');
    assert.equal(report.cases.garekEmpty.length, 0, 'garek: image shown without any source');
    await hover(false);
    await applyRoomInfo({ id: 5, is_live: true, session_title: 'Fixture stream', created_at: new Date().toISOString(), thumbnail: { url: V1 } });
    report.cases.garekShape = await showCard(V1); await shot('card-garek-v1-thumbnail');
    assert.equal(report.cases.garekShape.length, 1, 'garek: expected one card image');
    assert.equal(report.cases.garekShape[0].src, V1, 'garek: v1 thumbnail not shown');
    assert(report.cases.garekShape[0].naturalWidth > 0, 'garek: v1 thumbnail did not load');
    await hover(false);
    // Garek again with a stale saved thumbnail: room info without a thumbnail key clears it, so no broken image remains.
    await setLive(DEAD, null);
    await applyRoomInfo({ id: 5, is_live: true, session_title: 'Fixture stream', created_at: new Date().toISOString() });
    // Absence: the stale image must drop out after the merge renders, and no state marks that.
    await sleep(1000);
    report.cases.garekStaleCleared = { saved: await savedThumbnail(), images: await hoverAbsent() }; await shot('card-garek-stale-cleared');
    assert.equal(report.cases.garekStaleCleared.saved, null, 'garek: stale thumbnail survived the room info merge');
    assert.equal(report.cases.garekStaleCleared.images.length, 0, 'garek: card still shows an image');
    report.requests = requests;
  },
});
console.log(JSON.stringify({ ok: summary.ok, cases: summary.cases }, null, 2));
