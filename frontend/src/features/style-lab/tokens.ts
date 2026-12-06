export type PaletteId = "W0" | "V1" | "V2" | "V3" | "V4"
export type ElevationId = "S0" | "S1" | "S2" | "S3" | "S4"
export type TypographyId = "T0" | "T1" | "T2" | "T3"
export type PresetId = "W0" | "V1" | "V2" | "V3" | "V4"
export type ThemeMode = "light" | "dark"

export interface SemanticPalette {
  /** L0 画布大背景 */
  canvas: string
  /** 侧边栏底色 */
  sidebar: string
  /** 侧栏激活底 */
  sidebarActiveBg: string
  /** 侧栏激活文字 */
  sidebarActiveFg: string
  /** L1/L2 主卡片表层 */
  surface: string
  /** L3 内嵌次级表层 */
  surfaceSubtle: string
  /** 浮层/弹窗表层 */
  popover: string
  /** 主文字 */
  textPrimary: string
  /** 次级文字 */
  textSecondary: string
  /** 弱化/元信息文字 */
  textMuted: string
  /** 常规分割线/边框 */
  border: string
  /** 弱化边框 */
  borderSubtle: string
  /** 强交互边框 */
  borderStrong: string
  /** 品牌主色 */
  brand: string
  /** 品牌柔底 */
  brandSoft: string
  /** 品牌强调文字（高对比） */
  brandInk: string
  /** 第二/活力强调色 */
  accent: string
  /** 第二强调柔底 */
  accentSoft: string
  /** 主操作按钮底色 */
  actionBg: string
  /** 主操作按钮悬停 */
  actionHover: string
  /** 主操作按钮文字 */
  actionFg: string
  /** 语义状态色 */
  success: string
  successSoft: string
  warning: string
  warningSoft: string
  danger: string
  dangerSoft: string
  info: string
  infoSoft: string
  /** 可选：Hero 压场锚点卡（如 V4 深森绿锚点） */
  anchorBg?: string
  anchorFg?: string
  anchorSubtleFg?: string
  anchorAccent?: string
  anchorBorder?: string
}

export interface PaletteSpec {
  id: PaletteId
  shortName: string
  name: string
  origin: string
  tagline: string
  ctaPhilosophy: string
  darkBaseLabel: string
  light: SemanticPalette
  dark: SemanticPalette
}

export interface TieredRadiusSpec {
  /** L0 大区块外框容器 */
  container: number
  /** L1 Hero / 核心目标卡 */
  cardHero: number
  /** L2 常规业务信息卡 */
  card: number
  /** L3 卡片内嵌子块（严格小于 card） */
  nested: number
  /** L4 按钮 / 输入框控件 */
  control: number
  /** L5 徽章 / 状态胶囊 */
  chip: number
}

export interface TieredShadowSpec {
  l0Flat: string
  l1Card: string
  l2Float: string
  l3Overlay: string
  control: string
}

export interface ElevationSpec {
  id: ElevationId
  shortName: string
  name: string
  tagline: string
  borderStrategy: string
  cardBorderWidth: number
  glassHeader: boolean
  innerHighlight: boolean
  /** 是否采用原 Web 端全胶囊主/次按钮（rounded-full） */
  pillButtons?: boolean
  /** 是否采用原 Web 端无边框一体化顶栏 + 右侧圆角侧栏（rounded-r-workspace） */
  seamlessShell?: boolean
  radius: TieredRadiusSpec
  shadows: {
    light: TieredShadowSpec
    dark: TieredShadowSpec
  }
}

export interface TypographySpec {
  id: TypographyId
  shortName: string
  name: string
  tagline: string
  fontSans: string
  fontMono: string
  pageTitleSize: number
  pageTitleWeight: number
  pageTitleTracking: string
  heroTitleSize: number
  sectionTitleSize: number
  cardTitleSize: number
  kpiSize: number
  kpiWeight: number
  bodySize: number
  bodyLineHeight: number
  captionSize: number
  metaSize: number
  cardPadding: number
  sectionGap: number
  gridGap: number
  uppercaseMeta: boolean
}

export interface StylePreset {
  id: PresetId
  shortcut: "0" | "1" | "2" | "3" | "4"
  name: string
  subtitle: string
  badge: string
  paletteId: PaletteId
  elevationId: ElevationId
  typographyId: TypographyId
}

export interface ResolvedStyleConfig {
  mode: ThemeMode
  paletteSpec: PaletteSpec
  elevationSpec: ElevationSpec
  typographySpec: TypographySpec
  colors: SemanticPalette
  shadows: TieredShadowSpec
  radius: TieredRadiusSpec
  matchedPreset: StylePreset | null
  isCustomMix: boolean
  comboCode: string
}

/* ============================================================
   Axis 1: 配色体系（W0 原 Web 1:1 / V1 雾感进化 / V2 轻灰竹绿 / V3 瑞士精密 / V4 森绿锚点）
   ============================================================ */
