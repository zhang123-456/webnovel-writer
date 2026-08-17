import { useEffect, useMemo } from 'react'

type DiffKind = 'equal' | 'added' | 'removed' | 'skip'
type DiffRow = { kind: DiffKind; text: string; oldLine: number | null; newLine: number | null; count?: number }

function buildDiff(before: string, after: string): DiffRow[] {
    const left = before.split(/\r?\n/), right = after.split(/\r?\n/)
    const raw: DiffRow[] = []
    if (left.length * right.length <= 600_000) {
        const matrix = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1))
        for (let i = left.length - 1; i >= 0; i -= 1) {
            for (let j = right.length - 1; j >= 0; j -= 1) {
                matrix[i][j] = left[i] === right[j] ? matrix[i + 1][j + 1] + 1 : Math.max(matrix[i + 1][j], matrix[i][j + 1])
            }
        }
        let i = 0, j = 0
        while (i < left.length || j < right.length) {
            if (i < left.length && j < right.length && left[i] === right[j]) {
                raw.push({ kind: 'equal', text: left[i], oldLine: ++i, newLine: ++j })
            } else if (j < right.length && (i >= left.length || matrix[i][j + 1] >= matrix[i + 1][j])) {
                raw.push({ kind: 'added', text: right[j], oldLine: null, newLine: ++j })
            } else {
                raw.push({ kind: 'removed', text: left[i], oldLine: ++i, newLine: null })
            }
        }
    } else {
        let prefix = 0
        while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1
        let suffix = 0
        while (suffix < left.length - prefix && suffix < right.length - prefix && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix += 1
        for (let i = 0; i < prefix; i += 1) raw.push({ kind: 'equal', text: left[i], oldLine: i + 1, newLine: i + 1 })
        for (let i = prefix; i < left.length - suffix; i += 1) raw.push({ kind: 'removed', text: left[i], oldLine: i + 1, newLine: null })
        for (let i = prefix; i < right.length - suffix; i += 1) raw.push({ kind: 'added', text: right[i], oldLine: null, newLine: i + 1 })
        for (let i = suffix; i > 0; i -= 1) raw.push({ kind: 'equal', text: left[left.length - i], oldLine: left.length - i + 1, newLine: right.length - i + 1 })
    }

    const visible: DiffRow[] = []
    for (let index = 0; index < raw.length;) {
        if (raw[index].kind !== 'equal') { visible.push(raw[index]); index += 1; continue }
        let end = index
        while (end < raw.length && raw[end].kind === 'equal') end += 1
        const count = end - index
        if (count <= 8) visible.push(...raw.slice(index, end))
        else {
            visible.push(...raw.slice(index, index + 3))
            visible.push({ kind: 'skip', text: '', oldLine: null, newLine: null, count: count - 6 })
            visible.push(...raw.slice(end - 3, end))
        }
        index = end
    }
    return visible
}

export default function FinalizeDiffDialog({ preview, busy, onCancel, onConfirm }: { preview: any; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
    const rows = useMemo(() => buildDiff(preview.before?.content || '', preview.after?.content || ''), [preview])
    const summary = useMemo(() => rows.reduce((value, row) => {
        if (row.kind === 'added') value.added += 1
        if (row.kind === 'removed') value.removed += 1
        return value
    }, { added: 0, removed: 0 }), [rows])
    useEffect(() => {
        const close = (event: KeyboardEvent) => { if (event.key === 'Escape' && !busy) onCancel() }
        window.addEventListener('keydown', close)
        return () => window.removeEventListener('keydown', close)
    }, [busy, onCancel])

    return <div className="finalize-diff-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onCancel() }}>
        <section className="finalize-diff-dialog" role="dialog" aria-modal="true" aria-labelledby="finalize-diff-title">
            <header>
                <div><span className="section-label">FINAL WRITE PREVIEW</span><h2 id="finalize-diff-title">第 {preview.chapter} 章 · 写入正文差异预览</h2><small>{preview.location} · 草稿 revision {preview.revision}</small></div>
                <div className="finalize-diff-summary"><span className="added">+{summary.added} 行</span><span className="removed">-{summary.removed} 行</span></div>
            </header>
            <div className="finalize-diff-legend"><span className="removed">红色：将被删除</span><span className="added">绿色：将被写入</span><span>灰色：保持不变</span></div>
            <div className="finalize-diff-table" role="table" aria-label="正文逐行差异">
                {rows.map((row, index) => row.kind === 'skip'
                    ? <div className="finalize-diff-skip" key={`skip-${index}`}>省略 {row.count} 行未修改内容</div>
                    : <div className={`finalize-diff-row ${row.kind}`} role="row" key={`${row.kind}-${row.oldLine}-${row.newLine}-${index}`}>
                        <span>{row.oldLine ?? ''}</span><span>{row.newLine ?? ''}</span><b aria-hidden="true">{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '}</b><code>{row.text || ' '}</code>
                    </div>)}
            </div>
            <footer>
                {!preview.review_current && <p className="finalize-review-warning">建议先进行正文深度审查。当前草稿未审查或审查结果已过期；继续定稿会记录为作者主动跳过。</p>}
                {preview.review_current && Number(preview.review_blocking_count || 0) > 0 && <p className="finalize-review-warning">当前审查仍有 {preview.review_blocking_count} 个阻断级问题。建议先修复；你仍可以确认定稿。</p>}
                <p>{preview.before?.exists ? '确认后将备份现有正文，再执行定稿、记忆提取和索引投影。' : '当前没有正式正文；确认后将创建正文文件并执行记忆与索引投影。'}</p>
                <div className="writer-row"><button type="button" disabled={busy} onClick={onCancel}>返回修改</button><button type="button" className="primary" disabled={busy} onClick={onConfirm}>{busy ? '正在定稿…' : '再次确认并写入正文'}</button></div>
            </footer>
        </section>
    </div>
}
