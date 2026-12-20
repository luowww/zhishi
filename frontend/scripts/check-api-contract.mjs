import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const frontend = fileURLToPath(new URL("../", import.meta.url))
const backend = fileURLToPath(new URL("../../backend/src/", import.meta.url))
const files = (directory) => readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
const normalize = (path) => path.split("?")[0].replace(/\{[^{}:]+(?::(\w+))?\}/g,
  (_, converter) => converter === "path" ? "{path}" : "{param}")
const key = (method, path) => `${method.toUpperCase()} ${normalize(path)}`
const problems = []
const pythonCandidates = [join(frontend, "..", ".venv", "Scripts", "python.exe"),
  join(frontend, "..", ".venv", "bin", "python"), "python"]
let discovery
for (const python of pythonCandidates) {
  discovery = spawnSync(python, [join(frontend, "scripts", "collect-fastapi-routes.py"), backend], { encoding: "utf8" })
  if (!discovery.error) break
}
if (discovery.status !== 0) {
  console.error(`FastAPI route discovery failed: ${discovery.stderr || discovery.error?.message}`)
  process.exit(1)
}
const routes = new Set(JSON.parse(discovery.stdout).map(([method, path]) => key(method, path)))

// Dynamic Study Calendar GitHub issue, staged frontend contract. Keep this
// list method-specific so a typo or an unreviewed new endpoint fails the gate.
const planned = new Set([
  "GET /plan", "GET /preferences", "PUT /preferences", "PATCH /tasks/{param}",
  "POST /preview", "GET /preview/{param}", "POST /preview/{param}/confirm",
  "POST /preview/{param}/reject", "GET /reminders", "POST /reminders/{param}/ack",
].map((item) => item.replace(" /", " /api/v1/planning/")))
// The English plugin and C2 host register these only while the plugin is enabled.
const dynamic = new Set([
  "GET /dict", "POST /words/add", "GET /decks", "POST /decks", "GET /review/settings",
  "POST /review/settings", "POST /review/add", "GET /review/next", "POST /review/grade",
  "GET /listening", "POST /listening/bind", "GET /listening/{param}/transcript",
  "POST /listening/{param}/transcript", "POST /listening/{param}/transcript/translate",
].map((item) => item.replace(" /", " /api/v1/plugins/english/")))
for (const method of ["GET", "POST"]) dynamic.add(`${method} /api/v1/plugins/{param}{param}`)

for (const route of ["GET summary", "GET gaps", "GET vulnerabilities", "GET lvr",
  "POST check", "GET graph", "GET node", "GET sync-status", "POST verify",
  "GET footprint-graph"]) {
  dynamic.add(route.replace(" ", " /api/v1/plugins/tcn/"))
}

