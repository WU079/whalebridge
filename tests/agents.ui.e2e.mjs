import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHub} from '../src/app.mjs';

const require=createRequire(process.env.WHALEBRIDGE_PLAYWRIGHT||path.resolve('package.json'));
const {chromium}=require('playwright');
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-agents-e2e-'));
const hub=await createHub({port:0,dataDir,seed:false,wakeConfig:{enabled:false}});
const {url}=await hub.start();
const browser=await chromium.launch({channel:'msedge',headless:true});
const page=await browser.newPage();
const errors=[];
page.on('pageerror',e=>errors.push(e.message));
page.setDefaultTimeout(7000);
try{
  await page.goto(url+'/?key='+hub.secrets.humanToken+'#/agents');
  await page.waitForSelector('.agent-card');
  assert.equal(await page.locator('.agent-card').count(),3);

  // Add a fourth member: the runtime list, probe text and id/name defaults come from the hub.
  await page.click('[data-action=agent-new]');
  await page.waitForSelector('#modal-form');
  assert.deepEqual(await page.locator('#agent-runtime option').evaluateAll(o=>o.map(x=>x.value)),['dsh','codex','antigravity','opencode','workbuddy']);
  assert.equal(await page.inputValue('#agent-id'),'dsh-2');
  assert.match(await page.textContent('#agent-runtime-detail'),/探测/);
  await page.selectOption('#agent-runtime','codex');
  assert.match(await page.textContent('#agent-runtime-detail'),/Codex|探测/);
  assert.equal(await page.inputValue('#agent-id'),'codex-2');
  await page.fill('#agent-id','codex2');
  await page.fill('#agent-name','Codex二号');
  await page.fill('#agent-model','gpt-test');
  await page.fill('#agent-timeout','45');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('#agent-token-text');
  const token=(await page.textContent('#agent-token-text')).trim();
  assert.match(token,/^wb_codex2_/);
  assert.equal(hub.secrets.agents.codex2,token);
  await page.click('.modal-foot [data-action=close-modal]');
  await page.waitForSelector('.modal',{state:'detached'});
  await page.waitForFunction(()=>document.querySelectorAll('.agent-card').length===4);
  let card=page.locator('.agent-card').filter({hasText:'Codex二号'});
  await card.waitFor();
  assert.match(await card.innerText(),/Codex/);

  // Edit name/model/timeout; values come back from the saved settings.
  await card.locator('[data-action=agent-edit]').click();
  await page.waitForSelector('#modal-form');
  assert.equal(await page.inputValue('#agent-model'),'gpt-test');
  assert.equal(await page.inputValue('#agent-timeout'),'45');
  assert.ok(await page.isDisabled('#agent-runtime'));
  await page.fill('#agent-name','Codex二号改');
  await page.fill('#agent-timeout','60');
  await page.click('#modal-form button[type=submit]');
  await page.waitForSelector('.modal',{state:'detached'});
  card=page.locator('.agent-card').filter({hasText:'Codex二号改'});
  await card.waitFor();
  const saved=hub.domain.actorRow('codex2');
  assert.equal(saved.name,'Codex二号改');
  assert.equal(JSON.parse(saved.settings).timeoutMs,60000);

  // Disable then re-enable from the card.
  page.once('dialog',d=>d.accept());
  await card.locator('[data-action=agent-toggle]').click();
  await page.waitForFunction(()=>[...document.querySelectorAll('.agent-card')].some(c=>c.textContent.includes('已停用')));
  assert.equal(hub.db.prepare('SELECT enabled FROM agents WHERE id=?').get('codex2').enabled,0);
  card=page.locator('.agent-card').filter({hasText:'Codex二号改'});
  await card.locator('[data-action=agent-toggle]').click();
  await page.waitForFunction(()=>![...document.querySelectorAll('.agent-card')].some(c=>c.textContent.includes('已停用')));
  assert.equal(hub.db.prepare('SELECT enabled FROM agents WHERE id=?').get('codex2').enabled,1);

  // Validation errors land in the form error area, not a blank dialog.
  await page.click('[data-action=agent-new]');
  await page.fill('#agent-id','codex2');
  await page.fill('#agent-name','重复');
  await page.click('#modal-form button[type=submit]');
  await page.waitForFunction(()=>document.querySelector('.form-error')?.textContent.includes('已被占用'));
  await page.click('.modal-foot [data-action=close-modal]');

  // Setup guide for the new member uses its own id rather than a built-in one.
  card=page.locator('.agent-card').filter({hasText:'Codex二号改'});
  await card.locator('[data-action=agent-setup]').click();
  assert.match(await page.textContent('.modal-body'),/--agent codex2/);
  await page.click('.modal-foot [data-action=close-modal]');

  assert.deepEqual(errors,[]);
  console.log('Agents add, one-time token, edit, disable/enable and setup guide UI passed');
}catch(e){
  console.log(await page.locator('.form-error').allTextContents(),errors,(await page.locator('body').innerText()).slice(-300));throw e;
}finally{await browser.close();await hub.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3});}