export const PALETTES: Record<PaletteId, PaletteSpec> = {
  W0: {
    id: "W0",
    shortName: "原 Web 雾感",
    name: "W0 · 原 Web 端 1:1 复刻（Foggy 原版）",
    origin: "1:1 提取自 zhishi-web design-tokens.json + index.css",
    tagline: "原版暖纸底 #FAF9F8 + 标志性雾青 #7B9C9A（黑字胶囊主按钮）+ 极浅雾青柔底 #F3F6F5 + 暖橙点缀 #DD713C",
    ctaPhilosophy: "原 Web 雾青 #7B9C9A 实心全胶囊 + 纯黑字 #000000（对比度 7.12:1）",
    darkBaseLabel: "深岩灰 #111317 + 暗雾绿 #669984 黑字主按钮",
    light: {
      canvas: "#FAF9F8",
      sidebar: "#F6F5F3",
      sidebarActiveBg: "#FFFFFF",
      sidebarActiveFg: "#2D2A28",
      surface: "#FFFFFF",
      surfaceSubtle: "#F3F6F5",
      popover: "#FFFFFF",
      textPrimary: "#2D2A28",
      textSecondary: "#66615C",
      textMuted: "#7A7571",
      border: "#DFDCD8",
      borderSubtle: "#ECEAE7",
      borderStrong: "#CBC6C0",
      brand: "#7B9C9A",
      brandSoft: "#F3F6F5",
      brandInk: "#55716F",
      accent: "#DD713C",
      accentSoft: "#FAF2EE",
      actionBg: "#7B9C9A",
      actionHover: "#6A8987",
      actionFg: "#000000",
      success: "#1F7A45",
      successSoft: "#F2FBF5",
      warning: "#9B6408",
      warningSoft: "#FCF6EB",
      danger: "#B82121",
      dangerSoft: "#FCF2F2",
      info: "#1569BE",
      infoSoft: "#F0F7FE",
    },
    dark: {
      canvas: "#111317",
      sidebar: "#17191E",
      sidebarActiveBg: "#1C1E22",
      sidebarActiveFg: "#F4F3F1",
      surface: "#1C1E22",
      surfaceSubtle: "#232529",
      popover: "#1C1E22",
      textPrimary: "#F4F3F1",
      textSecondary: "#BBB9B4",
      textMuted: "#99968F",
      border: "#303236",
      borderSubtle: "#2C2D30",
      borderStrong: "#42454B",
      brand: "#669984",
      brandSoft: "#27352F",
      brandInk: "#7CA795",
      accent: "#D6855C",
      accentSoft: "#30231D",
      actionBg: "#669984",
      actionHover: "#73A590",
      actionFg: "#000000",
      success: "#40BF75",
      successSoft: "#1F2E25",
      warning: "#E89C30",
      warningSoft: "#31281B",
      danger: "#EA7A7A",
      dangerSoft: "#2E1F1F",
      info: "#61A6EC",
      infoSoft: "#1F262E",
    },
  },
  V1: {
    id: "V1",
    shortName: "雾感进化",
    name: "V1 · 雾感学术深青进化版",
    origin: "zhishi-web foggy 强化高对比改良",
    tagline: "暖灰纸底 #FAF9F8 + 深雾青品牌主色 #4F7673（白字）+ 暖橙点缀 #C65D28，比原 Web 更沉稳利落",
    ctaPhilosophy: "深雾青实心主按钮（白字），比原版 #7B9C9A+黑字 更偏工具沉稳感",
    darkBaseLabel: "深岩灰 #111317（柔和低眩光）",
    light: {
      canvas: "#FAF9F8",
      sidebar: "#F4F2EF",
      sidebarActiveBg: "#E9F0EE",
      sidebarActiveFg: "#2C4D4B",
      surface: "#FFFFFF",
      surfaceSubtle: "#F4F5F3",
      popover: "#FFFFFF",
      textPrimary: "#2D2A28",
      textSecondary: "#5E5954",
      textMuted: "#6F6A64",
      border: "#DFDCD8",
      borderSubtle: "#ECEAE7",
      borderStrong: "#C6C1BA",
      brand: "#4F7673",
      brandSoft: "#EDF3F2",
      brandInk: "#3B5E5B",
      accent: "#C65D28",
      accentSoft: "#FCF2EC",
      actionBg: "#4F7673",
      actionHover: "#3E615E",
      actionFg: "#FFFFFF",
      success: "#1F8A4D",
      successSoft: "#EAF6EF",
      warning: "#B8650A",
      warningSoft: "#FDF4E6",
      danger: "#C92A2A",
      dangerSoft: "#FDEEEE",
      info: "#246EB9",
      infoSoft: "#EDF5FC",
    },
    dark: {
      canvas: "#111317",
      sidebar: "#15181D",
      sidebarActiveBg: "#212E2A",
      sidebarActiveFg: "#A4D2C1",
      surface: "#1C1E22",
      surfaceSubtle: "#23262B",
      popover: "#22252A",
      textPrimary: "#F4F3F1",
      textSecondary: "#B9B6B0",
      textMuted: "#928F89",
      border: "#32353B",
      borderSubtle: "#282B30",
      borderStrong: "#474B54",
      brand: "#6AA48D",
      brandSoft: "#1E2D28",
      brandInk: "#8CC6AF",
      accent: "#E08B5E",
      accentSoft: "#2D221C",
      actionBg: "#6AA48D",
      actionHover: "#7DB69F",
      actionFg: "#0E1613",
      success: "#4CC37E",
      successSoft: "#1A2E23",
      warning: "#EAA33A",
      warningSoft: "#2E2517",
      danger: "#F06A6A",
      dangerSoft: "#311D1E",
      info: "#63A7EA",
      infoSoft: "#1A2838",
    },
  },
  V2: {
    id: "V2",
    shortName: "轻灰竹绿",
    name: "V2 · 轻灰竹绿精修版",
    origin: "当前 zhishi V2 升级",
    tagline: "微冷雾白 #F4F6F7 + 纯白悬浮卡 + 克制森绿 #1B412D 与亮绿 #1FA855 状态，中性深炭主按钮不刺眼",
    ctaPhilosophy: "中性深炭 #14191D 主按钮（悬停转森绿），把绿色留给进度与完成态",
    darkBaseLabel: "极黑 #080808（高对比透白细边）",
    light: {
      canvas: "#F4F6F7",
      sidebar: "#F8F9FA",
      sidebarActiveBg: "#E6EFEA",
      sidebarActiveFg: "#1B412D",
      surface: "#FFFFFF",
      surfaceSubtle: "#EEF1F3",
      popover: "#FFFFFF",
      textPrimary: "#11181C",
      textSecondary: "#47555F",
      textMuted: "#5F6E78",
      border: "#DCE2E6",
      borderSubtle: "#E7ECEF",
      borderStrong: "#BFC9D0",
      brand: "#1B412D",
      brandSoft: "#E7F0EA",
      brandInk: "#1B412D",
      accent: "#1FA855",
      accentSoft: "#E8F7EE",
      actionBg: "#14191D",
      actionHover: "#1B412D",
      actionFg: "#FFFFFF",
      success: "#15803D",
      successSoft: "#E9F7EE",
      warning: "#B45309",
      warningSoft: "#FEF3E6",
      danger: "#D71019",
      dangerSoft: "#FDECEC",
      info: "#0E7490",
      infoSoft: "#E8F6FA",
    },
    dark: {
      canvas: "#080808",
      sidebar: "#0D0E10",
      sidebarActiveBg: "#14271C",
      sidebarActiveFg: "#6EE091",
      surface: "#131517",
      surfaceSubtle: "#1B1E21",
      popover: "#181B1E",
      textPrimary: "#F3F5F6",
      textSecondary: "#A5B0B8",
      textMuted: "#849099",
      border: "#292D31",
      borderSubtle: "#1F2326",
      borderStrong: "#40464D",
      brand: "#47C86D",
      brandSoft: "#14291C",
      brandInk: "#5ED681",
      accent: "#47C86D",
      accentSoft: "#14291C",
      actionBg: "#F3F5F6",
      actionHover: "#DCE2E6",
      actionFg: "#080808",
      success: "#47C86D",
      successSoft: "#13291B",
      warning: "#F5A524",
      warningSoft: "#2D210E",
      danger: "#FF6B73",
      dangerSoft: "#331619",
      info: "#38BDF8",
      infoSoft: "#102836",
    },
  },
  V3: {
    id: "V3",
    shortName: "瑞士精密",
    name: "V3 · 瑞士精密发丝线",
    origin: "融合 Web D2 冷雾 + D3 瑞士仪器",
    tagline: "极净冷白 #F1F3F5 与银灰发丝边框 + 极黑主操作 + 极小面积高纯度语义色（正红断点/青绿达标）",
    ctaPhilosophy: "纯黑 #111315 仪器级主按钮，状态色仅出现在小徽章与断点提示",
    darkBaseLabel: "深石墨 #0F1013（中性冷静线框）",
    light: {
      canvas: "#F1F3F5",
      sidebar: "#F7F8FA",
      sidebarActiveBg: "#E6E9EE",
      sidebarActiveFg: "#111315",
      surface: "#FFFFFF",
      surfaceSubtle: "#F4F6F8",
      popover: "#FFFFFF",
      textPrimary: "#111315",
      textSecondary: "#4B515A",
      textMuted: "#646B76",
      border: "#D2D7DE",
      borderSubtle: "#E2E6EC",
      borderStrong: "#AEB6C2",
      brand: "#111315",
      brandSoft: "#ECEFF3",
      brandInk: "#111315",
      accent: "#D71019",
      accentSoft: "#FDEBED",
      actionBg: "#111315",
      actionHover: "#262A30",
      actionFg: "#FFFFFF",
      success: "#12804A",
      successSoft: "#E8F6EE",
      warning: "#B45309",
      warningSoft: "#FEF3E6",
      danger: "#D71019",
      dangerSoft: "#FDEBED",
      info: "#3B5BDB",
      infoSoft: "#EDF0FD",
    },
    dark: {
      canvas: "#0F1013",
      sidebar: "#131519",
      sidebarActiveBg: "#22262E",
      sidebarActiveFg: "#F5F7FA",
      surface: "#17191E",
      surfaceSubtle: "#1E2128",
      popover: "#1C1F26",
      textPrimary: "#F5F7FA",
      textSecondary: "#A7AFBC",
      textMuted: "#848D9B",
      border: "#2E333D",
      borderSubtle: "#23272F",
      borderStrong: "#495160",
      brand: "#F5F7FA",
      brandSoft: "#232730",
      brandInk: "#F5F7FA",
      accent: "#FF5C66",
      accentSoft: "#33171B",
      actionBg: "#F5F7FA",
      actionHover: "#DFE4EC",
      actionFg: "#0F1013",
      success: "#3CD07E",
      successSoft: "#142A1E",
      warning: "#F5A524",
      warningSoft: "#2E2210",
      danger: "#FF5C66",
      dangerSoft: "#33171B",
      info: "#748FFC",
      infoSoft: "#1B213A",
    },
  },
  V4: {
    id: "V4",
    shortName: "森绿锚点",
    name: "V4 · 森绿锚点柔光 Bento",
    origin: "融合 Web D1 竹韵森林 + D4 极黑透白",
    tagline: "雾绿呼吸画布 #EDF3EE + 深森绿 #1B412D 品牌压场目标卡 + 亮绿进度高光，品牌识别度最强",
    ctaPhilosophy: "深森绿 #1B412D 主操作（暗色切亮绿 #47C86D），强化竹渐品牌记忆",
    darkBaseLabel: "极黑 #080808 + 透白微光层",
    light: {
      canvas: "#EDF3EE",
      sidebar: "#E5EFE7",
      sidebarActiveBg: "#1B412D",
      sidebarActiveFg: "#F3F8F4",
      surface: "#FFFFFF",
      surfaceSubtle: "#F3F7F4",
      popover: "#FFFFFF",
      textPrimary: "#12241A",
      textSecondary: "#3F594A",
      textMuted: "#546D5F",
      border: "#CFDDD3",
      borderSubtle: "#DEE9E1",
      borderStrong: "#A8C0B0",
      brand: "#1B412D",
      brandSoft: "#E1EFE5",
      brandInk: "#1B412D",
      accent: "#219A36",
      accentSoft: "#E6F7E9",
      actionBg: "#1B412D",
      actionHover: "#133021",
      actionFg: "#FFFFFF",
      success: "#17823B",
      successSoft: "#E6F7EC",
      warning: "#B45309",
      warningSoft: "#FEF3E6",
      danger: "#C92A2A",
      dangerSoft: "#FDEEEE",
      info: "#0E7490",
      infoSoft: "#E8F6FA",
      anchorBg: "#1B412D",
      anchorFg: "#F4FAF6",
      anchorSubtleFg: "#C2DACA",
      anchorAccent: "#47D66E",
      anchorBorder: "#295C41",
    },
    dark: {
      canvas: "#080808",
      sidebar: "#0C0F0D",
      sidebarActiveBg: "#163122",
      sidebarActiveFg: "#72E294",
      surface: "#121614",
      surfaceSubtle: "#1A201D",
      popover: "#171C19",
      textPrimary: "#EDF2EE",
      textSecondary: "#A7B8AD",
      textMuted: "#84968B",
      border: "#28332C",
      borderSubtle: "#1E2621",
      borderStrong: "#3D4F44",
      brand: "#47C86D",
      brandSoft: "#152C1E",
      brandInk: "#66DC89",
      accent: "#47C86D",
      accentSoft: "#152C1E",
      actionBg: "#47C86D",
      actionHover: "#5CD580",
      actionFg: "#071A0E",
      success: "#47C86D",
      successSoft: "#142B1D",
      warning: "#F5A524",
      warningSoft: "#2C210F",
      danger: "#FF6B73",
      dangerSoft: "#33161A",
      info: "#38BDF8",
      infoSoft: "#112836",
      anchorBg: "#153222",
      anchorFg: "#F2FAF5",
      anchorSubtleFg: "#B8D6C3",
      anchorAccent: "#47C86D",
      anchorBorder: "#255239",
    },
  },
}