const sources = files(join(frontend, "src")).filter((file) => /\.tsx?$/.test(file) && !/\.(?:test|spec|generated)\./.test(file))
const configuration = ts.readConfigFile(join(frontend, "tsconfig.app.json"), ts.sys.readFile)
const { options } = ts.parseJsonConfigFileContent(configuration.config, ts.sys, frontend)
const program = ts.createProgram(sources, options)
const checker = program.getTypeChecker()
const calls = new Map()
const staticText = (node) => node && ts.isStringLiteralLike(node) ? node.text : undefined
const callName = (node) => ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : ""
const option = (object, name) => object && ts.isObjectLiteralExpression(object)
  ? object.properties.find((property) => property.name?.getText().replace(/^["']|["']$/g, "") === name) : undefined
const methodOption = (object) => {
  const method = option(object, "method")
  return method && (ts.isShorthandPropertyAssignment(method) ? method.name : method.initializer)
}
const definition = (node) => {
  const symbol = checker.getSymbolAtLocation(node)
  return (symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol)?.valueDeclaration
}

function assignedValue(identifier) {
  const declaration = definition(identifier)
  if (!declaration || !ts.isVariableDeclaration(declaration)) return undefined
  if (declaration.parent.flags & ts.NodeFlags.Const) return declaration.initializer
  // The C2 transports assign their checked URL inside a try before doing I/O.
  // A mutable alias with multiple possible values cannot establish a route.
  let scope = declaration.parent
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent
  const assignments = declaration.initializer ? [declaration.initializer] : []
  function visit(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(node.left)
      && definition(node.left) === declaration) {
      assignments.push(node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right : undefined)
    }
    ts.forEachChild(node, visit)
  }
  if (scope) visit(ts.isSourceFile(scope) ? scope : scope.body ?? scope)
  return assignments.length === 1 ? assignments[0] : undefined
}

function pathText(node, depth = 0) {
  if (!node || depth > 8) return undefined
  const resolve = (child) => pathText(child, depth + 1)
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isParenthesizedExpression(node)) return resolve(node.expression)
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolve(node.left)
    const right = resolve(node.right)
    if (left !== undefined && right !== undefined) return left + right
  }
  if (ts.isConditionalExpression(node)) {
    const yes = resolve(node.whenTrue)
    const no = resolve(node.whenFalse)
    if (yes === no) return yes
    if ((yes?.startsWith("?") && no === "") || (no?.startsWith("?") && yes === "")) return "?"
  }
  if (ts.isIdentifier(node)) return resolve(assignedValue(node))
  if (ts.isPropertyAccessExpression(node) && node.name.text === "href") return resolve(node.expression)
  if (ts.isNewExpression(node) && callName(node.expression) === "URL") return resolve(node.arguments?.[0])
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map(({ expression, literal }, index) => {
      const preceding = index === 0 ? node.head.text : node.templateSpans[index - 1].literal.text
      const text = expression.getText()
      if (ts.isConditionalExpression(expression) && /\?/.test(resolve(expression.whenTrue) ?? "")) return `?${literal.text}`
      if (index === 0 && text === "base" && !node.head.text && /^(?:\/api\/|\/health$)/.test(literal.text)) return literal.text
      if (preceding.includes("?") || text.startsWith("new URLSearchParams")) return `?${literal.text}`
      return (resolve(expression) ?? "{param}") + literal.text
    }).join("")
  }
  if (ts.isCallExpression(node)) {
    const name = callName(node.expression)
    if (name === "getApiBase") return ""
    if (name === "getWsUrl") return resolve(node.arguments[0])
    if (name === "previewPath") {
      const fn = definition(node.expression)?.initializer
      return fn && ts.isArrowFunction(fn) ? resolve(fn.body) : undefined
    }
    if (name === "dictUrlFor") {
      const declaration = definition(node.expression)
      const returned = declaration?.body?.statements.findLast(ts.isReturnStatement)
      return resolve(returned?.expression)
    }
  }
  return undefined
}

