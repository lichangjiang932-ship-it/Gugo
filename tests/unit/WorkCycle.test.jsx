import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider } from '../../src/i18n/I18nProvider.jsx'
import WorkBatch from '../../src/pages/ChatSplit/chatMessages/messageRow/WorkBatch.jsx'
import { summarizeBatch, workGroups } from '../../src/pages/ChatSplit/chatMessages/messageRow/workGroups.js'

const todos=[{content:'Read the source',status:'in_progress'},{content:'Reconcile',status:'pending'}]
const call=(id,name,result={},args={})=>({id,name,status:'success',arguments:JSON.stringify(args),result:JSON.stringify({ok:true,...result})})
const items=[call('p','manage_todos',{todos,update:'Compare both sources before modifying the totals.'}),
  call('one','read_file',{path:'a.csv',offset:0,returnedLines:15}),call('two','read_file',{path:'a.csv',offset:15,returnedLines:4}),
  call('three','read_file',{path:'b.csv'}),call('change','edit_file',{path:'a.csv'}),
  call('p2','manage_todos',{todos,update:'One source changed. I will recompute the totals.'})]

test('public plan notes interleave with real tool batches, independent of fixed step count',()=>{
  const groups=workGroups(items,2)
  assert.deepEqual(groups.map(g=>g.offset),[2,3,7])
  const markup=renderToStaticMarkup(<I18nProvider><WorkBatch calls={items} firstPlanId="p" stepOffset={2}/></I18nProvider>)
  const first=markup.indexOf('Compare both sources'), second=markup.indexOf('work-batch'), third=markup.indexOf('One source changed')
  assert.ok(first>=0 && first<second && second<third)
  assert.doesNotMatch(markup,/reasoning characters|推理字符|1\/5/)
})

test('failed, truncated and proposed plans are not displayed as progress',()=>{
  for(const patch of [{ok:false},{executed:false},{_truncated:true},{cancelled:true},{dryRun:true},{denied:true}]) {
    const entry=call('u','manage_todos',{todos,...patch})
    assert.equal(workGroups([entry])[0].todos,undefined)
  }
  assert.equal(workGroups([{...items[0],status:'running'}])[0].todos,undefined)
})

test('draft excerpts and unchanged files are not summarized as writes',()=>{
  const calls=[call('view','draft_text',{viewOnly:true}),call('noop','write_file',{changed:false,path:'f.txt'})]
  const summary=summarizeBatch(calls,key=>key)
  assert.match(summary,/batch_excerpt/)
  assert.doesNotMatch(summary,/batch_draft|batch_changed/)
})

test('read counts deduplicate windows, nonexecution never counts as a write',()=>{
  const labels=[]
  summarizeBatch([...items.slice(1,5),call('blocked','edit_file',{path:'c.csv',executed:false})],(key,vars)=>{
    if(vars)labels.push([key,vars.count])
    return key
  })
  assert.deepEqual(labels,[['chatMessages.batch_read',2],['chatMessages.batch_changed',1],['chatMessages.batch_unconfirmed',1]])
})