/* ============================================================
   Axis 2: 6 级语义圆角与 L0~L3 海拔阴影（严格遵守 外角 > 内角）
   ============================================================ */
export const ELEVATIONS: Record<ElevationId, ElevationSpec> = {
  S0: {
    id: "S0",
    shortName: "原 Web 1:1",
    name: "S0 · 原 Web 端 1:1（24px 大圆角卡 + 纯白侧栏浮卡 + 全胶囊）",
    tagline: "完整复刻 zhishi-web 实际渲染：24px 业务主卡 / 20px 侧栏浮卡 / 12px 控件内嵌 / 全胶囊按钮 + 无边框一体化壳层",
    borderStrategy: "弱暖边 #ECEAE7 + 轻弥散 shadow-sm + 全胶囊按钮",
    cardBorderWidth: 1,
    glassHeader: false,
    innerHighlight: false,
    pillButtons: true,
    seamlessShell: true,
    radius: {
      container: 28,
      cardHero: 24,
      card: 20,
      nested: 12,
      control: 12,
      chip: 999,
    },
    shadows: {
      light: {
        l0Flat: "none",
        l1Card: "0 2px 8px rgba(45, 42, 40, 0.05)",
        l2Float: "0 4px 20px -2px rgba(45, 42, 40, 0.07)",
        l3Overlay: "0 16px 48px -12px rgba(45, 42, 40, 0.18)",
        control: "0 1px 2px rgba(45, 42, 40, 0.045)",
      },
      dark: {
        l0Flat: "none",
        l1Card: "0 1px 2px rgba(0, 0, 0, 0.24)",
        l2Float: "0 14px 34px rgba(0, 0, 0, 0.28), 0 2px 8px rgba(0, 0, 0, 0.18)",
        l3Overlay: "0 24px 70px rgba(0, 0, 0, 0.36), 0 8px 24px rgba(0, 0, 0, 0.22)",
        control: "0 1px 2px rgba(0, 0, 0, 0.30)",
      },
    },
  },
  S1: {
    id: "S1",
    shortName: "温润嵌套",
    name: "S1 · 温润嵌套（圆角矩形控件版）",
    tagline: "6 级大跨度圆角 24/20/14/8/10/999px + 暖柔双层弥散阴影，控件保持 10px 圆角矩形更贴近桌面客户端",
    borderStrategy: "弱描边 + L1~L3 双层弥散阴影主控层级",
    cardBorderWidth: 1,
    glassHeader: true,
    innerHighlight: false,
    radius: {
      container: 24,
      cardHero: 20,
      card: 14,
      nested: 8,
      control: 10,
      chip: 999,
    },
    shadows: {
      light: {
        l0Flat: "none",
        l1Card: "0 1px 2px rgba(45, 42, 40, 0.05), 0 2px 8px rgba(45, 42, 40, 0.035)",
        l2Float: "0 10px 28px -8px rgba(45, 42, 40, 0.10), 0 2px 6px -1px rgba(45, 42, 40, 0.045)",
        l3Overlay: "0 20px 48px -12px rgba(45, 42, 40, 0.18), 0 4px 12px -2px rgba(45, 42, 40, 0.06)",
        control: "0 1px 2px rgba(45, 42, 40, 0.05)",
      },
      dark: {
        l0Flat: "none",
        l1Card: "0 1px 3px rgba(0, 0, 0, 0.34)",
        l2Float: "0 14px 34px -6px rgba(0, 0, 0, 0.44), 0 2px 8px rgba(0, 0, 0, 0.24)",
        l3Overlay: "0 24px 64px -10px rgba(0, 0, 0, 0.62), 0 6px 18px rgba(0, 0, 0, 0.30)",
        control: "0 1px 2px rgba(0, 0, 0, 0.35)",
      },
    },
  },
  S2: {
    id: "S2",
    shortName: "现代克制",
    name: "S2 · 现代克制（竹渐 V2 精修档）",
    tagline: "均衡圆角 20/16/12/8/8/999px + 1px 轻发丝边 + 微弥散卡片投影，耐看无多余装饰",
    borderStrategy: "1px 轻发丝边 + 轻弥散投影协同",
    cardBorderWidth: 1,
    glassHeader: true,
    innerHighlight: false,
    radius: {
      container: 20,
      cardHero: 16,
      card: 12,
      nested: 8,
      control: 8,
      chip: 999,
    },
    shadows: {
      light: {
        l0Flat: "none",
        l1Card: "0 1px 3px rgba(17, 24, 28, 0.055), 0 1px 2px -1px rgba(17, 24, 28, 0.035)",
        l2Float: "0 8px 22px -6px rgba(17, 24, 28, 0.09), 0 2px 6px -2px rgba(17, 24, 28, 0.04)",
        l3Overlay: "0 18px 42px -10px rgba(17, 24, 28, 0.16), 0 4px 12px -2px rgba(17, 24, 28, 0.05)",
        control: "0 1px 2px rgba(17, 24, 28, 0.04)",
      },
      dark: {
        l0Flat: "none",
        l1Card: "inset 0 1px 0 rgba(255, 255, 255, 0.03), 0 2px 10px rgba(0, 0, 0, 0.46)",
        l2Float: "inset 0 1px 0 rgba(255, 255, 255, 0.045), 0 12px 30px -6px rgba(0, 0, 0, 0.60)",
        l3Overlay: "inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 22px 52px -8px rgba(0, 0, 0, 0.78)",
        control: "0 1px 2px rgba(0, 0, 0, 0.42)",
      },
    },
  },
  S3: {
    id: "S3",
    shortName: "精密发丝",
    name: "S3 · 精密发丝线（瑞士/Linear 档）",
    tagline: "锐利克制圆角 16/12/10/6/6/6px + L1 几乎零弥散阴影，全靠 1px 高精度线框与明度阶梯分层",
    borderStrategy: "清晰 1px 线框主导，仅 L2/L3 保留极收敛浮影",
    cardBorderWidth: 1,
    glassHeader: false,
    innerHighlight: false,
    radius: {
      container: 16,
      cardHero: 12,
      card: 10,
      nested: 6,
      control: 6,
      chip: 6,
    },
    shadows: {
      light: {
        l0Flat: "none",
        l1Card: "none",
        l2Float: "0 4px 12px -4px rgba(17, 19, 21, 0.07)",
        l3Overlay: "0 14px 34px -8px rgba(17, 19, 21, 0.14), 0 2px 6px rgba(17, 19, 21, 0.05)",
        control: "none",
      },
      dark: {
        l0Flat: "none",
        l1Card: "none",
        l2Float: "0 6px 18px -4px rgba(0, 0, 0, 0.45)",
        l3Overlay: "0 18px 44px -8px rgba(0, 0, 0, 0.68)",
        control: "none",
      },
    },
  },
  S4: {
    id: "S4",
    shortName: "柔光圆润",
    name: "S4 · 柔光大圆角（森绿 Bento 档）",
    tagline: "饱满柔和圆角 28/22/16/10/10/999px + 顶边 1px 柔光内高光 + 呼吸感悬浮投影",
    borderStrategy: "柔和淡边 + 顶边内高光 + 宽幅呼吸悬浮影",
    cardBorderWidth: 1,
    glassHeader: true,
    innerHighlight: true,
    radius: {
      container: 28,
      cardHero: 22,
      card: 16,
      nested: 10,
      control: 10,
      chip: 999,
    },
    shadows: {
      light: {
        l0Flat: "none",
        l1Card: "0 2px 10px -2px rgba(27, 65, 45, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.92)",
        l2Float: "0 16px 36px -10px rgba(27, 65, 45, 0.13), 0 3px 10px -2px rgba(27, 65, 45, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.95)",
        l3Overlay: "0 24px 56px -12px rgba(27, 65, 45, 0.20), 0 6px 16px -4px rgba(27, 65, 45, 0.07)",
        control: "0 1px 3px rgba(27, 65, 45, 0.06)",
      },
      dark: {
        l0Flat: "none",
        l1Card: "0 2px 12px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.07)",
        l2Float: "0 18px 44px -8px rgba(0, 0, 0, 0.62), inset 0 1px 0 rgba(255, 255, 255, 0.10)",
        l3Overlay: "0 28px 68px -10px rgba(0, 0, 0, 0.80), inset 0 1px 0 rgba(255, 255, 255, 0.12)",
        control: "0 2px 6px rgba(0, 0, 0, 0.45)",
      },
    },
  },
}

