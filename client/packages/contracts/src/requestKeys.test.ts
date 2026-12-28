/**
 * The server refuses a field it does not know in a signed-in JSON write (PFI-223), so every key the api client can send
 * must be one `openapi.json` names. The keys are read from the types of what `packages/api-client` hands to `request`,
 * with the TypeScript checker: a field added to a body type, or a whole object passed through, shows up here.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))

type Schema = {
  $ref?: string
  properties?: Record<string, Schema>
  additionalProperties?: boolean | Schema
  items?: Schema
  allOf?: Schema[]
  anyOf?: Schema[]
  oneOf?: Schema[]
}
const openapi = JSON.parse(fs.readFileSync(path.join(here, '..', 'openapi.json'), 'utf8')) as {
  components: { schemas: Record<string, Schema> }
  paths: Record<string, Record<string, { requestBody?: { content?: { 'application/json'?: { schema?: Schema } } } }>>
}

const clientDir = path.join(here, '..', '..', 'api-client', 'src')
const clientFiles = fs.readdirSync(clientDir, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  .map((file) => path.join(clientDir, file))
const config = ts.getParsedCommandLineOfConfigFile(path.join(here, '..', '..', 'api-client', 'tsconfig.json'), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(String(diagnostic.messageText)) },
})
if (!config) throw new Error('no tsconfig')
const program = ts.createProgram(clientFiles, config.options)
const checker = program.getTypeChecker()
const sources = clientFiles.map((file) => {
  const source = program.getSourceFile(file)
  if (!source) throw new Error(`no api client source: ${file}`)
  return source
})

const generic = (route: string) => route.replace(/\$\{[^}]+\}|\{[^}]+\}/g, '{}').split('?')[0]!

/** The schema and, for a combined one, its alternatives: a key any of them names is a key the server takes. */
function alternatives(schema: Schema): Schema[] {
  if (schema.$ref) return alternatives(openapi.components.schemas[schema.$ref.split('/').pop()!]!)
  return [schema, ...[...(schema.allOf ?? []), ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap(alternatives)]
}

/** The keys of `type` that `schema` does not allow, as dotted paths. A schema that names no property takes any. */
function extras(type: ts.Type, schema: Schema, at: string, depth = 0): string[] {
  if (depth > 6) return []
  if (type.isUnion()) return type.types.flatMap((part) => extras(part, schema, at, depth))
  if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return []
  const options = alternatives(schema)
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    const items = options.find((option) => option.items)?.items
    const element = checker.getTypeArguments(type as ts.TypeReference)[0]
    return items && element ? extras(element, items, `${at}[]`, depth + 1) : []
  }
  const named = options.filter((option) => option.properties)
  if (named.length === 0) return []
  return checker.getPropertiesOfType(type).flatMap((property) => {
    // `field?: never` sends nothing.
    const value = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(property, property.valueDeclaration ?? property.declarations![0]!))
    if (value.flags & ts.TypeFlags.Never) return []
    const found = named.find((option) => property.name in option.properties!)?.properties![property.name]
    if (!found) return [`${at}${property.name}`]
    return extras(value, found, `${at}${property.name}.`, depth + 1)
  })
}

type Sent = { method: string; route: string; type: ts.Type }

function sentBodies(): Sent[] {
  const sent: Sent[] = []
  const visit = (node: ts.Node) => {
    const source = node.getSourceFile()
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^request/.test(node.expression.text)) {
      const [target, options] = node.arguments
      if (target && options && ts.isObjectLiteralExpression(options)) {
        const member = (name: string) => options.properties.find((property) => property.name?.getText(source) === name)
        const method = member('method')?.getText(source).match(/'([A-Z]+)'/)?.[1]
        const body = member('body')
        const value = body && (ts.isPropertyAssignment(body) ? body.initializer : ts.isShorthandPropertyAssignment(body) ? body.name : undefined)
        const route = ts.isStringLiteralLike(target) ? target.text : ts.isTemplateExpression(target) ? target.getText(source).slice(1, -1) : undefined
        if (value && method && route) sent.push({ method, route: generic(route), type: checker.getTypeAtLocation(value) })
      }
    }
    ts.forEachChild(node, visit)
  }
  sources.forEach(visit)
  return sent
}

/** The body schemas the route may be: a segment the client fills in (`/v1/${kind}/${id}`) stands for any one. */
function declared(method: string, route: string): Schema[] {
  const pattern = new RegExp(`^${route.replace(/\{\}/g, '[^/]+')}$`)
  const entries = Object.entries(openapi.paths)
  const exact = entries.filter(([key]) => generic(key) === route)
  return (exact.length ? exact : entries.filter(([key]) => pattern.test(generic(key))))
    .flatMap(([, operations]) => operations[method.toLowerCase()]?.requestBody?.content?.['application/json']?.schema ?? [])
}

describe('the request bodies of the api client', () => {
  const sent = sentBodies()

  it('finds the calls and checks a meaningful number of them', () => {
    expect(sent.filter((call) => declared(call.method, call.route).length > 0).length).toBeGreaterThan(100)
  })

  it('sends no key that openapi.json does not name', () => {
    const unknown = sent.flatMap((call) => {
      const schemas = declared(call.method, call.route)
      // A route that reads no body is sent `{}` at most.
      const found = schemas.length
        ? schemas.flatMap((schema) => extras(call.type, schema, ''))
        : checker.getPropertiesOfType(call.type).map((property) => property.name)
      return found.map((key) => `${call.method} ${call.route}: ${key}`)
    })
    expect([...new Set(unknown)]).toEqual([])
  })

  it('notices a key the API does not name', () => {
    const create = sent.find((call) => call.method === 'POST' && call.route === '/v1/projects/{}/tickets')!
    const schema = declared(create.method, create.route)[0]!
    const without = { ...alternatives(schema).find((option) => option.properties)!, $ref: undefined }
    const { title: _title, ...others } = without.properties!
    expect(extras(create.type, { ...without, properties: others }, '')).toContain('title')
  })
})
