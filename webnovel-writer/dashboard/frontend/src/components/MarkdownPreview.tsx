interface MarkdownBlock {
    type: 'heading' | 'paragraph' | 'code' | 'list' | 'quote'
    level?: number
    text?: string
    language?: string
    items?: string[]
}

function parseMarkdown(source: string): MarkdownBlock[] {
    const lines = source.replace(/\r\n/g, '\n').split('\n')
    const blocks: MarkdownBlock[] = []
    let paragraph: string[] = []
    let list: string[] = []
    let quote: string[] = []
    let code: string[] | null = null
    let codeLanguage = ''
    const flush = () => {
        if (paragraph.length) blocks.push({ type: 'paragraph', text: paragraph.join('\n') })
        if (list.length) blocks.push({ type: 'list', items: [...list] })
        if (quote.length) blocks.push({ type: 'quote', text: quote.join('\n') })
        paragraph = []; list = []; quote = []
    }
    for (const line of lines) {
        const fence = line.match(/^```\s*([\w-]*)\s*$/)
        if (fence) {
            if (code) { blocks.push({ type: 'code', language: codeLanguage, text: code.join('\n') }); code = null; codeLanguage = '' }
            else { flush(); code = []; codeLanguage = fence[1] || '' }
            continue
        }
        if (code) { code.push(line); continue }
        const heading = line.match(/^(#{1,6})\s+(.+)$/)
        if (heading) { flush(); blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] }); continue }
        if (/^\s*(?:[-*+] |\d+[.)] )/.test(line)) { paragraph = []; quote = []; list.push(line.replace(/^\s*(?:[-*+] |\d+[.)] )/, '').trim()); continue }
        if (/^\s*>\s?/.test(line)) { paragraph = []; list = []; quote.push(line.replace(/^\s*>\s?/, '')); continue }
        if (!line.trim()) { flush(); continue }
        list = []; quote = []; paragraph.push(line)
    }
    if (code) blocks.push({ type: 'code', language: codeLanguage, text: code.join('\n') })
    flush()
    return blocks
}

function renderInlineMarkdown(text: string) {
    const parts = String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_)/g)
    return parts.map((part, index) => {
        if (part.startsWith('`') && part.endsWith('`')) return <code key={index}>{part.slice(1, -1)}</code>
        if ((part.startsWith('**') && part.endsWith('**')) || (part.startsWith('__') && part.endsWith('__'))) return <strong key={index}>{part.slice(2, -2)}</strong>
        if ((part.startsWith('*') && part.endsWith('*')) || (part.startsWith('_') && part.endsWith('_'))) return <em key={index}>{part.slice(1, -1)}</em>
        return part
    })
}

export default function MarkdownPreview({ content }) {
    const blocks = parseMarkdown(content)
    return <div className="markdown-preview">{blocks.map((block, index) => {
        if (block.type === 'code') return <pre className="markdown-code" key={index} data-language={block.language || undefined}><code>{block.text}</code></pre>
        if (block.type === 'heading') {
            const level = Math.min(6, Math.max(1, block.level || 1))
            const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
            return <Tag key={index}>{renderInlineMarkdown(block.text || '')}</Tag>
        }
        if (block.type === 'list') return <ul key={index}>{(block.items || []).map((item, itemIndex) => <li key={itemIndex}>{renderInlineMarkdown(item)}</li>)}</ul>
        if (block.type === 'quote') return <blockquote key={index}>{renderInlineMarkdown(block.text || '')}</blockquote>
        return <p key={index}>{renderInlineMarkdown(block.text || '')}</p>
    })}</div>
}
