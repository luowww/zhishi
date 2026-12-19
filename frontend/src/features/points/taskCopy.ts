/** 任务奖励文案（与云端 points_rewards.RULES 的 task_code 对齐；未知 code 不渲染）。 */

export interface TaskCopy {
  title: string
  description: string
  /** 客户端内「去完成」跳转；缺省则不显示跳转 */
  to?: string
  /** 活跃分钟类任务的目标分钟数 */
  minutes?: number
}

export const TASK_COPY: Record<string, TaskCopy> = {
  ai_chat: { title: "完成一次 AI 对话", description: "主动提问并收到完整回复。", to: "/tina" },
  upload_material: { title: "上传一份合规资料", description: "新资料通过校验并解析成功。", to: "/knowledge/upload" },
  generate_questions: { title: "出题一次", description: "从资料主动出题，并成功生成和保存至少一道题。", to: "/library" },
  complete_daily_plan: { title: "完成当日学习计划", description: "完成今天计划里的全部任务，完成后即可直接领取。", to: "/" },
  active_15m: { title: "有效使用满 15 分钟", description: "累计前台有效使用 15 分钟。", minutes: 15 },
  active_30m: { title: "有效使用满 30 分钟", description: "累计前台有效使用 30 分钟。", minutes: 30 },
  active_60m: { title: "有效使用满 60 分钟", description: "累计前台有效使用 60 分钟。", minutes: 60 },
  submit_practice: { title: "完成专题练习或交卷", description: "完成一套专题练习或试卷，提交有效结果。", to: "/practice" },
  open_canvas: { title: "使用画布", description: "在 AI 对话中主动打开一张已生成的画布。", to: "/tina" },
  set_goal: { title: "定一个目标", description: "请 Tina 帮你新建一个学习目标。", to: "/tina" },
  create_note: { title: "新建一篇笔记", description: "新建普通笔记并保存非空正文。", to: "/notes/new" },
  use_tip: { title: "使用 Tips", description: "将一张 Tip 插入笔记并保存。", to: "/notes" },
}

export const SOURCE_LABELS: Record<string, string> = {
  GIFT: "赠送",
  RECHARGE: "充值",
  MANUAL: "人工调整",
  TASK_REWARD: "任务奖励",
  REFUND: "返还",
}