/* ============================================================
   Axis 3: 排版字阶与留白密度（T0 原 Web 28px / T1 学术舒展 / T2 现代均衡 / T3 精密仪表）
   ============================================================ */
export const TYPOGRAPHIES: Record<TypographyId, TypographySpec> = {
  T0: {
    id: "T0",
    shortName: "原 Web 28px",
    name: "T0 · 原 Web 端字阶（Noto Sans SC · 28/20/16/15px）",
    tagline: "1:1 对齐 zhishi-web：主标题 28px/700、区块标题 20px、卡标题 16px、正文 15px/1.6、24px 舒展卡内边距",
    fontSans: '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif',
    fontMono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
    pageTitleSize: 28,
    pageTitleWeight: 700,
    pageTitleTracking: "-0.02em",
    heroTitleSize: 18,
    sectionTitleSize: 20,
    cardTitleSize: 16,
    kpiSize: 26,
    kpiWeight: 700,
    bodySize: 15,
    bodyLineHeight: 1.6,
    captionSize: 13,
    metaSize: 12,
    cardPadding: 24,
    sectionGap: 24,
    gridGap: 16,
    uppercaseMeta: false,
  },
  T1: {
    id: "T1",
    shortName: "学术舒展",
    name: "T1 · 学术舒展（阅读呼吸感）",
    tagline: "主标题 26px/700、卡标题 16px、正文 15px/1.65、22px 宽裕卡内边距，最适合长时阅读沉心学习",
    fontSans: '"Noto Sans SC", "PingFang SC", "Inter", "Microsoft YaHei UI", system-ui, sans-serif',
    fontMono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
    pageTitleSize: 26,
    pageTitleWeight: 700,
    pageTitleTracking: "-0.02em",
    heroTitleSize: 19,
    sectionTitleSize: 16,
    cardTitleSize: 16,
    kpiSize: 28,
    kpiWeight: 700,
    bodySize: 15,
    bodyLineHeight: 1.65,
    captionSize: 13.5,
    metaSize: 12,
    cardPadding: 22,
    sectionGap: 24,
    gridGap: 16,
    uppercaseMeta: false,
  },
  T2: {
    id: "T2",
    shortName: "现代均衡",
    name: "T2 · 现代均衡（客户端推荐）",
    tagline: "主标题 22px/600、KPI 30px 等宽数字、正文 14.5px/1.55、18px 均衡内边距，信息效率与护眼最佳平衡",
    fontSans: '"Inter", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif',
    fontMono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
    pageTitleSize: 22,
    pageTitleWeight: 600,
    pageTitleTracking: "-0.015em",
    heroTitleSize: 17.5,
    sectionTitleSize: 15,
    cardTitleSize: 15,
    kpiSize: 30,
    kpiWeight: 600,
    bodySize: 14.5,
    bodyLineHeight: 1.55,
    captionSize: 13,
    metaSize: 11.5,
    cardPadding: 18,
    sectionGap: 20,
    gridGap: 13,
    uppercaseMeta: false,
  },
  T3: {
    id: "T3",
    shortName: "精密仪表",
    name: "T3 · 精密仪表（高密度工具）",
    tagline: "紧致 14px 内边距 + 强化 32px 等宽 KPI 读数 + 紧凑元信息字距，突出可验证认知状态的数据精准感",
    fontSans: '"Inter", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", system-ui, sans-serif',
    fontMono: '"JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
    pageTitleSize: 20,
    pageTitleWeight: 600,
    pageTitleTracking: "-0.02em",
    heroTitleSize: 16,
    sectionTitleSize: 14,
    cardTitleSize: 14,
    kpiSize: 32,
    kpiWeight: 600,
    bodySize: 14,
    bodyLineHeight: 1.5,
    captionSize: 12.5,
    metaSize: 11,
    cardPadding: 14,
    sectionGap: 16,
    gridGap: 10,
    uppercaseMeta: true,
  },
}

