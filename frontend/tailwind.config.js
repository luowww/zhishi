/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class"],
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // 竹渐 Scheme C「雾感学术 × 无框桌面 × iOS 26 双层玻璃」冻结令牌
        // 所有主色走 rgb(var(--x-rgb) / <alpha-value>)，支持 /xx 透明度修饰符。
        shell: "rgb(var(--shell-rgb) / <alpha-value>)",
        "ios-grouped": "rgb(var(--ios-grouped-rgb) / <alpha-value>)",
        "ios-card": "rgb(var(--ios-card-rgb) / <alpha-value>)",
        "hover-soft": "rgb(var(--hover-soft-rgb) / <alpha-value>)",
        "active-nav": "rgb(var(--active-nav-rgb) / <alpha-value>)",
        ink: {
          DEFAULT: "rgb(var(--ink-rgb) / <alpha-value>)",
          soft: "rgb(var(--ink-soft-rgb) / <alpha-value>)",
          disabled: "rgb(var(--ink-disabled-rgb) / <alpha-value>)",
          quaternary: "var(--ink-quaternary)",
          primary: "rgb(var(--ink-rgb) / <alpha-value>)",
          secondary: "rgb(var(--ink-soft-rgb) / <alpha-value>)",
          tertiary: "rgb(var(--ink-disabled-rgb) / <alpha-value>)",
        },
        // L0 画布 & L2 内嵌次级面
        paper: {
          DEFAULT: "rgb(var(--paper-rgb) / <alpha-value>)",
          2: "rgb(var(--paper-2-rgb) / <alpha-value>)",
          deep: "rgb(var(--paper-deep-rgb) / <alpha-value>)",
        },
        // L1 悬浮卡片 / 抬升工作面
        surface: {
          DEFAULT: "rgb(var(--surface-rgb) / <alpha-value>)",
          subtle: "rgb(var(--surface-subtle-rgb) / <alpha-value>)",
          soft: "rgb(var(--surface-soft-rgb) / <alpha-value>)",
          elevated: "rgb(var(--popover-rgb) / <alpha-value>)",
          hover: "var(--surface-hover)",
        },
        // 品牌雾青（sea 为高对比文字色，sea-bright 为实心主色）
        sea: {
          DEFAULT: "rgb(var(--sea-rgb) / <alpha-value>)",
          bright: "rgb(var(--sea-bright-rgb) / <alpha-value>)",
          subtle: "var(--sea-subtle)",
        },
        // 点缀暖橙
        ember: {
          DEFAULT: "rgb(var(--ember-rgb) / <alpha-value>)",
          subtle: "var(--ember-subtle)",
        },
        // 主操作按钮（雾青实心 + 纯黑字 7.06:1）
        action: {
          DEFAULT: "rgb(var(--action-bg-rgb) / <alpha-value>)",
          hover: "rgb(var(--action-hover-rgb) / <alpha-value>)",
          foreground: "rgb(var(--action-fg-rgb) / <alpha-value>)",
        },
        mist: "rgb(var(--mist-rgb) / <alpha-value>)",
        // 描边
        line: {
          DEFAULT: "var(--line)",
          light: "var(--line-light)",
          soft: "var(--line-light)",
          strong: "var(--line-strong)",
        },
        // 语义色
        success: {
          DEFAULT: "rgb(var(--success-rgb) / <alpha-value>)",
          soft: "var(--success-soft)",
          foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "rgb(var(--warning-rgb) / <alpha-value>)",
          soft: "var(--warning-soft)",
          foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        },
        danger: {
          DEFAULT: "rgb(var(--danger-rgb) / <alpha-value>)",
          soft: "var(--danger-soft)",
          foreground: "#FFFFFF",
        },
        info: {
          DEFAULT: "rgb(var(--info-rgb) / <alpha-value>)",
          soft: "var(--info-soft)",
          foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        },
        // 兼容 shadcn 令牌
        border: "var(--line)",
        input: "rgb(var(--input-rgb) / <alpha-value>)",
        ring: "rgb(var(--sea-bright-rgb) / <alpha-value>)",
        background: "rgb(var(--paper-rgb) / <alpha-value>)",
        foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        bg: "rgb(var(--paper-rgb) / <alpha-value>)",
        primary: {
          DEFAULT: "rgb(var(--action-bg-rgb) / <alpha-value>)",
          hover: "rgb(var(--action-hover-rgb) / <alpha-value>)",
          active: "rgb(var(--action-hover-rgb) / <alpha-value>)",
          foreground: "rgb(var(--primary-fg-rgb) / <alpha-value>)",
          soft: "var(--sea-subtle)",
        },
        secondary: {
          DEFAULT: "rgb(var(--paper-2-rgb) / <alpha-value>)",
          foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        },
        muted: {
          DEFAULT: "rgb(var(--paper-2-rgb) / <alpha-value>)",
          foreground: "rgb(var(--ink-soft-rgb) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "var(--sea-subtle)",
          foreground: "rgb(var(--sea-rgb) / <alpha-value>)",
        },
        destructive: {
          DEFAULT: "rgb(var(--danger-rgb) / <alpha-value>)",
          foreground: "#FFFFFF",
        },
        card: {
          DEFAULT: "rgb(var(--surface-rgb) / <alpha-value>)",
          elevated: "rgb(var(--surface-rgb) / <alpha-value>)",
          foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        },
        popover: {
          DEFAULT: "rgb(var(--popover-rgb) / <alpha-value>)",
          foreground: "rgb(var(--ink-rgb) / <alpha-value>)",
        },
        sidebar: {
          DEFAULT: "rgb(var(--sidebar-rgb) / <alpha-value>)",
          foreground: "rgb(var(--ink-soft-rgb) / <alpha-value>)",
          primary: "rgb(var(--action-bg-rgb) / <alpha-value>)",
          "primary-foreground": "rgb(var(--primary-fg-rgb) / <alpha-value>)",
          accent: "var(--sidebar-active-bg)",
          "accent-foreground": "rgb(var(--ink-rgb) / <alpha-value>)",
          border: "var(--line-light)",
          ring: "rgb(var(--sea-bright-rgb) / <alpha-value>)",
        },
      },
      // 1:1 zhishi-web：强调文字与实心底色分离，避免浅雾青当文字对比度不足
      textColor: {
        primary: {
          DEFAULT: "rgb(var(--sea-rgb) / <alpha-value>)",
          hover: "rgb(var(--sea-rgb) / <alpha-value>)",
          active: "rgb(var(--sea-rgb) / <alpha-value>)",
        },
      },
      // 1:1 外部端（zhishi-web）圆角刻度：8 / 12 / 12 / 16 / 20 / 24 / 999 + workspace 12
      borderRadius: {
        workspace: "var(--radius-workspace)",
        capsule: "var(--radius-capsule)",
        sheet: "var(--radius-sheet)",
        xs: "var(--radius-xs)",
        sm: "var(--radius-sm)",
        md: "var(--radius-md)",
        lg: "var(--radius-lg)",
        xl: "var(--radius-xl)",
        "2xl": "var(--radius-2xl)",
        "3xl": "var(--radius-2xl)",
        full: "var(--radius-full)",
      },
      // 1:1 外部端（zhishi-web）语义阴影阶梯
      boxShadow: {
        xs: "var(--shadow-xs)",
        sm: "var(--shadow-sm)",
        card: "var(--shadow-card)",
        md: "var(--shadow-md)",
        lg: "var(--shadow-lg)",
        float: "var(--shadow-float)",
        primary: "var(--shadow-primary)",
        sea: "var(--shadow-accent)",
      },
      fontSize: {
        "display-xl": ["36px", { lineHeight: "1.12", fontWeight: "700", letterSpacing: "-0.025em" }],
        "display-l": ["28px", { lineHeight: "36px", fontWeight: "700", letterSpacing: "-0.02em" }],
        "display-m": ["20px", { lineHeight: "28px", fontWeight: "650", letterSpacing: "-0.015em" }],
        "page-title": ["28px", { lineHeight: "36px", fontWeight: "700" }],
        "section-title": ["20px", { lineHeight: "28px", fontWeight: "650" }],
        "title-s": ["16px", { lineHeight: "24px", fontWeight: "600" }],
        "card-title": ["16px", { lineHeight: "24px", fontWeight: "600" }],
        body: ["15px", { lineHeight: "24px", fontWeight: "400" }],
        caption: ["13px", { lineHeight: "21px", fontWeight: "400" }],
        small: ["12px", { lineHeight: "18px", fontWeight: "400" }],
        micro: ["11px", { lineHeight: "16px", fontWeight: "400" }],
        overline: ["10px", { lineHeight: "14px", letterSpacing: "0.06em", fontWeight: "600" }],
      },
      // Apple HIG 光学字体栈：西文与数字优先 SF Pro / Inter，中文回退 Noto Sans SC / PingFang SC
      fontFamily: {
        display: ['-apple-system', 'BlinkMacSystemFont', '"SF Pro Display"', '"Inter"', '"Noto Sans SC"', '"PingFang SC"', '"Microsoft YaHei"', '"Segoe UI"', 'sans-serif'],
        sans: ['-apple-system', 'BlinkMacSystemFont', '"SF Pro Text"', '"Inter"', '"Noto Sans SC"', '"PingFang SC"', '"Microsoft YaHei"', '"Segoe UI"', 'sans-serif'],
        serif: ['"New York"', '"Noto Serif SC"', '"Noto Sans SC"', 'Georgia', 'serif'],
        mono: ['"SF Mono"', '"JetBrains Mono"', 'ui-monospace', '"SFMono-Regular"', 'Menlo', 'Consolas', 'monospace'],
      },
      transitionDuration: {
        "120": "120ms",
        "150": "150ms",
        "160": "160ms",
        "180": "180ms",
        "200": "200ms",
        "220": "220ms",
        "300": "300ms",
        "400": "400ms",
      },
      transitionTimingFunction: {
        fluid: "var(--ease-fluid)",
        "out-snappy": "var(--ease-out-snappy)",
        "ease-out-expo": "cubic-bezier(0.22, 1, 0.36, 1)",
        "ease-spring": "cubic-bezier(0.34, 1.56, 0.64, 1)",
      },
      keyframes: {
        "page-in": {
          from: { opacity: "0", transform: "translateY(5px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "panel-in": {
          from: { opacity: "0", transform: "translateX(12px)" },
          to: { opacity: "1", transform: "translateX(0)" },
        },
        "msg-in": {
          from: { opacity: "0", transform: "translateY(4px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        "check-pop": {
          "0%": { opacity: "0", transform: "scale(0.65)" },
          "65%": { opacity: "1", transform: "scale(1.08)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "collapsible-down": {
          from: { height: "0" },
          to: { height: "var(--radix-collapsible-content-height)" },
        },
        "collapsible-up": {
          from: { height: "var(--radix-collapsible-content-height)" },
          to: { height: "0" },
        },
        "pulse-paper": {
          "0%, 100%": { backgroundColor: "var(--paper-2)" },
          "50%": { backgroundColor: "var(--paper-deep)" },
        },
      },
      animation: {
        "page-in": "page-in 190ms cubic-bezier(0.22, 1, 0.36, 1) both",
        "panel-in": "panel-in 200ms cubic-bezier(0.22, 1, 0.36, 1) both",
        "msg-in": "msg-in 180ms cubic-bezier(0.22, 1, 0.36, 1) both",
        "check-pop": "check-pop 280ms cubic-bezier(0.34, 1.56, 0.64, 1) both",
        "accordion-down": "accordion-down 180ms cubic-bezier(0.22, 1, 0.36, 1)",
        "accordion-up": "accordion-up 160ms cubic-bezier(0.22, 1, 0.36, 1)",
        "collapsible-down": "collapsible-down 200ms cubic-bezier(0.22, 1, 0.36, 1)",
        "collapsible-up": "collapsible-up 170ms cubic-bezier(0.4, 0, 1, 1)",
        "pulse-paper": "pulse-paper 1.5s ease-in-out infinite",
      },
    },
  },
  plugins: [
    require("tailwindcss-animate"),
    ({ addVariant }) => {
      // 触屏/平板：无 hover 能力，依赖 hover 显隐的控件改为常显
      addVariant("can-hover", "@media (hover: hover) and (pointer: fine)")
      // 短屏（如 800px 高平板）：收紧页面间距
      addVariant("short", "@media (max-height: 820px)")
    },
  ],
}
