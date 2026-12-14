import type { OpenCodePluginInput } from '@hi-harness/harness-driver-opencode/contract';
import type {
  NativeToolContext,
  OpenCodePluginHooks,
} from '@hi-harness/harness-driver-opencode/contract';
export type { OpenCodePluginHooks } from '@hi-harness/harness-driver-opencode/contract';
import { z } from 'zod';
import type { Extension, Json, Snapshot } from '@hi-harness/harness-adapter/driver';
import { NativeExtensionHost } from '@hi-harness/harness-adapter/driver';

/** Convert the supported JSON Schema vocabulary without silently dropping constraints. */
function schema(value: Json, references: Map<string, z.ZodType>): z.ZodType {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected JSON Schema object');
  if (typeof value.$ref === 'string') {
    const target = references.get(value.$ref);
    if (!target || Object.keys(value).length !== 1)
      throw new Error('Unsupported OpenCode schema reference');
    return target;
  }
  const allowed = new Set([
    'type',
    'propertyNames',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'anyOf',
    'allOf',
    'const',
    'enum',
    'description',
    '$schema',
    'default',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'uniqueItems',
    'format',
    'pattern',
  ]);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new Error('Unsupported OpenCode schema keyword: ' + key);
  if (
    value.propertyNames !== undefined &&
    !(
      value.type === 'object' &&
      typeof value.propertyNames === 'object' &&
      value.propertyNames !== null &&
      !Array.isArray(value.propertyNames) &&
      value.propertyNames.type === 'string' &&
      Object.keys(value.propertyNames).length === 1
    )
  )
    throw new Error('Unsupported OpenCode propertyNames constraint');
  let result: z.ZodType;
  if (value.allOf !== undefined) {
    const { allOf, description, default: defaultValue, $schema, ...siblings } = value;
    if (!Array.isArray(allOf) || !allOf.length) throw new Error('Invalid OpenCode allOf');
    const constraints = allOf.map((part) => {
      // A pattern can inherit its string type from the enclosing schema.
      if (
        value.type === 'string' &&
        part &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        part.type === undefined &&
        typeof part.pattern === 'string'
      )
        return schema({ ...part, type: 'string' }, references);
      return schema(part, references);
    });
    if (Object.keys(siblings).length) constraints.unshift(schema(siblings, references));
    result = constraints.reduce((left, right) => z.intersection(left, right));
  } else if (Array.isArray(value.anyOf)) {
    if (Object.keys(value).some((key) => !['anyOf', 'description', 'default'].includes(key)))
      throw new Error('Combined OpenCode anyOf constraint unsupported');
    result = z.union(value.anyOf.map((item) => schema(item, references)));
  } else if (value.const !== undefined) {
    if (
      (value.const !== null && typeof value.const === 'object') ||
      Object.keys(value).some((key) => !['const', 'type', 'description', 'default'].includes(key))
    )
      throw new Error('Unsupported OpenCode const constraint');
    result = z.literal(value.const as string | number | boolean | null);
  } else if (Array.isArray(value.enum)) {
    if (!value.enum.length || value.enum.some((v) => typeof v === 'object' && v !== null))
      throw new Error('Unsupported enum');
    for (const key of [
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'minLength',
      'maxLength',
      'pattern',
    ])
      if (value[key] !== undefined) throw new Error('Combined enum constraint unsupported');
    if (
      value.enum.some((v) =>
        value.type === 'integer'
          ? typeof v !== 'number' || !Number.isInteger(v)
          : value.type === 'null'
            ? v !== null
            : typeof v !== value.type,
      )
    )
      throw new Error('Enum and type disagree');
    const literals = value.enum.map((v) => z.literal(v as string | number | boolean | null));
    result = literals.length === 1 ? literals[0]! : z.union(literals);
  } else
    switch (value.type) {
      case 'string': {
        let string = z.string();
        if (typeof value.minLength === 'number') string = string.min(value.minLength);
        if (typeof value.maxLength === 'number') string = string.max(value.maxLength);
        if (typeof value.pattern === 'string') string = string.regex(new RegExp(value.pattern));
        result = string;
        break;
      }
      case 'integer':
      case 'number': {
        let number = value.type === 'integer' ? z.number().int() : z.number();
        if (typeof value.minimum === 'number') number = number.min(value.minimum);
        if (typeof value.maximum === 'number') number = number.max(value.maximum);
        if (typeof value.exclusiveMinimum === 'number') number = number.gt(value.exclusiveMinimum);
        if (typeof value.exclusiveMaximum === 'number') number = number.lt(value.exclusiveMaximum);
        result = number;
        break;
      }
      case 'boolean':
        result = z.boolean();
        break;
      case 'null':
        result = z.null();
        break;
      case 'array': {
        if (!value.items) throw new Error('Array items required');
        let array = z.array(schema(value.items, references));
        if (typeof value.minItems === 'number') array = array.min(value.minItems);
        if (typeof value.maxItems === 'number') array = array.max(value.maxItems);
        result = array;
        break;
      }
      case 'object': {
        const properties = value.properties;
        if (
          properties !== undefined &&
          (!properties || typeof properties !== 'object' || Array.isArray(properties))
        )
          throw new Error('Invalid object properties');
        const shape: Record<string, z.ZodType> = {};
        const required = Array.isArray(value.required) ? value.required : [];
        for (const [name, definition] of Object.entries(properties ?? {})) {
          const item = schema(definition, references);
          shape[name] = required.includes(name) ? item : item.optional();
        }
        const object = z.object(shape);
        if (value.additionalProperties === false) result = object.strict();
        else if (value.additionalProperties === undefined || value.additionalProperties === true)
          result = object.passthrough();
        else result = object.catchall(schema(value.additionalProperties, references));
        break;
      }
      default:
        throw new Error('Unsupported OpenCode schema type');
    }
  if (
    value.format !== undefined &&
    !['date', 'date-time', 'email', 'uri'].includes(String(value.format))
  )
    throw new Error('Unsupported OpenCode schema format: ' + String(value.format));
  // OpenCode publishes the Zod shape. The original JSON Schema still validates
  // every tool call in the native extension host and the control bridge.
  const metadata = Object.fromEntries(
    ['description', 'default', 'format', 'minProperties', 'uniqueItems']
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
  return Object.keys(metadata).length ? result.meta(metadata) : result;
}
export function openCodeToolArguments(
  tools: Snapshot['tools'],
): Map<string, Record<string, z.ZodType>> {
  const args = new Map<string, Record<string, z.ZodType>>();
  for (const tool of tools) {
    const allowed = new Set([
      '$schema',
      '$defs',
      'definitions',
      'type',
      'properties',
      'required',
      'additionalProperties',
      'description',
    ]);
    for (const key of Object.keys(tool.inputSchema))
      if (!allowed.has(key)) throw new Error('Unsupported OpenCode root schema keyword: ' + key);
    // Native OpenCode wraps the raw shape in z.object; its root cannot represent catchall constraints.
    if (tool.inputSchema.additionalProperties !== false)
      throw new Error('OpenCode root schema requires additionalProperties: false');
    const { $defs, definitions, ...root } = tool.inputSchema;
    const declarations = new Map<string, Json>();
    for (const [keyword, group] of Object.entries({ $defs, definitions })) {
      if (group === undefined) continue;
      if (!group || typeof group !== 'object' || Array.isArray(group))
        throw new Error('Invalid OpenCode schema definitions');
      for (const [name, definition] of Object.entries(group)) {
        const pointer = '#/' + keyword + '/' + name.replaceAll('~', '~0').replaceAll('/', '~1');
        declarations.set(pointer, definition);
      }
    }
    // Forward and recursive references need an entry before their targets are converted.
    const references = new Map<string, z.ZodType>();
    for (const pointer of declarations.keys())
      references.set(
        pointer,
        z.lazy(() => references.get(pointer)!),
      );
    for (const [pointer, definition] of declarations)
      references.set(pointer, schema(definition, references));
    const converted = schema({ ...root, additionalProperties: false }, references);
    if (!(converted instanceof z.ZodObject)) throw new Error('Tool schema must be object');
    args.set(tool.name, converted.shape);
  }
  return args;
}

/** Consumer entrypoint: export default createOpenCodePlugin(extension). */
export function createOpenCodePlugin({
  extension,
  observation,
  bindings,
}: OpenCodePluginInput): () => Promise<OpenCodePluginHooks> {
  // Reject unsupported schema/hook scopes before the native host installs any contribution.
  if (extension.hooks?.['session.before'])
    throw new Error('OpenCode plugin cannot intercept native session creation before it happens');
  const source: Extension = {
    ...extension,
    ...(extension.tools
      ? {
          tools: extension.tools.map((t) => ({
            ...t,
            inputSchema: structuredClone(t.inputSchema),
          })),
        }
      : {}),
    ...(extension.hooks ? { hooks: { ...extension.hooks } } : {}),
  };
  const definitions = new NativeExtensionHost(source).definition();
  const args = openCodeToolArguments(definitions.tools);
  return async () => {
    const host = new NativeExtensionHost(source, observation, {
      harness: 'opencode',
      ...(bindings ? { store: bindings } : {}),
    });
    return {
      tool: Object.fromEntries(
        definitions.tools.map((tool) => [
          tool.name,
          {
            description: tool.description,
            args: args.get(tool.name)!,
            async execute(input: Json, context: NativeToolContext) {
              if (!context.callID)
                throw new Error('Native OpenCode tool call identity unavailable');
              host.bindSession(context.sessionID, false);
              return JSON.stringify(
                await host.invoke(tool.name, input, {
                  sessionId: context.sessionID,
                  callId: context.callID,
                }),
              );
            },
          },
        ]),
      ),
      async 'chat.message'(input) {
        host.bindSession(input.sessionID, false);
        await host.hook('run.before', input.sessionID);
      },
      async 'experimental.chat.system.transform'(input, output) {
        if (input.sessionID) host.bindSession(input.sessionID, false);
        if (
          input.sessionID &&
          definitions.systemPrompt &&
          !output.system.includes(definitions.systemPrompt)
        )
          output.system.push(definitions.systemPrompt);
      },
      async event({ event }) {
        const sessionId = event.properties?.sessionID ?? event.properties?.info?.id;
        if (!sessionId) return;
        if (event.type === 'session.created') await host.hook('session.after', sessionId);
        if (event.type === 'session.idle') await host.hook('run.after', sessionId);
        if (event.type === 'session.deleted') host.releaseSession(sessionId);
      },
      async dispose() {
        host.dispose();
      },
    };
  };
}
