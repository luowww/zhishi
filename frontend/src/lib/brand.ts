/**
 * 前端品牌单一配置源（Single Source of Truth）。
 *
 * 界面展示名遵循公司规范词汇表（竹渐 / Zhujian）；
 * 后端 API 路径、Cookie 名称与 localStorage 历史键保持原样以确保 100% 兼容。
 */
export const BRAND_CONFIG = {
  name: "竹渐",
  englishName: "ZHUJIAN",
  tagline: "可验证的个人认知学习工作台",
  shortMark: "竹",
  assistantName: "Tina",
} as const
