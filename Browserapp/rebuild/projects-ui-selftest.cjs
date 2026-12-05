"use strict";
const { evidenceDirectory } = require("./compiler/evidence-path.cjs");

const { createTestDirectory } = require("./selftest-helpers.cjs");
const {_electron:electron}=require('playwright'),fs=require('node:fs/promises'),path=require('node:path'),assert=require('node:assert/strict'),{waitUntil,toggleTheme}=require('./selftest-helpers.cjs');
const repo=path.resolve(__dirname,'../..');

async function observeNoteEdit(page, id) {
  return page.evaluate(async id => {
    let membershipChanged;
    const methods = globalThis.__localRequests = [];
    const stop = globalThis.rebuild.onEvent(event => {
      if (event.type === 'status' && event.action === 'profiles-update') membershipChanged = event.projectMembershipChanged;
    });
    try {
      await globalThis.__localRequest('profiles:patch', { ids: [id], patch: { windowRemark: 'Updated note' } });
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { membershipChanged, reads: methods.filter(method => ['groups:query', 'groups:list', 'profiles:usage'].includes(method)) };
    } finally {
      stop();
      delete globalThis.__localRequests;
    }
  }, id);
}

(async()=>{
 const data=await createTestDirectory('projects-ui-'),evidence=evidenceDirectory(),result={passed:false,checks:[],errors:[],externalRequests:[],data};let app,page,phase='startup';
 const call=(method,p={})=>page.evaluate(({method,p})=>globalThis.__localRequest(method,p),{method,p});
 const go=route=>page.evaluate(route=>globalThis.__router.push({ path: route, query: { renderer: 'legacy' } }),route);
 try{
  app=await electron.launch({executablePath:require('electron'),args:['--no-sandbox','--ozone-platform=headless','--disable-gpu',path.join(repo,'Browserapp')],env:{...process.env,OPENBROWSER_USER_DATA:data,OPENBROWSER_API_PORT:'0'}});page=await app.firstWindow();page.setDefaultTimeout(12000);await page.setViewportSize({width:1536,height:960});
  page.on('pageerror',error=>result.errors.push({phase,error:error.message}));page.on('console',message=>{if(message.type()==='error')result.errors.push({phase,error:message.text()});});page.on('request',request=>{if(/^https?:|^wss?:/.test(request.url()))result.externalRequests.push(request.url());});await page.getByText('暂无窗口',{exact:true}).waitFor();
  phase='create';await go('/projects/list');await page.getByRole('button',{name:'创建项目',exact:true}).click();await page.locator('input[name="projectName"]').fill('项目闭环验收');await page.getByRole('button',{name:'确认',exact:true}).click();await page.getByRole('row').filter({hasText:'项目闭环验收'}).waitFor();
  const group=(await call('groups:list')).find(row=>row.projectName==='项目闭环验收'),outside=await call('profiles:create',{windowName:'默认窗口验收'}),inside=await call('profiles:create',{windowName:'项目内窗口验收',projectId:group.id});assert.equal(group.projectId,group.id);
  await page.reload();await page.getByRole('row').filter({hasText:'项目闭环验收'}).waitFor();
  phase='default-and-counts';await go('/projects/list');const row=page.getByRole('row').filter({hasText:'项目闭环验收'}),defaults=page.getByRole('row').filter({hasText:'默认项目'});await row.waitFor();await defaults.waitFor();assert.equal(await row.getByRole('cell').nth(3).innerText(),'1');assert.equal(await defaults.getByRole('cell').nth(3).innerText(),'1');
  await row.click({button:'right'});await page.getByText('固定到侧边栏',{exact:true}).last().click();await waitUntil(async()=>(await call('groups:list',{pinnedOnly:true})).some(row=>row.id===group.id));await page.keyboard.press('Escape');
  result.checks.push('原项目表格呈现默认项目与正确窗口数量，原菜单固定操作保存到本地');
  phase = 'profile-membership-refresh';
  const noteEdit = await observeNoteEdit(page, inside.id);
  assert.deepEqual(noteEdit, { membershipChanged: false, reads: [] });
  assert.equal((await call('profiles:read', { id: inside.id })).windowRemark, 'Updated note');
  const projectCount = row.getByRole('cell').nth(3), defaultCount = defaults.getByRole('cell').nth(3);
  const activeCount = page.getByTestId('local-usage-total').locator('.local-usage-metric-value');
  const counts = (inside, outside) => waitUntil(async () =>
    await projectCount.innerText() === inside && await defaultCount.innerText() === outside);
  const moveProfile = projectId => call('profiles:patch', { ids: [inside.id], patch: { projectId } });
  await moveProfile('local-default');
  await counts('--', '2');
  await moveProfile(group.id);
  await counts('1', '1');
  await call('profiles:delete', { ids: [inside.id] });
  await counts('--', '1');
  await waitUntil(async () => await activeCount.innerText() === '1');
  await call('profiles:restore', { ids: [inside.id] });
  await counts('1', '1');
  await waitUntil(async () => await activeCount.innerText() === '2');

  phase = 'membership-rollback';
  await app.evaluate(({ app }) => {
    const { join } = process.mainModule.require('node:path');
    const { BrowserEngine } = process.mainModule.require(join(app.getAppPath(), 'engine.js'));
    const original = BrowserEngine.prototype.persist;
    BrowserEngine.prototype.persist = function () {
      BrowserEngine.prototype.persist = original;
      return new Promise((_, reject) => {
        globalThis.__rejectProjectMove = () => reject(Error('Injected project write failure'));
      });
    };
  });
  const pendingMove = page.evaluate(async id => {
    const base = await globalThis.ops.profileForEdit(id);
    return globalThis.ops.applyProfileCommands([
      { kind: 'patch', id, baseRev: base.value.rev, patch: { groupId: '' } },
    ], { delta: true });
  }, inside.id);
  try {
    await waitUntil(() => app.evaluate(() => !!globalThis.__rejectProjectMove));
    // Project metadata reloads the table while the classic IPC write is pending.
    await call('groups:save', { id: group.id, pinStatus: 1 });
    await counts('--', '2');
  } finally {
    await app.evaluate(() => {
      globalThis.__rejectProjectMove?.();
      delete globalThis.__rejectProjectMove;
    });
  }
  assert.equal((await pendingMove).ok, false);
  await counts('1', '1');
  result.checks.push('备注更新省去项目和用量读取，移动、回收、恢复和失败回滚更新项目数量');

  phase='detail-and-persist';await page.reload();await page.getByRole('row').filter({hasText:'项目闭环验收'}).waitFor();assert.ok(await page.getByText('项目闭环验收',{exact:true}).count()>=2,'固定项目出现在侧栏');await page.getByRole('row').filter({hasText:'项目闭环验收'}).getByRole('button',{name:'查看详情',exact:true}).click();await page.getByText('项目内窗口验收',{exact:true}).first().waitFor();assert.equal(await page.getByText('默认窗口验收',{exact:true}).count(),0);assert.ok((await page.url()).includes(group.id));await page.screenshot({path:path.join(evidence,'project-detail-light.png')});
  await toggleTheme(page);await page.screenshot({path:path.join(evidence,'project-detail-dark.png')});result.checks.push('重载后固定侧栏仍存在，原项目详情路由按项目筛选，浅色/暗色截图');
  phase='default-detail';await go('/projects/local-default');await page.getByText('默认窗口验收',{exact:true}).first().waitFor();assert.equal(await page.getByText('项目内窗口验收',{exact:true}).count(),0);await assert.rejects(call('groups:save',{id:'local-default',projectName:'禁止修改'}),/默认项目/);await assert.rejects(call('groups:delete',{ids:['local-default']}),/默认项目/);
  await go('/projects/list');const target=page.getByRole('row').filter({hasText:'项目闭环验收'});await target.click({button:'right'});await page.getByText('取消固定到侧边栏',{exact:true}).last().click();await waitUntil(async()=>(await call('groups:list',{pinnedOnly:true})).length===0);await page.keyboard.press('Escape');
  phase='rename';
  await target.click({button:'right'});
  await page.getByText('编辑',{exact:true}).last().click();
  const editor=page.locator('.p-dialog').filter({hasText:'编辑项目'});
  const projectName=editor.locator('input').last(),save=editor.getByRole('button',{name:'保存',exact:true});
  await projectName.fill('');
  await save.click();
  await editor.getByText(/请输入您的项目名称|项目名称必须大于 1 个字符/).waitFor();
  assert.equal((await call('groups:list')).find(row=>row.id===group.id).projectName,'项目闭环验收');
  await projectName.fill('项目已改名');
  await save.click();
  await page.getByRole('row').filter({hasText:'项目已改名'}).waitFor();
  result.checks.push('项目名称为空时保留编辑对话框和原项目数据，修正后可保存');
  phase='delete';await page.getByRole('row').filter({hasText:'项目已改名'}).click({button:'right'});await page.getByText('删除',{exact:true}).last().click();await page.getByRole('button',{name:'确认',exact:true}).last().click();await waitUntil(async()=>(await call('groups:list')).length===0);assert.equal((await call('profiles:read',{id:inside.id})).projectId,'');assert.equal((await call('profiles:list')).length,2);assert.ok(outside.id);
  result.checks.push('默认项目筛选和不可重命名/删除，原菜单取消固定、重命名、删除；删除后窗口回归默认且不丢失');assert.deepEqual(result.errors,[]);assert.deepEqual(result.externalRequests,[]);result.passed=true;
 }catch(error){result.failure={phase,error:error.stack};if(page){result.body=await page.locator('body').innerText().catch(()=>null);await page.screenshot({path:path.join(evidence,'projects-ui-failure.png')}).catch(()=>{});}}
 finally{await app?.close();await fs.rm(data,{recursive:true,force:true,maxRetries:3});await fs.writeFile(path.join(evidence,'projects-ui-selftest.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));if(!result.passed)process.exitCode=1;}
})().catch(error=>{console.error(error);process.exitCode=1;});