/* ============================================================
   5 套完整综合方案预设（快捷键 0 / 1 / 2 / 3 / 4）
   ============================================================ */
export const STYLE_PRESETS: StylePreset[] = [
  {
    id: "W0",
    shortcut: "0",
    name: "W0 · 原 Web 端 1:1",
    subtitle: "W0 雾青黑字 + S0 全胶囊/无缝壳 + T0 28px 原版",
    badge: "原 Web 复刻",
    paletteId: "W0",
    elevationId: "S0",
    typographyId: "T0",
  },
  {
    id: "V1",
    shortcut: "1",
    name: "V1 · 雾感学术进化",
    subtitle: "V1 暖灰深青 + S1 温润嵌套 + T1 学术舒展",
    badge: "Web 改良",
    paletteId: "V1",
    elevationId: "S1",
    typographyId: "T1",
  },
  {
    id: "V2",
    shortcut: "2",
    name: "V2 · 轻灰竹绿精修",
    subtitle: "V2 冷雾竹绿 + S2 现代克制 + T2 现代均衡",
    badge: "客户端主推",
    paletteId: "V2",
    elevationId: "S2",
    typographyId: "T2",
  },
  {
    id: "V3",
    shortcut: "3",
    name: "V3 · 瑞士精密发丝",
    subtitle: "V3 冷白发丝 + S3 精密锐利 + T3 精密仪表",
    badge: "极致工具",
    paletteId: "V3",
    elevationId: "S3",
    typographyId: "T3",
  },
  {
    id: "V4",
    shortcut: "4",
    name: "V4 · 森绿锚点 Bento",
    subtitle: "V4 雾绿压场 + S4 柔光圆润 + T2 现代均衡",
    badge: "强品牌感",
    paletteId: "V4",
    elevationId: "S4",
    typographyId: "T2",
  },
]

