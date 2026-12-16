import { createContext, createElement, useContext, useState, type ReactNode } from "react"
import { useLocation } from "react-router-dom"

export type RouteTransitionKind = "none" | "tab" | "push" | "pop" | "modal"

const IMMERSIVE = new Set(["/tina", "/chat", "/onboarding", "/login", "/register", "/setup"])

// Match route families at segment boundaries. URL nesting is independent of UI depth.
const SESSION = /^\/(?:quiz\/session|quiz\/question|quiz\/doc\/[^/]+\/questions|training|study\/practice)(?:\/|$)/
const DETAIL = /^\/(?:library|knowledge\/doc|quiz\/doc|exam-papers|study\/(?:workspace|chapter|history)|companion\/doc|question-gen\/doc)\/.+/
const COLLECTION = /^\/(?:quiz\/group|calendar|tasks|knowledge\/upload|study\/graph|analytics\/report)(?:\/|$)|^\/(?:plugins|notes)\/.+/
const COMPANION_DOC = /^\/companion\/doc\/.+/
const COMPANION_LINK = /^\/(?:quiz\/doc|notes)\/.+/

function routeDepth(path: string): number {
  if (SESSION.test(path)) return 3
  if (DETAIL.test(path)) return 2
  if (path === "/exam-papers" || COLLECTION.test(path)) return 1
  return 0
}

function normalizePath(path: string): string {
  return path.split(/[?#]/, 1)[0].toLowerCase().replace(/\/+$/, "") || "/"
}

export function classifyRouteTransition(
  prevPathname: string | null,
  nextPathname: string,
): RouteTransitionKind {
  if (!prevPathname) return "none"
  const prev = normalizePath(prevPathname)
  const next = normalizePath(nextPathname)
  if (prev === next) return "none"

  if (IMMERSIVE.has(next) || (IMMERSIVE.has(prev) && routeDepth(next) === 0)) return "modal"

  if (COMPANION_DOC.test(prev) && COMPANION_LINK.test(next)) return "push"
  if (COMPANION_LINK.test(prev) && COMPANION_DOC.test(next)) return "pop"

  const prevDepth = routeDepth(prev)
  const nextDepth = routeDepth(next)
  if (nextDepth > prevDepth) return "push"
  if (nextDepth < prevDepth) return "pop"
  return "tab"
}

type RouteMotion = {
  pathname: string | null
  previousPathname: string | null
  kind: RouteTransitionKind
}

const RouteMotionContext = createContext<RouteMotion | null>(null)

function usePathTransition(pathname: string | null): RouteMotion {
  const [transition, setTransition] = useState<RouteMotion>({
    pathname,
    previousPathname: null,
    kind: "none",
  })
  if (pathname === transition.pathname) return transition

  const next: RouteMotion = {
    pathname,
    previousPathname: transition.pathname,
    kind: pathname ? classifyRouteTransition(transition.pathname, pathname) : "none",
  }
  setTransition(next)
  return next
}

// Keep the prior pathname above the page tree, where route changes can remount AppShell.
export function RouteMotionProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const motion = usePathTransition(pathname)
  return createElement(RouteMotionContext.Provider, { value: motion }, children)
}

export function useRouteTransitionKind(pathname?: string): RouteTransitionKind {
  const motion = useContext(RouteMotionContext)
  const localMotion = usePathTransition(motion === null ? pathname ?? null : null)
  return (motion ?? localMotion).kind
}

export function usePreviousRoutePathname(): string | null {
  return useContext(RouteMotionContext)?.previousPathname ?? null
}
