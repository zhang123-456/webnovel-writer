export interface StyleProfile {
  name: string
  summary: string
  narrative_voice: string
  sentence_rhythm: string
  dialogue_style: string
  description_style: string
  emotional_tone: string
  pacing: string
  vocabulary: string
  avoid_patterns: string
  custom_rules: string
  learned_from: string
  updated_at: string
}

export const EMPTY_STYLE_PROFILE: StyleProfile = {
  name: '默认文风', summary: '', narrative_voice: '', sentence_rhythm: '', dialogue_style: '',
  description_style: '', emotional_tone: '', pacing: '', vocabulary: '', avoid_patterns: '',
  custom_rules: '', learned_from: '', updated_at: '',
}

export function normalizeStyleProfile(value: unknown): StyleProfile {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const profile = { ...EMPTY_STYLE_PROFILE }
  for (const key of Object.keys(EMPTY_STYLE_PROFILE) as Array<keyof StyleProfile>) {
    profile[key] = String(source[key] ?? profile[key]).trim().slice(0, key === 'custom_rules' ? 12_000 : 4_000)
  }
  return profile
}

export function normalizeStylePatch(value: unknown): Partial<StyleProfile> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const result: Partial<StyleProfile> = {}
  for (const key of Object.keys(EMPTY_STYLE_PROFILE) as Array<keyof StyleProfile>) {
    if (key === 'updated_at' || source[key] === undefined) continue
    result[key] = String(source[key] ?? '').trim().slice(0, key === 'custom_rules' ? 12_000 : 4_000)
  }
  return result
}

export function formatStyleProfile(value: unknown): string {
  const profile = normalizeStyleProfile(value)
  const entries = [
    ['名称', profile.name], ['摘要', profile.summary], ['叙事视角', profile.narrative_voice],
    ['句式节奏', profile.sentence_rhythm], ['对话风格', profile.dialogue_style], ['描写方式', profile.description_style],
    ['情绪基调', profile.emotional_tone], ['剧情推进', profile.pacing], ['词汇偏好', profile.vocabulary],
    ['避免模式', profile.avoid_patterns], ['自定义规则', profile.custom_rules],
  ].filter(([, content]) => content)
  return entries.length ? `\n必须遵循当前项目文风档案：\n${entries.map(([label, content]) => `- ${label}：${content}`).join('\n')}\n` : ''
}