export function getPreset(id: PresetId): StylePreset {
  return STYLE_PRESETS.find((p) => p.id === id) ?? STYLE_PRESETS[0]
}

export function resolveStyleConfig(
  paletteId: PaletteId,
  elevationId: ElevationId,
  typographyId: TypographyId,
  mode: ThemeMode,
): ResolvedStyleConfig {
  const paletteSpec = PALETTES[paletteId]
  const elevationSpec = ELEVATIONS[elevationId]
  const typographySpec = TYPOGRAPHIES[typographyId]
  const matchedPreset =
    STYLE_PRESETS.find(
      (p) =>
        p.paletteId === paletteId &&
        p.elevationId === elevationId &&
        p.typographyId === typographyId,
    ) ?? null

  return {
    mode,
    paletteSpec,
    elevationSpec,
    typographySpec,
    colors: paletteSpec[mode],
    shadows: elevationSpec.shadows[mode],
    radius: elevationSpec.radius,
    matchedPreset,
    isCustomMix: !matchedPreset,
    comboCode: `${paletteId}+${elevationId}+${typographyId}`,
  }
}

/* ============================================================
   颜色转换 & WCAG 对比度计算
   ============================================================ */
export function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim()
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean
  const num = Number.parseInt(full, 16)
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255]
}

