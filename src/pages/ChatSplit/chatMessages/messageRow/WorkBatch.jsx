import { useState } from 'react'
import { Check, ChevronDown, Circle, CircleDot, ListChecks, FileText, FilePenLine, Terminal, Wrench } from 'lucide-react'
import { useT } from '../../../../i18n/I18nProvider.jsx'
import { publicText, summarizeBatch, workGroups } from './workGroups.js'
import { ToolCallTrace } from '../ActivityTraces.jsx'

function PlanNote({ group, first, hasIntro, trace }) {
  const { t } = useT()
  const [open,setOpen] = useState(false)
  const {todos,update,call,offset} = group
  const current = todos.find(todo => todo.status === 'in_progress') || todos.find(todo => todo.status === 'pending')
  const next = current && publicText(current.content)
  const note = update || (next ? t('chatMessages.nextIntent',{task:next}) : '')
  return <div className="work-note" data-testid="work-note">
    {!hasIntro && note && <p>{note}</p>}
    <button type="button" className="work-fold" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <ListChecks size={16} aria-hidden="true" />
      <span>{t(first ? 'chatMessages.workingPlan' : 'chatMessages.revisedPlan',{count:todos.length})}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {open && <div className="work-plan-detail">
      <ol>{todos.map(({content,status},index)=>{
        const Icon = status === 'completed' ? Check : status === 'in_progress' ? CircleDot : Circle
        return <li key={index} data-status={status}><Icon size={14} aria-hidden="true"/>
          <span className="sr-only">{t('chatMessages.work_'+status)}</span>{publicText(content)}</li>
      })}</ol>
      <ToolCallTrace {...trace} calls={[call]} stepOffset={offset} />
    </div>}
  </div>
}

function ReceiptBatch({ group, trace, live }) {
  const {t} = useT()
  const [expanded, setExpanded] = useState(null)
  const calls = group.calls
  const attention = calls.some(c=>c.status !== 'success' || c.name === 'Agent')
  const open = expanded ?? (live || attention)
  const Icon = calls.some(c=>['write_file','edit_file','apply_patch'].includes(c.name)) ? FilePenLine
    : calls.every(c=>c.name==='read_file') ? FileText : calls.some(c=>['run_command','bash_exec'].includes(c.name)) ? Terminal : Wrench
  if (calls.length === 1) return <ToolCallTrace {...trace} calls={calls} stepOffset={group.offset}/>
  return <div className="work-batch">
    <button type="button" className="work-fold" aria-expanded={open} onClick={()=>setExpanded(!open)}>
      <Icon size={14} aria-hidden="true"/><span>{summarizeBatch(calls,t)}</span><ChevronDown size={14} aria-hidden="true"/>
    </button>
    {open && <ToolCallTrace {...trace} flat calls={calls} stepOffset={group.offset}/>}
  </div>
}

export default function WorkBatch({calls,stepOffset,firstPlanId,hasIntro,live,...trace}) {
  const groups = workGroups(calls,stepOffset)
  return <div className="work-activity">{groups.map((g,i)=>g.todos
    ? <PlanNote key={'plan:'+g.key} group={g} first={firstPlanId===g.call.id} hasIntro={i===0 && hasIntro} trace={trace}/>
    : <ReceiptBatch key={'tools:'+g.key} group={g} live={live && i===groups.length-1} trace={trace}/>)}</div>
}
