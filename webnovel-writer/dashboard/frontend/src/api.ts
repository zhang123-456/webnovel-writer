const BASE = ''
let writerCsrfToken = ''
type JsonRecord = Record<string, any>
type EventHandler = (payload: any) => void

let writerCapabilitiesPromise: Promise<any> | null = null

export async function fetchJSON(path: string, params: JsonRecord = {}) {
    const url = new URL(`${BASE}${path}`, window.location.origin)
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
            url.searchParams.set(key, String(value))
        }
    }

    const response = await fetch(url.toString(), { cache: 'no-store', credentials: 'same-origin' })
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`)
    }
    return response.json()
}

export function fetchProjectInfo() {
    return fetchJSON('/api/project/info')
}

export function fetchStoryRuntimeHealth() {
    return fetchJSON('/api/story-runtime/health')
}

export function fetchChapterTrend(params = {}) {
    return fetchJSON('/api/stats/chapter-trend', params)
}

export function fetchChapters() {
    return fetchJSON('/api/chapters')
}

export function fetchEntities(params = {}) {
    return fetchJSON('/api/entities', params)
}

export function fetchStateChanges(params = {}) {
    return fetchJSON('/api/state-changes', params)
}

export function fetchRelationships(params = {}) {
    return fetchJSON('/api/relationships', params)
}

export function fetchRelationshipEvents(params = {}) {
    return fetchJSON('/api/relationship-events', params)
}

export function fetchCommits(params = {}) {
    return fetchJSON('/api/commits', params)
}

export function fetchContractsSummary() {
    return fetchJSON('/api/contracts/summary')
}

export function fetchEnvStatus() {
    return fetchJSON('/api/env-status')
}

export function probeEnvStatus() {
    return fetchJSON('/api/env-status/probe')
}

export const fetchRagProcessLogs = (limit = 100) => fetchJSON('/api/system/rag-process-logs', { limit })
export const fetchMemoryProcesses = (limit = 100) => fetchJSON('/api/system/memory-processes', { limit })
export const repairVectorDb = () => writerJSON('/api/system/vector-db/repair', { method: 'POST', body: {} })
export const runRagSearch = (query, limit = 8) => writerJSON('/api/system/rag/search', { method: 'POST', body: { query, limit } })
export const rebuildRagIndex = () => writerJSON('/api/system/rag/reindex', { method: 'POST', body: {} })
export const rebuildCharacterAtlas = () => writerJSON('/api/system/characters/rebuild', { method: 'POST', body: {} })
export const fetchCharacterAtlasJob = () => fetchJSON('/api/system/characters/rebuild/status')

export function fetchFilesTree() {
    return fetchJSON('/api/files/tree')
}

export function fetchFileContent(path: string) {
    return fetchJSON('/api/files/read', { path })
}

export const saveProjectFile = (path: string, content: string, baseHash: string) => writerJSON('/api/writer/files', { method: 'PUT', body: { path, content, base_hash: baseHash } })

export function subscribeSSE(onMessage: EventHandler, handlers: { onOpen?: () => void; onError?: (error: Event) => void } = {}) {
    const { onOpen, onError } = handlers
    const eventSource = new EventSource(`${BASE}/api/events`)

    eventSource.onopen = () => {
        if (onOpen) onOpen()
    }

    eventSource.onmessage = event => {
        try {
            onMessage(JSON.parse(event.data))
        } catch { /* ignore non-JSON messages */ }
    }

    eventSource.onerror = error => {
        if (onError) onError(error)
    }

    return () => eventSource.close()
}

export async function fetchWriterCapabilities() {
    if (!writerCapabilitiesPromise) {
        writerCapabilitiesPromise = fetchJSON('/api/writer/capabilities').then(data => {
            writerCsrfToken = data.csrf_token || ''
            return data
        })
    }
    return writerCapabilitiesPromise
}

async function writerJSON(path: string, { method = 'GET', body }: { method?: string; body?: any } = {}) {
    const hasBody = body !== undefined
    const response = await fetch(`${BASE}${path}`, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
            ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
            ...(writerCsrfToken ? { 'X-CSRF-Token': writerCsrfToken } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
    })
    if (!response.ok) {
        let detail = `${response.status} ${response.statusText}`
        try {
            const payload = await response.json()
            detail = payload.detail || detail
        } catch { /* keep HTTP status */ }
        throw new Error(detail)
    }
    return response.json()
}

export const fetchWriterSettings = () => writerJSON('/api/writer/settings')
export const saveWriterSettings = body => writerJSON('/api/writer/settings', { method: 'PUT', body })
export const fetchWriterStyleProfile = () => writerJSON('/api/writer/style-profile')
export const saveWriterStyleProfile = body => writerJSON('/api/writer/style-profile', { method: 'PUT', body })
export const testWriterSettings = () => writerJSON('/api/writer/settings/test', { method: 'POST', body: {} })
export const testWriterRagSettings = target => writerJSON('/api/writer/settings/rag/test', { method: 'POST', body: { target } })
export const startWriterWorkflow = body => writerJSON('/api/writer/workflows', { method: 'POST', body })
export const fetchWriterWorkflow = id => writerJSON(`/api/writer/workflows/${id}`)
export const fetchWriterWorkflows = (limit = 100) => writerJSON(`/api/writer/workflows?limit=${encodeURIComponent(limit)}`)
export const fetchWriterChapters = () => writerJSON('/api/writer/chapters')
export const writerWorkflowAction = (id, action, payload = {}) => writerJSON(`/api/writer/workflows/${id}/actions`, { method: 'POST', body: { action, payload } })
export const fetchWriterDraft = chapter => writerJSON(`/api/writer/drafts/${chapter}`)
export const saveWriterDraft = (chapter, content, baseRevision) => writerJSON(`/api/writer/drafts/${chapter}`, { method: 'PUT', body: { content, base_revision: baseRevision } })
export const finalizeWriterDraft = (chapter, expectedRevision) => writerJSON(`/api/writer/drafts/${chapter}/finalize`, { method: 'POST', body: { expected_revision: expectedRevision } })
export const fetchWriterUsage = () => writerJSON('/api/writer/usage')
export const inspectExistingNovelProject = project_root => writerJSON('/api/writer/projects/inspect', { method: 'POST', body: { project_root } })
export const useExistingNovelProject = (project_root, repair = false) => writerJSON('/api/writer/projects/use', { method: 'POST', body: { project_root, repair } })

export async function uploadNovelImport(files: File[], options: { workspace_root: string; title_hint?: string; mode?: 'files' | 'md-directory' }, onProgress?: (progress: { uploaded: number; total: number; bytes: number; totalBytes: number }) => void) {
    if (!files.length) throw new Error('请先选择要导入的小说文件')
    await fetchWriterCapabilities()
    const ordered = [...files].sort((left, right) => {
        const leftPath = (left as File & { webkitRelativePath?: string }).webkitRelativePath || left.name
        const rightPath = (right as File & { webkitRelativePath?: string }).webkitRelativePath || right.name
        return leftPath.localeCompare(rightPath, 'zh-CN', { numeric: true, sensitivity: 'base' })
    })
    const totalBytes = ordered.reduce((sum, file) => sum + file.size, 0)
    if (ordered.length > 2000) throw new Error('单次最多导入 2000 个文件')
    if (totalBytes > 250 * 1024 * 1024) throw new Error('导入文件总大小不能超过 250 MB')
    const uploadId = crypto.randomUUID()
    let uploadedBytes = 0
    for (let index = 0; index < ordered.length; index += 1) {
        const file = ordered[index]
        const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
        const query = new URLSearchParams({
            upload_id: uploadId,
            index: String(index),
            total: String(ordered.length),
            name: file.name,
            relative_path: relativePath,
            import_mode: options.mode || 'files',
        })
        const response = await fetch(`${BASE}/api/writer/imports/files?${query}`, {
            method: 'POST', credentials: 'same-origin', body: file,
            headers: {
                'Content-Type': 'application/octet-stream',
                ...(writerCsrfToken ? { 'X-CSRF-Token': writerCsrfToken } : {}),
            },
        })
        if (!response.ok) {
            let detail = `${response.status} ${response.statusText}`
            try { detail = (await response.json()).detail || detail } catch { /* keep HTTP status */ }
            throw new Error(detail)
        }
        uploadedBytes += file.size
        onProgress?.({ uploaded: index + 1, total: ordered.length, bytes: uploadedBytes, totalBytes })
    }
    return writerJSON('/api/writer/imports/start', {
        method: 'POST',
        body: { upload_id: uploadId, workspace_root: options.workspace_root, title_hint: options.title_hint || '' },
    })
}

export const fetchAgentCapabilities = () => writerJSON('/api/agent/capabilities')
export const fetchAgentModels = () => writerJSON('/api/agent/models')
export const fetchAgentPreferences = () => writerJSON('/api/agent/preferences')
export const saveAgentPreferences = body => writerJSON('/api/agent/preferences', { method: 'PUT', body })
export const fetchAgentSessions = () => writerJSON('/api/agent/sessions')
export const createAgentSession = body => writerJSON('/api/agent/sessions', { method: 'POST', body })
export const fetchAgentSession = id => writerJSON(`/api/agent/sessions/${id}`)
export const deleteAgentSession = id => writerJSON(`/api/agent/sessions/${id}`, { method: 'DELETE' })
export const sendAgentMessage = (id, message) => writerJSON(`/api/agent/sessions/${id}/messages`, { method: 'POST', body: { message } })
export const setAgentSessionRag = (id, enabled) => writerJSON(`/api/agent/sessions/${id}/rag`, { method: 'PUT', body: { enabled } })
export const steerAgentSession = (id, message) => writerJSON(`/api/agent/sessions/${id}/steer`, { method: 'POST', body: { message } })
export const followUpAgentSession = (id, message) => writerJSON(`/api/agent/sessions/${id}/follow-up`, { method: 'POST', body: { message } })
export const abortAgentSession = id => writerJSON(`/api/agent/sessions/${id}/abort`, { method: 'POST', body: {} })
export const compactAgentSession = id => writerJSON(`/api/agent/sessions/${id}/compact`, { method: 'POST', body: {} })
export const fetchAgentApprovals = status => writerJSON(`/api/agent/approvals${status ? `?status=${encodeURIComponent(status)}` : ''}`)
export const resolveAgentApproval = (id, action) => writerJSON(`/api/agent/approvals/${id}/actions`, { method: 'POST', body: { action } })

export function subscribeAgentEvents(id, onMessage, onError, onOpen) {
    const source = new EventSource(`${BASE}/api/agent/sessions/${encodeURIComponent(id)}/events`)
    source.onopen = () => onOpen?.()
    source.onmessage = event => {
        try { onMessage(JSON.parse(event.data)) } catch { /* ignore malformed event */ }
    }
    source.onerror = error => onError?.(error)
    return () => source.close()
}

let writerEventSource: EventSource | null = null
const writerEventListeners = new Set<EventHandler>()

export function subscribeWriterEvents(onMessage: EventHandler) {
    writerEventListeners.add(onMessage)
    if (!writerEventSource) {
        writerEventSource = new EventSource(`${BASE}/api/writer/events`)
        writerEventSource.onmessage = event => {
            try {
                const payload = JSON.parse(event.data)
                writerEventListeners.forEach(listener => listener(payload))
            } catch { /* ignore */ }
        }
    }
    return () => {
        writerEventListeners.delete(onMessage)
        if (!writerEventListeners.size && writerEventSource) {
            writerEventSource.close()
            writerEventSource = null
        }
    }
}
