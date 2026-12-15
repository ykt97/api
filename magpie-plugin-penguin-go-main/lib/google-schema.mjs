/**
 * 将 JSON Schema（Draft-04/07/2020-12）工具参数转换为 Penguin Go Google（Gemini）适配路径可接受的兼容子集。
 * - 展开本地 JSON Pointer $ref 并移除 $defs / definitions
 * - 移除与 anyOf 共存的同层 type，转换数组型 type 与 oneOf / allOf / const / not
 * - 移除 Google 不接受的非字符串 enum 并将允许值写入 description
 * - 对 Gemini 的 exclusiveMinimum / exclusiveMaximum 仅转为 minimum/maximum + description（不生成 Google 拒绝的 not/allOf）
 * - 对外部引用、缺失引用和循环引用显式报错
 */

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

export function isGeminiModel(model) {
  const clean = String(model ?? "").trim().toLowerCase().replace(/^penguin-go\//, "")
  return clean.startsWith("gemini-")
}

function appendDescription(out, note) {
  if (!note) return
  const base = typeof out.description === "string" ? out.description.trim() : ""
  if (!base) {
    out.description = note
  } else if (!base.includes(note)) {
    out.description = `${base}；${note}`
  }
}

function resolveJsonPointer(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#")) {
    throw new Error(`不支持的外部 Schema 引用: ${ref}`)
  }
  if (ref === "#") return root
  if (!ref.startsWith("#/")) {
    throw new Error(`不支持的本地 Schema 引用格式: ${ref}`)
  }

  const tokens = ref.slice(2).split("/").map((seg) => {
    let decoded
    try {
      decoded = decodeURIComponent(seg)
    } catch {
      throw new Error(`Schema 引用包含非法编码: ${ref}`)
    }
    return decoded.replace(/~1/g, "/").replace(/~0/g, "~")
  })

  let cur = root
  for (const token of tokens) {
    if (Array.isArray(cur)) {
      const idx = Number(token)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        throw new Error(`找不到 Schema 引用目标: ${ref}`)
      }
      cur = cur[idx]
    } else if (cur && typeof cur === "object" && Object.hasOwn(cur, token)) {
      cur = cur[token]
    } else {
      throw new Error(`找不到 Schema 引用目标: ${ref}`)
    }
  }

  if (!isPlainObject(cur)) {
    throw new Error(`Schema 引用目标不是对象: ${ref}`)
  }
  return cur
}

function inferPrimitiveType(values) {
  const nonNull = values.filter((v) => v !== null)
  if (nonNull.length === 0) return undefined
  if (nonNull.every((v) => typeof v === "boolean")) return "boolean"
  if (nonNull.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return nonNull.every(Number.isInteger) ? "integer" : "number"
  }
  if (nonNull.every((v) => typeof v === "string")) return "string"
  return undefined
}

const STRIP_GOOGLE_KEYS = [
  "$schema",
  "$id",
  "$anchor",
  "$comment",
  "$vocabulary",
  "$dynamicRef",
  "$dynamicAnchor",
  "$defs",
  "definitions",
  "examples",
  "contentEncoding",
  "contentMediaType",
  "readOnly",
  "writeOnly",
  "deprecated",
  "unevaluatedItems",
  "unevaluatedProperties",
  "propertyNames",
  "contains",
  "minContains",
  "maxContains",
  "dependentSchemas",
  "dependencies",
  "patternProperties",
  "if",
  "then",
  "else",
  "additionalItems",
  "not",
]