function record(source, node, method, url, required = true) {
  const where = `${relative(frontend, source.fileName).replaceAll("\\", "/")}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  const path = url?.match(/^(?:https?:\/\/[^/]+)?(\/api\/v\d+\/.*|\/health(?:\?.*)?)$/)?.[1]
  if (path && method) {
    const endpoint = key(method, path)
    const locations = calls.get(endpoint) ?? []
    locations.push(where)
    calls.set(endpoint, locations)
  } else if (required) problems.push(`${where}: unresolved ${method ?? "HTTP method"} ${url ?? "route path"}`)
}

function enclosingFunction(node) {
  while (node && !(ts.isFunctionLike(node) && node.name)) node = node.parent
  return node?.name?.getText()
}

function forwardsPath(url) {
  const value = url && ts.isIdentifier(url) ? assignedValue(url) : url
  return value && ts.isTemplateExpression(value) && !value.head.text && value.templateSpans.length === 2
    && value.templateSpans[0].expression.getText() === "getApiBase()" && !value.templateSpans[0].literal.text
    && value.templateSpans[1].expression.getText() === "path" && !value.templateSpans[1].literal.text
}

let c6AssetBuilderFound = false
for (const sourceFile of sources) {
  const file = sourceFile.replaceAll("\\", "/")
  const source = program.getSourceFile(file)
  const planning = /[\\/]planningApi\.ts$/.test(file)
  let planningTransport
  let planningPrefix
  if (planning) {
    function findTransport(node) {
      if (ts.isCallExpression(node) && callName(node.expression) === "fetch" && enclosingFunction(node) === "send") {
        const url = node.arguments[0]
        if (url && ts.isTemplateExpression(url) && !url.head.text && url.templateSpans.length === 2
          && url.templateSpans[0].expression.getText() === "base"
          && url.templateSpans[1].expression.getText() === "path" && !url.templateSpans[1].literal.text
          && methodOption(node.arguments[1])?.getText() === "method") {
          planningTransport = node
          planningPrefix = url.templateSpans[0].literal.text
        }
      }
      ts.forEachChild(node, findTransport)
    }
    findTransport(source)
    if (!planningPrefix) problems.push("src/lib/planningApi.ts: unresolved planning transport prefix")
  }
  function visit(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const args = node.arguments ?? []
      const name = callName(node.expression)
      if (name === "request" && file.endsWith("PluginLayoutRenderer.tsx") && args[1]?.getText() === "action.path") {
        // The renderer's typed action supplies the actual method and default.
        const type = checker.getTypeAtLocation(args[0])
        const variants = type.isUnion() ? type.types : [type]
        for (const variant of variants) {
          record(source, node, variant.isStringLiteral() ? variant.value : undefined, "/api/v1/plugins/{param}{param}")
        }
      } else if ((name === "request" && ts.isIdentifier(node.expression)) || (planning && name === "send")) {
        const path = pathText(args[1])
        record(source, node, pathText(args[0]), planning && planningPrefix && path ? planningPrefix + path : path)
      } else if (["requestBlob", "postSse", "WebSocket"].includes(name)) {
        record(source, node, { requestBlob: "GET", postSse: "POST", WebSocket: "WS" }[name], pathText(args[0]))
      } else if (name === "open" && ts.isPropertyAccessExpression(node.expression)
        && checker.typeToString(checker.getTypeAtLocation(node.expression.expression)) === "XMLHttpRequest") {
        if (!(file.endsWith("/lib/api.ts") && enclosingFunction(node) === "postSse"
          && pathText(args[0]) === "POST" && forwardsPath(args[1]))) {
          record(source, node, pathText(args[0]), pathText(args[1]))
        }
      } else if (name === "fetch") {
        const scope = enclosingFunction(node)
        // These forwarding transports are checked at every caller instead.
        const method = methodOption(args[1])
        const forwardedMethod = scope === "request" ? method?.getText() === "method"
          : pathText(method) === (scope === "requestBlob" ? "GET" : "POST") && ["requestBlob", "postSse"].includes(scope)
        const forwarder = file.endsWith("/lib/api.ts") && forwardsPath(args[0])
          && forwardedMethod
        if (forwarder || (planning && node === planningTransport)) return ts.forEachChild(node, visit)
        const path = pathText(args[0])
        const options = args[1]
        const verb = method ? pathText(method)
          : !options || (ts.isObjectLiteralExpression(options) && !options.properties.some(ts.isSpreadAssignment)) ? "GET" : undefined
        record(source, node, verb, path)
      }
    }
    // Asset URL builders are consumed through img/PDF/markdown instead of fetch.
    if (ts.isTemplateExpression(node) && /\/(?:thumbnail|file|images|media|uploads)\b/.test(node.getText())
      && !ts.isCallExpression(node.parent)) {
      let path = pathText(node)
      if (path?.endsWith("/images")) path += "/{param}"
      record(source, node, "GET", path, false)
    }
    if (file.endsWith("/components/plugin/C6Frame.tsx") && ts.isVariableDeclaration(node) && node.name.getText() === "C6_URL_PREFIX") {
      c6AssetBuilderFound = true
      record(source, node, "GET", `${staticText(node.initializer)}{plugin}/{token}/{asset:path}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}
if (!c6AssetBuilderFound) problems.push("src/components/plugin/C6Frame.tsx: unresolved C6 asset URL prefix")

let verified = 0
let allowed = 0
for (const [endpoint, locations] of calls) {
  if (routes.has(endpoint)) verified++
  else if (planned.has(endpoint) || dynamic.has(endpoint)) allowed++
  else problems.push(`${locations[0]}: ${endpoint} has no registered backend route`)
}
for (const problem of problems) console.error(problem)
console.log(`Backend routes discovered: ${routes.size}\nFrontend calls verified: ${verified}\nAllowlisted planned/dynamic: ${allowed}\nMismatches: ${problems.length}`)
process.exitCode = problems.length ? 1 : 0