export function hexToRgbTriplet(hex: string): string {
  const [r, g, b] = parseHexToRgb(hex)
  return `${r} ${g} ${b}`
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const lin = [r, g, b].map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(parseHexToRgb(fgHex))
  const l2 = relativeLuminance(parseHexToRgb(bgHex))
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2))
}

/* ============================================================
   导出终版组合规格（JSON + CSS 变量草稿）
   ============================================================ */
export function buildCssVariablesSnippet(config: ResolvedStyleConfig): string {
  const { paletteSpec, elevationSpec, typographySpec } = config
  const l = paletteSpec.light
  const d = paletteSpec.dark
  const r = elevationSpec.radius
  const sl = elevationSpec.shadows.light
  const sd = elevationSpec.shadows.dark

  return `/* 竹渐 Style Lab 选定组合：${config.comboCode} (${paletteSpec.shortName} × ${elevationSpec.shortName} × ${typographySpec.shortName}) */
:root {
  /* 6 级语义圆角（外角严格大于内角） */
  --radius-container: ${r.container}px;
  --radius-card-hero: ${r.cardHero}px;
  --radius-card: ${r.card}px;
  --radius-nested: ${r.nested}px;
  --radius-control: ${elevationSpec.pillButtons ? "9999px" : `${r.control}px`};
  --radius-chip: ${r.chip}px;

  /* 排版与留白 */
  --font-sans: ${typographySpec.fontSans};
  --font-mono: ${typographySpec.fontMono};
  --text-page-title: ${typographySpec.pageTitleSize}px;
  --text-kpi: ${typographySpec.kpiSize}px;
  --text-body: ${typographySpec.bodySize}px;
  --card-padding: ${typographySpec.cardPadding}px;

  /* Light 配色与海拔阴影 */
  --paper: ${l.canvas};
  --sidebar-bg: ${l.sidebar};
  --surface: ${l.surface};
  --surface-soft: ${l.surfaceSubtle};
  --ink: ${l.textPrimary};
  --ink-soft: ${l.textSecondary};
  --ink-disabled: ${l.textMuted};
  --line: ${l.border};
  --line-light: ${l.borderSubtle};
  --sea: ${l.brandInk};
  --sea-bright: ${l.brand};
  --ember: ${l.accent};
  --action-bg: ${l.actionBg};
  --action-fg: ${l.actionFg};
  --elevation-l0: ${sl.l0Flat};
  --elevation-l1: ${sl.l1Card};
  --elevation-l2: ${sl.l2Float};
  --elevation-l3: ${sl.l3Overlay};
}

.dark {
  --paper: ${d.canvas};
  --sidebar-bg: ${d.sidebar};
  --surface: ${d.surface};
  --surface-soft: ${d.surfaceSubtle};
  --ink: ${d.textPrimary};
  --ink-soft: ${d.textSecondary};
  --ink-disabled: ${d.textMuted};
  --line: ${d.border};
  --line-light: ${d.borderSubtle};
  --sea: ${d.brandInk};
  --sea-bright: ${d.brand};
  --ember: ${d.accent};
  --action-bg: ${d.actionBg};
  --action-fg: ${d.actionFg};
  --elevation-l0: ${sd.l0Flat};
  --elevation-l1: ${sd.l1Card};
  --elevation-l2: ${sd.l2Float};
  --elevation-l3: ${sd.l3Overlay};
}`
}

export function buildExportSpec(config: ResolvedStyleConfig): string {
  const payload = {
    comboCode: config.comboCode,
    presetName: config.matchedPreset?.name ?? "自定义三轴混搭",
    axes: {
      palette: {
        id: config.paletteSpec.id,
        name: config.paletteSpec.name,
        origin: config.paletteSpec.origin,
      },
      elevation: {
        id: config.elevationSpec.id,
        name: config.elevationSpec.name,
        radius: config.elevationSpec.radius,
        pillButtons: Boolean(config.elevationSpec.pillButtons),
        seamlessShell: Boolean(config.elevationSpec.seamlessShell),
        borderStrategy: config.elevationSpec.borderStrategy,
      },
      typography: {
        id: config.typographySpec.id,
        name: config.typographySpec.name,
        pageTitleSize: config.typographySpec.pageTitleSize,
        kpiSize: config.typographySpec.kpiSize,
        bodySize: config.typographySpec.bodySize,
        cardPadding: config.typographySpec.cardPadding,
      },
    },
    light: config.paletteSpec.light,
    dark: config.paletteSpec.dark,
    shadows: config.elevationSpec.shadows,
  }
  return JSON.stringify(payload, null, 2)
}