export function normalizeGoogleSchema(rootSchema) {
  if (!isPlainObject(rootSchema)) return rootSchema

  const activeRefs = new Set()
  const activeNodes = new WeakSet()

  function transform(node) {
    if (!isPlainObject(node)) return node

    if (typeof node.$ref === "string") {
      const ref = node.$ref
      if (activeRefs.has(ref)) {
        throw new Error(`检测到循环 Schema 引用: ${ref}`)
      }
      const target = resolveJsonPointer(rootSchema, ref)
      activeRefs.add(ref)
      try {
        const merged = { ...target, ...node }
        delete merged.$ref
        delete merged.$defs
        delete merged.definitions
        return transform(merged)
      } finally {
        activeRefs.delete(ref)
      }
    }

    if (activeNodes.has(node)) {
      throw new Error("检测到循环 Schema 对象引用")
    }
    activeNodes.add(node)

    try {
      const out = { ...node }
      for (const key of STRIP_GOOGLE_KEYS) {
        delete out[key]
      }

      // allOf：尽量合并内部分支的 properties / required / type
      if (Array.isArray(out.allOf)) {
        const branches = out.allOf.filter(isPlainObject).map(transform)
        delete out.allOf
        for (const branch of branches) {
          if (isPlainObject(branch.properties)) {
            out.properties = { ...(isPlainObject(out.properties) ? out.properties : {}), ...branch.properties }
          }
          if (Array.isArray(branch.required) && branch.required.length > 0) {
            const existing = Array.isArray(out.required) ? out.required : []
            out.required = [...new Set([...existing, ...branch.required])]
          }
          if (branch.type && !out.type && !out.anyOf) {
            out.type = branch.type
          }
          if (branch.nullable) {
            out.nullable = true
          }
          if (typeof branch.description === "string" && !out.description) {
            out.description = branch.description
          }
        }
      } else {
        delete out.allOf
      }

      // oneOf -> anyOf
      if (Array.isArray(out.oneOf)) {
        if (!Array.isArray(out.anyOf) || out.anyOf.length === 0) {
          out.anyOf = out.oneOf
        }
        delete out.oneOf
      } else {
        delete out.oneOf
      }

      // const 兼容处理
      if (Object.hasOwn(out, "const")) {
        const val = out.const
        delete out.const
        if (typeof val === "string") {
          if (!out.type && !out.anyOf) out.type = "string"
          if (!Array.isArray(out.enum)) out.enum = [val]
        } else if (val === null) {
          out.nullable = true
        } else {
          if (!out.type && !out.anyOf) {
            const inferred = inferPrimitiveType([val])
            if (inferred) out.type = inferred
          }
          appendDescription(out, `固定值：${JSON.stringify(val)}`)
        }
      }

      // 数组型 type（如 ["string", "null"]）
      if (Array.isArray(out.type)) {
        const hasNull = out.type.includes("null")
        const nonNull = out.type.filter((t) => typeof t === "string" && t !== "null")
        if (nonNull.length === 0) {
          out.type = "null"
        } else if (nonNull.length === 1) {
          out.type = nonNull[0]
          if (hasNull) out.nullable = true
        } else {
          delete out.type
          if (!Array.isArray(out.anyOf) || out.anyOf.length === 0) {
            out.anyOf = nonNull.map((t) => ({ type: t }))
            if (hasNull) out.anyOf.push({ type: "null" })
          }
        }
      }

      // exclusiveMinimum / exclusiveMaximum（绝不生成 Google 拒绝的 not / allOf）
      const integerOnly = out.type === "integer"
      const rawExMin = out.exclusiveMinimum
      const exMinBound = typeof rawExMin === "number" && Number.isFinite(rawExMin)
        ? rawExMin
        : rawExMin === true && typeof out.minimum === "number" && Number.isFinite(out.minimum)
          ? out.minimum
          : null
      if (exMinBound !== null) {
        delete out.exclusiveMinimum
        if (integerOnly) {
          const nextMin = Math.floor(exMinBound) + 1
          out.minimum = typeof out.minimum === "number" && Number.isFinite(out.minimum)
            ? Math.max(out.minimum, nextMin)
            : nextMin
        } else {
          const hasMin = typeof out.minimum === "number" && Number.isFinite(out.minimum)
          if (!hasMin || out.minimum <= exMinBound) {
            out.minimum = exMinBound
            appendDescription(out, `必须大于 ${exMinBound}`)
          }
        }
      } else if (typeof rawExMin === "boolean" || typeof rawExMin === "number") {
        delete out.exclusiveMinimum
      }

      const rawExMax = out.exclusiveMaximum
      const exMaxBound = typeof rawExMax === "number" && Number.isFinite(rawExMax)
        ? rawExMax
        : rawExMax === true && typeof out.maximum === "number" && Number.isFinite(out.maximum)
          ? out.maximum
          : null
      if (exMaxBound !== null) {
        delete out.exclusiveMaximum
        if (integerOnly) {
          const nextMax = Math.ceil(exMaxBound) - 1
          out.maximum = typeof out.maximum === "number" && Number.isFinite(out.maximum)
            ? Math.min(out.maximum, nextMax)
            : nextMax
        } else {
          const hasMax = typeof out.maximum === "number" && Number.isFinite(out.maximum)
          if (!hasMax || out.maximum >= exMaxBound) {
            out.maximum = exMaxBound
            appendDescription(out, `必须小于 ${exMaxBound}`)
          }
        }
      } else if (typeof rawExMax === "boolean" || typeof rawExMax === "number") {
        delete out.exclusiveMaximum
      }

      // 非字符串 enum 处理：Google Schema.enum 为 repeated string
      if (Array.isArray(out.enum)) {
        if (out.enum.length === 0) {
          delete out.enum
        } else if (!out.enum.every((v) => typeof v === "string")) {
          const hasNull = out.enum.some((v) => v === null)
          const nonNull = out.enum.filter((v) => v !== null)
          if (hasNull && nonNull.length > 0 && nonNull.every((v) => typeof v === "string")) {
            out.enum = nonNull
            out.nullable = true
          } else {
            if (!out.type && !out.anyOf) {
              const inferred = inferPrimitiveType(out.enum)
              if (inferred) out.type = inferred
            }
            appendDescription(out, `允许值：${out.enum.map((v) => JSON.stringify(v)).join("、")}`)
            delete out.enum
          }
        }
      }

      // anyOf：递归转换各分支，并移除同层 type（Google 不允许 type 与 anyOf 共存）
      if (Array.isArray(out.anyOf)) {
        const branches = out.anyOf.filter(isPlainObject).map(transform)
        if (branches.length > 0) {
          out.anyOf = branches
          delete out.type
        } else {
          delete out.anyOf
        }
      }

      // items / prefixItems
      if (isPlainObject(out.items)) {
        out.items = transform(out.items)
      } else if (Array.isArray(out.items)) {
        const branches = out.items.filter(isPlainObject).map(transform)
        out.items = branches.length === 1
          ? branches[0]
          : branches.length > 1
            ? { anyOf: branches }
            : { type: "string" }
      } else if (typeof out.items === "boolean") {
        delete out.items
      }

      if (Array.isArray(out.prefixItems)) {
        if (!out.items) {
          const branches = out.prefixItems.filter(isPlainObject).map(transform)
          if (branches.length === 1) {
            out.items = branches[0]
          } else if (branches.length > 1) {
            out.items = { anyOf: branches }
          }
        }
        delete out.prefixItems
      }

      // properties（含名为 default 等的属性子 Schema）
      if (isPlainObject(out.properties)) {
        const mapped = {}
        for (const [prop, sub] of Object.entries(out.properties)) {
          mapped[prop] = isPlainObject(sub) ? transform(sub) : sub
        }
        out.properties = mapped
      }

      // additionalProperties
      if (isPlainObject(out.additionalProperties)) {
        out.additionalProperties = transform(out.additionalProperties)
      }

      return out
    } finally {
      activeNodes.delete(node)
    }
  }

  return transform(rootSchema)
}
