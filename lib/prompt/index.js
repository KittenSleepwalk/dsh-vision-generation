/** 提示词引擎入口：图片 / 视频 / 编辑 / 分镜 / 评估。 */

export { composeVideoPrompt, composeImagePrompt, composeEditPrompt, evaluateExisting, normalizeMode, defaultDurationFor, buildBeats, buildConstraints, checkConstraints, buildRepairFragment, formatScores, VIDEO_MODES, IMAGE_MODES } from './compose.js'
export { parseBrief, splitClauses, extractReferenceTokens, chineseNumber } from './parse.js'
export { evaluatePrompt, formatScores as formatScoresCore, METRIC_LABELS, familyOfMode } from './indicators.js'
export { planStoryboard } from './plan.js'
export { SHOTS, ANGLES, MOVES, STYLES, LIGHTING, QUALITY_WORDS, ATTRIBUTE_WORDS, ACTION_VERBS, CONTINUITY_WORDS, TIME_MARKERS, NEGATIVE_DEFAULTS } from './lexicon.js'
export { DIALECTS, DIALECT_LABELS, normalizeDialect, renderDialect, renderFramesPrompt, renderReferencePrompt, validateDialect, recommendDialect, fmtTime3, defaultAlignment } from './render.js'
