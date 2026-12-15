import test from "node:test"
import assert from "node:assert/strict"
import { normalizeGoogleSchema, isGeminiModel } from "../lib/google-schema.mjs"
import { toMmspRequest } from "../lib/mmsp.mjs"
import { PenguinGoPlugin } from "../index.mjs"

test("isGeminiModel 准确识别 gemini- 模型与带前缀模型名", () => {
  assert.equal(isGeminiModel("gemini-4-argon"), true)
  assert.equal(isGeminiModel("gemini-4-hydrogen"), true)
  assert.equal(isGeminiModel("penguin-go/gemini-3.8-flash"), true)
  assert.equal(isGeminiModel("GEMINI-4-ARGON"), true)
  assert.equal(isGeminiModel("deepseek-v4-pro"), false)
  assert.equal(isGeminiModel("glm-5.4"), false)
})

test("normalizeGoogleSchema 展开本地 $ref、移除 $defs/definitions、消除 type+anyOf 冲突并兼容非字符串 enum", () => {
  const input = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    $defs: {
      threadTarget: {
        type: "object",
        properties: {
          cwd: { type: ["string", "null"], description: "工作目录" },
          mode: { type: "integer", enum: [1, 2, 3], description: "运行模式" },
        },
        required: ["cwd"],
      },
      sharedTag: {
        type: "string",
        enum: ["alpha", "beta"],
      },
    },
    definitions: {
      legacyFlag: {
        type: "boolean",
        enum: [true],
        description: "是否异步执行",
      },
    },
    properties: {
      thread: {
        type: "object",
        anyOf: [
          { $ref: "#/$defs/threadTarget" },
          { type: "null" },
        ],
      },
      automation: {
        $ref: "#/$defs/threadTarget",
        description: "覆盖说明",
      },
      primaryTag: { $ref: "#/$defs/sharedTag" },
      secondaryTag: { $ref: "#/$defs/sharedTag" },
      allowAsync: { $ref: "#/definitions/legacyFlag" },
      timeout: { type: "number", exclusiveMinimum: 0, maximum: 120 },
      limit: { type: "integer", exclusiveMinimum: 0, exclusiveMaximum: 10 },
      kind: { oneOf: [{ type: "string" }, { type: "integer" }], type: "string" },
      fixedStr: { const: "v1" },
      fixedBool: { const: true },
      itemsList: {
        type: "array",
        items: {
          type: "object",
          anyOf: [
            { type: "string" },
            { type: "number", exclusiveMinimum: 1.5 },
          ],
        },
      },
      default: { type: "integer", exclusiveMinimum: 2 },
    },
    default: { $ref: "#/$defs/ignored", exclusiveMinimum: 0 },
    examples: [{ enum: [1, 2] }],
  }

  const snapshot = structuredClone(input)
  const mmsp = toMmspRequest({
    model: "gemini-4-argon",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "mcp__codex_app__create_thread", parameters: input } }],
  })

  // 不改写原始输入对象
  assert.deepEqual(input, snapshot)

  const out = mmsp.config.tools[0].parameters
  assert.equal("$schema" in out, false)
  assert.equal("$defs" in out, false)
  assert.equal("definitions" in out, false)
  assert.equal("examples" in out, false)

  // type + anyOf 节点移除同层 type，且分支内 $ref 已展开
  assert.equal("type" in out.properties.thread, false)
  assert.equal(out.properties.thread.anyOf.length, 2)
  assert.deepEqual(out.properties.thread.anyOf[0].properties.cwd, {
    type: "string",
    nullable: true,
    description: "工作目录",
  })
  assert.equal(out.properties.thread.anyOf[0].properties.mode.type, "integer")
  assert.equal("enum" in out.properties.thread.anyOf[0].properties.mode, false)
  assert.match(out.properties.thread.anyOf[0].properties.mode.description, /允许值：1、2、3/)

  // 同一个 $ref 在多处复用（DAG）且保留引用方 sibling 覆盖
  assert.equal(out.properties.automation.description, "覆盖说明")
  assert.deepEqual(out.properties.primaryTag, { type: "string", enum: ["alpha", "beta"] })
  assert.deepEqual(out.properties.secondaryTag, { type: "string", enum: ["alpha", "beta"] })

  // 布尔 enum 移除 enum 并写入 description
  assert.equal(out.properties.allowAsync.type, "boolean")
  assert.equal("enum" in out.properties.allowAsync, false)
  assert.match(out.properties.allowAsync.description, /是否异步执行/)
  assert.match(out.properties.allowAsync.description, /允许值：true/)

  // Gemini 的 exclusiveMinimum 不生成 not/allOf
  assert.equal(out.properties.timeout.type, "number")
  assert.equal(out.properties.timeout.minimum, 0)
  assert.equal(out.properties.timeout.maximum, 120)
  assert.equal("not" in out.properties.timeout, false)
  assert.equal("allOf" in out.properties.timeout, false)
  assert.match(out.properties.timeout.description, /必须大于 0/)

  // 整数开区间直接收紧边界
  assert.deepEqual(out.properties.limit, { type: "integer", minimum: 1, maximum: 9 })

  // oneOf -> anyOf 且去掉同层 type
  assert.equal("oneOf" in out.properties.kind, false)
  assert.equal("type" in out.properties.kind, false)
  assert.deepEqual(out.properties.kind.anyOf, [{ type: "string" }, { type: "integer" }])

  // const 兼容处理
  assert.deepEqual(out.properties.fixedStr, { type: "string", enum: ["v1"] })
  assert.equal(out.properties.fixedBool.type, "boolean")
  assert.match(out.properties.fixedBool.description, /固定值：true/)

  // 数组元素内的 anyOf + type 与 exclusiveMinimum
  assert.equal("type" in out.properties.itemsList.items, false)
  assert.equal(out.properties.itemsList.items.anyOf[1].minimum, 1.5)
  assert.equal("not" in out.properties.itemsList.items.anyOf[1], false)

  // 名为 default 的属性被转换，但关键字 default 的普通数据不被当成 Schema
  assert.deepEqual(out.properties.default, { type: "integer", minimum: 3 })
  assert.deepEqual(out.default, { $ref: "#/$defs/ignored", exclusiveMinimum: 0 })
})

