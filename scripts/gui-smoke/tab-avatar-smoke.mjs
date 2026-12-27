#!/usr/bin/env node
// Tab avatar smoke: a dead avatar URL renders no broken image, and a fresh channel payload replaces the stored URL.
// Synthetic fixtures only (no account, no Kick traffic). Run the production build inside the isolated Gamescope
// command from README "GUI smoke tests":
//   npm run smoke:tab-avatar -- [label]
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  REPO, captureScreenshot, debugPorts, exposeChatStore, isolatedDisplay, runIsolatedGui, sleep, waitFor,
} from '../lib/isolated-gui-smoke.mjs';

isolatedDisplay();
const label = process.argv[2] || 'tab-avatar';
const ports = debugPorts({ page: 9346, inspect: 9347 });
const avatar = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#4a8"/></svg>');
const requests = [];
const media = {
  port: 47893,
  handler: (req, res) => {
    requests.push(req.url);
    if (req.url.startsWith('/dead')) {
      res.writeHead(403, { 'content-type': 'application/xml', 'access-control-allow-origin': '*' });
      return res.end('<Error/>');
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
    const tabs = () => page.evaluate(`[...document.querySelectorAll('.chatroomStreamer')].map(t=>({name:t.textContent.trim(),imgs:[...t.querySelectorAll('img.profileImage')].map(i=>({src:i.getAttribute('src'),complete:i.complete,naturalWidth:i.naturalWidth}))}))`);
    const E = "(process.mainModule ? process.mainModule.require('electron') : require('electron'))";
    await main.evaluate(`(()=>{const e=${E};const w=e.BrowserWindow.getAllWindows()[0];w.setBounds({x:100,y:100,width:1200,height:800});w.showInactive();e.ipcMain.removeHandler('kick:realtime:set-rooms');e.ipcMain.handle('kick:realtime:set-rooms',()=>[]);e.session.defaultSession.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']},(d,cb)=>{const u=new URL(d.url);if(u.hostname==='avatars.fixture.invalid')return cb({redirectURL:'http://127.0.0.1:47893'+u.pathname});if(u.hostname==='127.0.0.1'||u.hostname==='localhost')return cb({});return cb({cancel:true});});return true;})()`);
    await exposeChatStore(page, path.join(REPO, 'out'));
    // Startup requests are not signalled in the store; this settle keeps them from overwriting the fixture.
    await sleep(2000);
    await page.evaluate(`(()=>{const room=(id,name,pic)=>({id,username:name,slug:name,displayName:name,streamerData:{id,user_id:id,user:{id,username:name,profile_pic:pic},livestream:null,subscriber_badges:[]},isStreamerLive:false,userChatroomInfo:{},chatroomInfo:{},channel7TVEmotes:[],emotes:[],order:id});
      window.__fixtureStore.setState({chatrooms:[room(1,'deadpic','https://avatars.fixture.invalid/dead/old.webp'),room(2,'livepic','https://avatars.fixture.invalid/live/ok.webp')],messages:{1:[],2:[]}});return true;})()`);
    const tabNamed = async name => (await tabs()).find(t => t.name.includes(name));
    await waitFor('live avatar to load', async () => (await tabNamed('livepic'))?.imgs[0]?.naturalWidth > 0);
    // The dead avatar's failed image is removed; absence is only observable once that has happened.
    await waitFor('dead avatar image to be removed', async () => (await tabNamed('deadpic'))?.imgs.length === 0);
    report.before = await tabs();
    await captureScreenshot(page, path.join(dir, 'tabs-before-refresh.png'));
    const dead = report.before.find(t => t.name.includes('deadpic')), live = report.before.find(t => t.name.includes('livepic'));
    assert(dead && live, 'fixture tabs did not render');
    assert.equal(dead.imgs.length, 0, 'dead avatar still rendered (broken image)');
    assert.equal(live.imgs.length, 1, 'live avatar missing');
    assert(live.imgs[0].naturalWidth > 0, 'live avatar did not load');
    assert(!report.before.some(t => t.imgs.some(i => i.complete && !i.naturalWidth)), 'a broken avatar image is present');
    // Hydration with a fresh channel payload replaces the stale saved URL and the tab recovers.
    await page.evaluate(`(()=>{window.__fixtureStore.getState().setInitialChatroomInfo(1,{slug:'deadpic',user:{profile_pic:'https://avatars.fixture.invalid/live/new.webp'},livestream:null,chatroom:{}});return true;})()`);
    await waitFor('refreshed avatar to load', async () => (await tabNamed('deadpic'))?.imgs[0]?.naturalWidth > 0);
    report.after = await tabs();
    report.saved = await page.evaluate(`JSON.parse(localStorage.getItem('chatrooms')||'[]').map(r=>({id:r.id,pic:r.streamerData?.user?.profile_pic}))`);
    report.storePic = await page.evaluate(`window.__fixtureStore.getState().chatrooms.map(r=>({id:r.id,pic:r.streamerData.user.profile_pic}))`);
    await captureScreenshot(page, path.join(dir, 'tabs-after-refresh.png'));
    const dead2 = report.after.find(t => t.name.includes('deadpic'));
    assert.equal(dead2.imgs.length, 1, 'refreshed avatar did not appear');
    assert(dead2.imgs[0].naturalWidth > 0, 'refreshed avatar did not load');
    assert.equal(report.storePic[0].pic, 'https://avatars.fixture.invalid/live/new.webp', 'store not refreshed');
    report.requests = requests;
  },
});
console.log(JSON.stringify({ ok: summary.ok, before: summary.before, after: summary.after, storePic: summary.storePic, saved: summary.saved }, null, 2));
