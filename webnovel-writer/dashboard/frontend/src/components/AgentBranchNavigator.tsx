import { useMemo, useState } from 'react'

type BranchNode = {
    id: string
    parent_id: string | null
    type: string
    role: string | null
    preview: string
    timestamp: string
    children: BranchNode[]
}

function branchCount(nodes: BranchNode[]): number {
    return nodes.reduce((count, node) => count + (node.children.length > 1 ? node.children.length : 0) + branchCount(node.children), 0)
}

function activePath(nodes: BranchNode[], leafId: string | null): Set<string> {
    if (!leafId) return new Set()
    const visit = (items: BranchNode[], path: string[]): string[] | null => {
        for (const item of items) {
            const next = [...path, item.id]
            if (item.id === leafId) return next
            const found = visit(item.children, next)
            if (found) return found
        }
        return null
    }
    return new Set(visit(nodes, []) || [])
}

function compress(node: BranchNode): { node: BranchNode; first: BranchNode; skipped: number } {
    let current = node, skipped = 0
    while (current.children.length === 1) { current = current.children[0]; skipped += 1 }
    return { node: current, first: node, skipped }
}

function NodeRow({ node, path, onSelect, disabled }: { node: BranchNode; path: Set<string>; onSelect: (id: string) => void; disabled: boolean }) {
    const compressed = compress(node)
    const representative = compressed.node
    const selected = path.has(representative.id)
    const onPath = selected || path.has(node.id)
    const label = compressed.first.preview || representative.preview || representative.type
    return <li>
        <button type="button" className={`${selected ? 'active ' : ''}${onPath ? 'on-path' : ''}`.trim()} disabled={disabled || selected} onClick={() => onSelect(representative.id)} title={label}>
            <span className="agent-branch-dot" aria-hidden="true" />
            {compressed.first.role ? <b>{compressed.first.role === 'user' ? 'U' : compressed.first.role === 'assistant' ? 'A' : 'T'}</b> : null}
            {compressed.skipped > 0 ? <i>+{compressed.skipped}</i> : null}
            <span>{label}</span>
            {selected ? <em>当前</em> : null}
        </button>
        {representative.children.length ? <ul>{representative.children.map(child => <NodeRow key={child.id} node={child} path={path} onSelect={onSelect} disabled={disabled} />)}</ul> : null}
    </li>
}

export default function AgentBranchNavigator({ tree = [], activeLeafId = null, disabled = false, onSelect }: { tree?: BranchNode[]; activeLeafId?: string | null; disabled?: boolean; onSelect: (id: string) => void }) {
    const [open, setOpen] = useState(false)
    const count = useMemo(() => branchCount(tree), [tree])
    const path = useMemo(() => activePath(tree, activeLeafId), [tree, activeLeafId])
    if (!tree.length) return null
    return <section className="agent-branch-navigator">
        <button type="button" className="agent-branch-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
            <span>⑂ 会话内分支</span><small>{count ? `${count} 条可选路径` : '尚无分叉'} · {open ? '收起' : '展开'}</small>
        </button>
        {open ? count ? <div className="agent-branch-tree"><ul>{tree.map(node => <NodeRow key={node.id} node={node} path={path} onSelect={onSelect} disabled={disabled} />)}</ul><small>选择节点会切换当前 JSONL 的活动路径，其他分支不会删除。</small></div> : <p>当前会话尚未产生兄弟分支。可在历史输入处选择“在当前会话从此前继续”，然后发送新消息创建分叉。</p> : null}
    </section>
}