test("normalizeGoogleSchema 对外部引用、缺失引用和循环引用显式抛错，且插件返回 400", async () => {
  assert.throws(
    () => normalizeGoogleSchema({ type: "object", properties: { a: { $ref: "https://example.com/a.json" } } }),
    /外部 Schema 引用/,
  )
  assert.throws(
    () => normalizeGoogleSchema({ type: "object", properties: { a: { $ref: "#/$defs/missing" } } }),
    /找不到 Schema 引用目标/,
  )
  assert.throws(
    () => normalizeGoogleSchema({
      type: "object",
      $defs: {
        a: { type: "object", properties: { b: { $ref: "#/$defs/b" } } },
        b: { type: "object", properties: { a: { $ref: "#/$defs/a" } } },
      },
      properties: { root: { $ref: "#/$defs/a" } },
    }),
    /循环 Schema 引用/,
  )

  // 非 Gemini 模型不走 Google Schema 展开/剔除
  const nonGemini = toMmspRequest({
    model: "deepseek-v4-pro",
    messages: [{ role: "user", content: "hi" }],
    tools: [{
      type: "function",
      function: {
        name: "t",
        parameters: {
          type: "object",
          $defs: { x: { type: "string" } },
          properties: { x: { $ref: "#/$defs/x" }, flag: { type: "boolean", enum: [true] } },
        },
      },
    }],
  })
  assert.deepEqual(nonGemini.config.tools[0].parameters.$defs, { x: { type: "string" } })
  assert.deepEqual(nonGemini.config.tools[0].parameters.properties.x, { $ref: "#/$defs/x" })
  assert.deepEqual(nonGemini.config.tools[0].parameters.properties.flag.enum, [true])

  // loader.fetch 遇到非法 $ref 返回 HTTP 400 而不是崩溃
  const plugin = await PenguinGoPlugin()
  const loaded = await plugin.auth.loader(async () => ({ key: "ep_test" }))
  const res = await loaded.fetch("https://go.penguin.ooo/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "gemini-4-argon",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "bad", parameters: { $ref: "#/$defs/nope" } } }],
    }),
  })
  assert.equal(res.status, 400)
  const errBody = await res.json()
  assert.equal(errBody.error.type, "invalid_request_error")
  assert.match(errBody.error.message, /找不到 Schema 引用目标/)
})
