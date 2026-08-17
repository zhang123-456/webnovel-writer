import { useEffect, useMemo, useState } from 'react'

export type WriterShortcutAction = 'next_chapter_outline' | 'fill_instruction' | 'agent_prompt'

export interface WriterShortcut {
    id: string
    name: string
    action: WriterShortcutAction
    prompt: string
}

const ACTIONS: Array<{ value: WriterShortcutAction; label: string; description: string }> = [
    { value: 'next_chapter_outline', label: '预填下一章细纲讨论', description: '填入下一章细纲要求，检查后由你手动发送' },
    { value: 'fill_instruction', label: '预填当前章写作要求', description: '填入当前章节要求，检查后由你手动发送' },
    { value: 'agent_prompt', label: '预填 Agent 消息', description: '填入统一 Agent 输入框，不会自动发送' },
]

const DEFAULT_SHORTCUT: WriterShortcut = {
    id: 'default-next-chapter',
    name: '快速创建新章节细纲',
    action: 'next_chapter_outline',
    prompt: '为第 {nextChapter} 章快速创建可执行细纲。先明确本章目标、核心冲突、出场人物、伏笔处理、爽点和章末钩子，不要生成正文。',
}

function emptyShortcut(): WriterShortcut {
    return {
        id: typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `shortcut-${Date.now()}`,
        name: '', action: 'next_chapter_outline', prompt: '',
    }
}

export default function WriterShortcuts({ storageScope, disabled, onExecute }: { storageScope: string; disabled?: boolean; onExecute: (shortcut: WriterShortcut) => void | Promise<void> }) {
    const storageKey = useMemo(() => `webnovel-writer.shortcuts.${storageScope}`, [storageScope])
    const [shortcuts, setShortcuts] = useState<WriterShortcut[]>([])
    const [editing, setEditing] = useState<WriterShortcut | null>(null)
    const [executingId, setExecutingId] = useState('')

    useEffect(() => {
        try {
            let raw = localStorage.getItem(storageKey)
            if (raw === null) {
                const legacyKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
                    .filter((key): key is string => Boolean(key?.startsWith(`${storageKey}::`)))
                const merged = legacyKeys.flatMap(key => {
                    try { const value = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(value) ? value : [] }
                    catch { return [] }
                }).filter((item, index, list) => item?.id && list.findIndex(candidate => candidate?.id === item.id) === index)
                if (!merged.length) { setShortcuts([DEFAULT_SHORTCUT]); return }
                raw = JSON.stringify(merged)
            }
            const parsed = JSON.parse(raw)
            const migrated = Array.isArray(parsed) ? parsed.map(item => {
                if (item?.action === 'next_chapter' || item?.action === 'generate_next_chapter') {
                    return {
                        ...item,
                        action: 'next_chapter_outline',
                        ...(item.id === DEFAULT_SHORTCUT.id ? { name: DEFAULT_SHORTCUT.name, prompt: DEFAULT_SHORTCUT.prompt } : {}),
                    }
                }
                return item
            }).filter(item => item?.id && item?.name && ACTIONS.some(action => action.value === item.action)) : [DEFAULT_SHORTCUT]
            setShortcuts(migrated)
            if (Array.isArray(parsed)) localStorage.setItem(storageKey, JSON.stringify(migrated))
        } catch { setShortcuts([DEFAULT_SHORTCUT]) }
    }, [storageKey])

    const persist = (next: WriterShortcut[]) => {
        setShortcuts(next)
        localStorage.setItem(storageKey, JSON.stringify(next))
    }

    const save = () => {
        if (!editing?.name.trim()) return
        const normalized = { ...editing, name: editing.name.trim(), prompt: editing.prompt.trim() }
        persist(shortcuts.some(item => item.id === normalized.id)
            ? shortcuts.map(item => item.id === normalized.id ? normalized : item)
            : [...shortcuts, normalized])
        setEditing(null)
    }

    const remove = (shortcut: WriterShortcut) => {
        if (!window.confirm(`确认删除快捷方式“${shortcut.name}”？`)) return
        persist(shortcuts.filter(item => item.id !== shortcut.id))
    }

    const execute = async (shortcut: WriterShortcut) => {
        setExecutingId(shortcut.id)
        try { await onExecute(shortcut) } finally { setExecutingId('') }
    }

    return <section className="writer-panel writer-shortcuts-panel">
        <div className="writer-editor-heading">
            <div><h3>自定义快捷方式</h3><small className="muted">点击只会覆盖预填 Agent 输入框，不会立即执行；支持变量：{'{chapter}'} 当前章、{'{nextChapter}'} 下一章</small></div>
            <button type="button" className="writer-shortcut-add" onClick={() => setEditing(emptyShortcut())}>＋ 新建快捷方式</button>
        </div>
        <div className="writer-shortcut-grid">
            {shortcuts.map(shortcut => <article className="writer-shortcut-item" key={shortcut.id}>
                <button type="button" className="writer-shortcut-run" disabled={disabled || Boolean(executingId)} onClick={() => execute(shortcut)}>
                    <strong>{executingId === shortcut.id ? '正在预填…' : shortcut.name}</strong>
                    <small>{ACTIONS.find(action => action.value === shortcut.action)?.label}</small>
                </button>
                <div className="writer-shortcut-tools"><button type="button" title="编辑快捷方式" onClick={() => setEditing({ ...shortcut })}>编辑</button><button type="button" title="删除快捷方式" onClick={() => remove(shortcut)}>删除</button></div>
            </article>)}
            {!shortcuts.length ? <button type="button" className="writer-shortcut-empty" onClick={() => setEditing(emptyShortcut())}>还没有快捷方式，点击新建</button> : null}
        </div>
        {editing ? <div className="workbench-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setEditing(null) }}>
            <section className="workbench-confirm-modal writer-shortcut-modal" role="dialog" aria-modal="true" aria-labelledby="writer-shortcut-title">
                <div className="section-label">CUSTOM WRITING SHORTCUT</div>
                <h2 id="writer-shortcut-title">配置快捷方式</h2>
                <label className="writer-field"><span>快捷方式名称</span><input autoFocus maxLength={30} value={editing.name} onChange={event => setEditing({ ...editing, name: event.target.value })} placeholder="例如：开始新章节" /></label>
                <label className="writer-field"><span>预填类型</span><select value={editing.action} onChange={event => setEditing({ ...editing, action: event.target.value as WriterShortcutAction })}>{ACTIONS.map(action => <option value={action.value} key={action.value}>{action.label} — {action.description}</option>)}</select></label>
                <label className="writer-field"><span>预填 Agent 消息</span><textarea rows={6} value={editing.prompt} onChange={event => setEditing({ ...editing, prompt: event.target.value })} placeholder="可以使用 {chapter} 和 {nextChapter} 变量；点击快捷方式后仍需手动发送" /></label>
                <div className="writer-row"><button type="button" onClick={() => setEditing(null)}>取消</button><button type="button" className="primary" disabled={!editing.name.trim()} onClick={save}>保存快捷方式</button></div>
            </section>
        </div> : null}
    </section>
}
